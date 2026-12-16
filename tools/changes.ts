const fs = require('node:fs')
const path = require('node:path')
import type { CodeStateManager, ToolContext } from '../core/types.ts'
const { getCheckpoints, getCheckpointById } = require('../core/checkpoints.ts')
const {
  getAllAllowedRoots,
  isInsideOrEqual,
  resolveTargetRoot,
  resolveCanonicalPath
} = require('../core/perimeter.ts')
const { countChangedLines, buildUnifiedDiff } = require('../core/diff.ts')
const { decodeUtf8Strict } = require('../core/ignore.ts')

/** A turn that touches more files than this shows the first ones and a counter. */
const MAX_CARD_FILES = 100
/** Bound for reading current/previous content during review/diff generation. */
const MAX_REVIEW_FILE_BYTES = 4 * 1024 * 1024

interface ChangeFile {
  checkpointId: string
  path: string
  relativePath: string
  name: string
  added: number
  removed: number
  status: 'created' | 'modified' | 'deleted'
  approximate?: boolean
}

interface ChangeStats {
  ignoredCount: number
  unreadableCount: number
  binaryCount: number
  truncatedCount: number
}

function relativeToRoot(root: { path: string }, filePath: string): string {
  try {
    return path.relative(root.path, filePath).split(path.sep).join('/')
  } catch {
    return path.basename(filePath)
  }
}

function resolveFileRoot(
  roots: Array<{ id: string; name: string; path: string; isHome: boolean }>,
  filePath: string,
  fallback: { id: string; name: string; path: string; isHome: boolean }
) {
  return roots.find((root) => isInsideOrEqual(filePath, root.path)) || fallback
}

function isAllowedByRoots(filePath: string, roots: Array<{ path: string }>): boolean {
  if (!filePath) return false
  let canonicalTarget: string
  try {
    canonicalTarget = resolveCanonicalPath(filePath)
  } catch {
    return false
  }
  return roots.some((root) => {
    if (!root || typeof root.path !== 'string' || !root.path) return false
    if (isInsideOrEqual(canonicalTarget, root.path)) return true
    try {
      return isInsideOrEqual(canonicalTarget, resolveCanonicalPath(root.path))
    } catch {
      return false
    }
  })
}

type ReadCurrentResult =
  | { status: 'missing'; current: null }
  | { status: 'ok'; current: string }
  | { status: 'binary' | 'invalid' | 'oversize' | 'unreadable'; error: string }

function readCurrentFileStrict(filePath: string): ReadCurrentResult {
  try {
    if (!fs.existsSync(filePath)) return { status: 'missing', current: null }
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) {
      return { status: 'unreadable', error: 'O caminho não é um arquivo.' }
    }
    if (stat.size > MAX_REVIEW_FILE_BYTES) {
      return { status: 'oversize', error: 'Arquivo grande demais para revisão.' }
    }
    const decoded = decodeUtf8Strict(fs.readFileSync(filePath))
    if (!decoded.ok) {
      if (decoded.reason === 'binary') {
        return { status: 'binary', error: 'Arquivo binário não pode ser revisado.' }
      }
      return { status: 'invalid', error: 'Arquivo não está em UTF-8 válido e não pode ser revisado.' }
    }
    return {
      status: 'ok',
      current: `${decoded.hasBom ? '\uFEFF' : ''}${decoded.text}`
    }
  } catch (err: any) {
    return { status: 'unreadable', error: err?.message || String(err) }
  }
}

/**
 * Host-only `chatHooks.onTurnEnd` tool: summarizes the files edited during the
 * turn window and returns a card the host attaches to the assistant message.
 * It never reaches the model tool surface.
 */
