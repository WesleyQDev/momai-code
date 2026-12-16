import type { MomAiCodeStorageState, ProjectDefinition } from './types.ts'
const fs = require('node:fs')
const path = require('node:path')
const { isInsideOrEqual, normalizePath } = require('./perimeter.ts')

/** Instruction files read from the project root when the agent works on it. */
const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md']
/** Bounds so a huge instruction file cannot flood the context in one tool call. */
const MAX_INSTRUCTION_FILE_BYTES = 512 * 1024
const MAX_INSTRUCTION_CHARS = 20000
/** Same thread+project re-attaches only after this window. */
const REATTACH_COOLDOWN_MS = 15 * 60 * 1000
const MAX_ATTACHMENT_KEYS = 200

interface ProjectInstructions {
  file: string
  content: string
}

interface AttachOptions {
  threadId?: string
  /** Path being touched by the tool call; used to resolve the project. */
  accessedPath?: string
  /** Explicit project (used by code_project_use). */
  project?: { id: string; name: string; path: string }
  /** Skips the cooldown: entering a project always brings its instructions. */
  force?: boolean
}

interface StateManagerLike {
  save(state: MomAiCodeStorageState): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeRealpath(targetPath: string): string | null {
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath)
    return normalizePath(real)
  } catch {
    return null
  }
}

function readFileLimited(filePath: string, maxBytes: number): Buffer | null {
  const fd = fs.openSync(filePath, 'r')
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) return null
    const chunks: Buffer[] = []
    let total = 0
    const buffer = Buffer.allocUnsafe(64 * 1024)
    while (total <= maxBytes) {
      const remaining = maxBytes + 1 - total
      const bytesRead = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null)
      if (bytesRead <= 0) break
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
      total += bytesRead
    }
    if (total > maxBytes) return null
    return Buffer.concat(chunks)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Reads the project's agent instruction file (AGENTS.md, CLAUDE.md, etc.). Missing or unreadable
 * files never block a tool call. Symlinks/junctions that escape the project root are refused.
 */
function readProjectInstructions(projectPath: string): ProjectInstructions | null {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return null
  const canonicalRoot = safeRealpath(projectPath)
  if (!canonicalRoot) return null
  try {
    if (!fs.statSync(canonicalRoot).isDirectory()) return null
  } catch {
    return null
  }

  for (const file of PROJECT_INSTRUCTION_FILES) {
    try {
      const fullPath = path.join(canonicalRoot, file)
      let lstat
      try {
        lstat = fs.lstatSync(fullPath)
      } catch {
        continue
      }
      // Instruction files themselves must not be symlinks.
      if (lstat.isSymbolicLink()) continue
      // Resolve the final path (including directory junctions/symlinks) and
      // require it to stay inside the canonical project root.
      const candidateCanonical = safeRealpath(fullPath)
      if (!candidateCanonical) continue
      if (!isInsideOrEqual(candidateCanonical, canonicalRoot)) continue
      const buffer = readFileLimited(candidateCanonical, MAX_INSTRUCTION_FILE_BYTES)
      if (!buffer) continue
      let content = buffer.toString('utf8').replace(/^\uFEFF/, '')
      if (content.length > MAX_INSTRUCTION_CHARS) {
        content = `${content.slice(0, MAX_INSTRUCTION_CHARS)}\n\n[... ${file} truncado (truncated at ${MAX_INSTRUCTION_CHARS} chars)]`
      }
      return { file, content }
    } catch {
      // Missing or unreadable instruction files are simply skipped.
    }
  }
  return null
}

function normalizeProject(raw: unknown): ProjectDefinition | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null
  if (typeof raw.name !== 'string' || !raw.name.trim()) return null
  if (typeof raw.path !== 'string' || !raw.path.trim()) return null
  return {
    id: raw.id.trim(),
    name: raw.name.trim(),
    path: raw.path,
    addedBy: raw.addedBy === 'chat' ? 'chat' : 'page',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : ''
  }
}

/** Most specific registered project containing the path (longest root wins). */
function resolveProjectForPath(state: unknown, accessedPath: string): ProjectDefinition | null {
  if (!isRecord(state) || !Array.isArray(state.projects)) return null
  if (typeof accessedPath !== 'string' || !accessedPath.trim()) return null
  const normalizedAccess = normalizePath(accessedPath)
  let best: ProjectDefinition | null = null
  for (const candidate of state.projects) {
    const project = normalizeProject(candidate)
    if (!project) continue
    if (!isInsideOrEqual(normalizedAccess, project.path)) continue
    if (!best || project.path.length > best.path.length) best = project
  }
  return best
}

function pruneAttachments(attachments: Record<string, number>): void {
  const entries = Object.entries(attachments)
  if (entries.length <= MAX_ATTACHMENT_KEYS) return
  entries.sort((a, b) => Number(b[1]) - Number(a[1]))
  for (const [key] of entries.slice(MAX_ATTACHMENT_KEYS)) delete attachments[key]
}

function sanitizeAttachments(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {}
  const result: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!key || typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
    result[key] = value
  }
  return result
}

/**
 * Returns the project instruction block to append to a tool result, or '' when
 * there is nothing (or nothing recent enough) to attach. Mutates/persists the
 * per-thread attachment bookkeeping when it attaches. Never throws: bookkeeping
 * or storage failures must not turn a completed tool call into an error.
 */
async function attachProjectInstructions(
  stateManager: StateManagerLike,
  state: MomAiCodeStorageState,
  options: AttachOptions
): Promise<string> {
  try {
    if (!isRecord(options)) return ''
    if (!isRecord(state)) return ''
    if (!stateManager || typeof stateManager.save !== 'function') return ''
    const project =
      options.project !== undefined
        ? normalizeProject(options.project)
        : typeof options.accessedPath === 'string'
          ? resolveProjectForPath(state, options.accessedPath)
          : null
    if (!project) return ''

    const attachments = sanitizeAttachments(state.instructionAttachments)
    const threadId =
      typeof options.threadId === 'string' && options.threadId.trim()
        ? options.threadId.trim()
        : 'default'
    // JSON key avoids ambiguity when thread/project ids contain separators.
    const key = JSON.stringify([threadId, project.id])
    const now = Date.now()
    const rawLast = Number(attachments[key] || 0)
    const lastAttachedAt =
      Number.isFinite(rawLast) && rawLast > 0 && rawLast <= now ? rawLast : 0
    if (!options.force && now - lastAttachedAt < REATTACH_COOLDOWN_MS) return ''

    const instructions = readProjectInstructions(project.path)
    if (!instructions) return ''

    attachments[key] = now
    pruneAttachments(attachments)
    state.instructionAttachments = attachments
    try {
      await stateManager.save(state)
    } catch (err) {
      console.warn(
        `[momai-code] Falha ao registrar instruções do projeto: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    return `\n\nInstruções do projeto / Project instructions (${instructions.file}) — repository conventions for '${project.name}':\n\n${instructions.content}\n\nNote: These project rules are mounted in your context. Do not call code_read to re-read ${instructions.file} unless explicitly asked to modify it.`
  } catch (err) {
    console.warn(
      `[momai-code] Falha ao anexar instruções do projeto: ${err instanceof Error ? err.message : String(err)}`
    )
    return ''
  }
}

/**
 * Ready-to-spread payload field for tool results: `{ projectInstructions }`
 * when the touched path belongs to a registered project with instructions.
 */
async function projectInstructionsField(
  stateManager: StateManagerLike,
  state: MomAiCodeStorageState,
  accessedPath: string,
  threadId?: string
): Promise<Record<string, string>> {
  const instructions = await attachProjectInstructions(stateManager, state, {
    threadId,
    accessedPath
  })
  return instructions ? { projectInstructions: instructions } : {}
}

module.exports = {
  attachProjectInstructions,
  projectInstructionsField,
  readProjectInstructions,
  resolveProjectForPath,
  PROJECT_INSTRUCTION_FILES,
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_INSTRUCTION_CHARS,
  REATTACH_COOLDOWN_MS
}