async function executeCodeTurnChanges(
  _args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const threadId = context?.threadId || 'default'
  const turnStartedAt = Number(context?.turnStartedAt)
  if (!Number.isFinite(turnStartedAt) || turnStartedAt <= 0) {
    return { ok: true, instruction: JSON.stringify({ changedFiles: 0, reason: 'no_turn_window' }) }
  }

  const checkpoints = getCheckpoints(threadId).filter(
    (checkpoint: { timestamp: number }) =>
      checkpoint &&
      typeof checkpoint.timestamp === 'number' &&
      Number.isFinite(checkpoint.timestamp) &&
      checkpoint.timestamp >= turnStartedAt
  )
  if (checkpoints.length === 0) {
    return { ok: true, instruction: JSON.stringify({ changedFiles: 0 }) }
  }

  const state = await stateManager.load()
  const fallbackRoot = resolveTargetRoot(state, undefined, threadId)
  const roots = fallbackRoot.isHome ? getAllAllowedRoots(state) : [fallbackRoot]
  const stats: ChangeStats = {
    ignoredCount: 0,
    unreadableCount: 0,
    binaryCount: 0,
    truncatedCount: 0
  }

  // The first edit of each file in this turn holds the content from before the
  // turn; the file on disk now is the after state. Later edits in the turn are
  // already reflected there, so only the earliest checkpoint matters.
  const firstByFile = new Map<string, any>()
  for (const checkpoint of checkpoints) {
    const filePath = typeof checkpoint.filePath === 'string' ? checkpoint.filePath : ''
    if (!filePath) {
      stats.unreadableCount++
      continue
    }
    const existing = firstByFile.get(filePath)
    if (!existing || checkpoint.timestamp < existing.timestamp) {
      firstByFile.set(filePath, checkpoint)
    }
  }

  const files: ChangeFile[] = []
  let totalAdded = 0
  let totalRemoved = 0

  for (const [filePath, checkpoint] of firstByFile) {
    if (!isAllowedByRoots(filePath, roots)) {
      stats.ignoredCount++
      continue
    }

    let canonicalFilePath = filePath
    try {
      canonicalFilePath = resolveCanonicalPath(filePath)
    } catch {
      stats.unreadableCount++
      continue
    }

    const previous = checkpoint.previousContent
    if (previous !== null && typeof previous !== 'string') {
      stats.unreadableCount++
      continue
    }
    if (
      typeof previous === 'string' &&
      Buffer.byteLength(previous, 'utf-8') > MAX_REVIEW_FILE_BYTES
    ) {
      stats.truncatedCount++
      continue
    }

    const readResult = readCurrentFileStrict(canonicalFilePath)
    if (readResult.status === 'binary' || readResult.status === 'invalid') {
      stats.binaryCount++
      continue
    }
    if (readResult.status === 'oversize') {
      stats.truncatedCount++
      continue
    }
    if (readResult.status === 'unreadable') {
      stats.unreadableCount++
      continue
    }

    const current: string | null = (readResult as any).current ?? null
    const before: string | null = typeof previous === 'string' ? previous : null
    if (before === null && current === null) continue

    const changes = countChangedLines(before ?? '', current ?? '')
    if (changes.added === 0 && changes.removed === 0) continue

    const root = resolveFileRoot(roots, filePath, fallbackRoot)
    const relativePath = relativeToRoot(root, filePath) || path.basename(filePath)
    files.push({
      checkpointId: checkpoint.id,
      path: filePath,
      relativePath,
      name: path.basename(filePath),
      added: changes.added,
      removed: changes.removed,
      status:
        before === null ? 'created' : current === null ? 'deleted' : 'modified',
      ...(changes.approximate ? { approximate: true } : {})
    })
    totalAdded += changes.added
    totalRemoved += changes.removed
  }

  const failureCount =
    stats.ignoredCount + stats.unreadableCount + stats.binaryCount + stats.truncatedCount
  const projectSummary = fallbackRoot.isHome
    ? null
    : { id: fallbackRoot.id, name: fallbackRoot.name, path: fallbackRoot.path }

  if (files.length === 0) {
    if (failureCount === 0) {
      return { ok: true, instruction: JSON.stringify({ changedFiles: 0 }) }
    }
    return {
      ok: true,
      structuredResponse: {
        type: 'momai-code-changes',
        data: {
          files: [],
          totalAdded: 0,
          totalRemoved: 0,
          changedFiles: 0,
          truncatedFiles: 0,
          ...stats,
          project: projectSummary,
          threadId
        }
      },
      instruction: JSON.stringify({
        changedFiles: 0,
        totalAdded: 0,
        totalRemoved: 0,
        ...stats
      })
    }
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  const shown = files.slice(0, MAX_CARD_FILES)
  const truncatedFiles = Math.max(0, files.length - shown.length)

  return {
    ok: true,
    structuredResponse: {
      type: 'momai-code-changes',
      data: {
        files: shown,
        totalAdded,
        totalRemoved,
        changedFiles: files.length,
        truncatedFiles,
        ...stats,
        project: projectSummary,
        threadId
      }
    },
    instruction: JSON.stringify({
      changedFiles: files.length,
      totalAdded,
      totalRemoved,
      ...stats
    })
  }
}

/**
 * Route tool behind `/extensions/momai-code/changes`: builds the review diff of
 * one file edited in a past turn. Input is a checkpoint id, never a path, so the
 * renderer can only review files the extension itself recorded.
 */
async function executeCodeChanges(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const action = String(args?.action || 'diff')
  if (action !== 'diff') {
    return { ok: false, error: `Ação desconhecida para changes: '${action}'.` }
  }

  const threadId = typeof context?.threadId === 'string' ? context.threadId.trim() : ''
  if (!threadId) {
    return { ok: false, error: 'Contexto da conversa ausente para revisar alterações.' }
  }

  const checkpoint = getCheckpointById(String(args?.checkpointId || ''))
  if (!checkpoint) {
    return { ok: false, error: 'Checkpoint de alteração não encontrado.' }
  }
  if (typeof checkpoint.threadId === 'string' && checkpoint.threadId !== threadId) {
    return { ok: false, error: 'Checkpoint não pertence a esta conversa.' }
  }

  const state = await stateManager.load()
  const scopeRoot = resolveTargetRoot(state, undefined, threadId)
  const roots = scopeRoot.isHome ? getAllAllowedRoots(state) : [scopeRoot]
  const checkpointPath = typeof checkpoint.filePath === 'string' ? checkpoint.filePath : ''
  if (!isAllowedByRoots(checkpointPath, roots)) {
    return { ok: false, error: 'Arquivo fora do perímetro autorizado atual.' }
  }

  let canonicalFilePath = checkpointPath
  try {
    canonicalFilePath = resolveCanonicalPath(checkpointPath)
  } catch {
    return { ok: false, error: 'Não foi possível resolver o caminho do arquivo para revisão.' }
  }

  const readResult = readCurrentFileStrict(canonicalFilePath)
  if (readResult.status === 'oversize') {
    return {
      ok: false,
      unreviewable: true,
      error: `Arquivo grande demais para revisão (limite ${Math.round(MAX_REVIEW_FILE_BYTES / (1024 * 1024))} MB).`
    }
  }
  if (readResult.status === 'binary' || readResult.status === 'invalid') {
    return {
      ok: false,
      unreviewable: true,
      binary: readResult.status === 'binary',
      error: readResult.error
    }
  }
  if (readResult.status === 'unreadable') {
    return { ok: false, error: 'Não foi possível ler o arquivo para revisar.' }
  }

  const current: string | null =
    readResult.status === 'missing' ? null : (readResult as any).current ?? null
  const before: string =
    typeof checkpoint.previousContent === 'string' ? checkpoint.previousContent : ''
  const result = buildUnifiedDiff(before, current ?? '')
  return {
    ok: true,
    path: checkpoint.filePath,
    status:
      checkpoint.previousContent === null
        ? 'created'
        : current === null
          ? 'deleted'
          : 'modified',
    ...result
  }
}

module.exports = {
  executeCodeTurnChanges,
  executeCodeChanges,
  MAX_REVIEW_FILE_BYTES
}
