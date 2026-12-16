const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
import type { Stats } from 'node:fs'
import type { MomAiCodeStorageState } from './types.ts'

export interface ResolvedRoot {
  id: string
  name: string
  path: string
  canonicalPath: string
  isHome: boolean
}

const RESERVED_PROJECT_NAMES = new Set(['home', 'sem projeto', 'sem projeto (home)'])

function isReservedProjectName(name: string): boolean {
  return RESERVED_PROJECT_NAMES.has(String(name || '').trim().toLowerCase())
}

function expandTilde(input: string): string {
  if (input === '~') return os.homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2))
  }
  if (input.startsWith('~')) {
    throw new Error(`Caminho inválido: atalho de usuário '${input}' não é suportado com segurança.`)
  }
  return input
}

function normalizePath(p: string): string {
  if (typeof p !== 'string') {
    throw new Error('Caminho inválido.')
  }
  if (p.includes('\0')) {
    throw new Error('Caminho inválido: caractere nulo.')
  }

  let input = expandTilde(p)
  if (process.platform === 'win32') {
    // Strip Win32 namespace prefixes (`\\?\`, `\\.\`) before normalizing.
    if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(input)) {
      input = '\\\\' + input.replace(/^[\\/]{2}\?[\\/]UNC[\\/]/i, '')
    } else if (/^[\\/]{2}[?.][\\/]/.test(input)) {
      input = input.replace(/^[\\/]{2}[?.][\\/]/, '')
    }
  }

  let resolved = path.resolve(input)
  if (process.platform === 'win32') {
    if (/^[a-zA-Z]:/.test(resolved)) {
      resolved = resolved[0].toUpperCase() + resolved.slice(1)
    }
    // A colon outside the drive prefix is an NTFS alternate data stream.
    const afterDrive = /^[a-zA-Z]:/.test(resolved) ? resolved.slice(2) : resolved
    if (afterDrive.includes(':')) {
      throw new Error(`Caminho inválido: '${p}' contém ':' (ADS não permitido).`)
    }
    const root = path.parse(resolved).root
    const remainder = resolved.slice(root.length)
    for (const segment of remainder.split(/[\\/]+/)) {
      if (!segment) continue
      if (/[. ]$/.test(segment)) {
        throw new Error(`Caminho inválido: '${p}' tem segmento terminado em ponto ou espaço.`)
      }
    }
  }
  return resolved
}

function realpathNormalized(abs: string): string {
  const real =
    typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(abs) : fs.realpathSync(abs)
  return normalizePath(real)
}

function lstatExisting(target: string): Stats | null {
  try {
    return fs.lstatSync(target) as Stats
  } catch (err: unknown) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new Error(`Não foi possível verificar o caminho '${target}' com segurança.`)
  }
}

function canonicalizeRootOrNull(root: ResolvedRoot): string | null {
  try {
    return resolveCanonicalPath(root.path)
  } catch {
    return null
  }
}

function makeRoot(id: string, name: string, rawPath: string, isHome: boolean): ResolvedRoot {
  const lexical = normalizePath(rawPath)
  let canonicalPath = lexical
  try {
    canonicalPath = resolveCanonicalPath(lexical)
  } catch {
    canonicalPath = lexical
  }
  return {
    id,
    name,
    path: lexical,
    canonicalPath,
    isHome
  }
}

function getHomeRoot(): ResolvedRoot {
  return makeRoot('home', 'Sem projeto (Home)', os.homedir(), true)
}

function getAllAllowedRoots(state: MomAiCodeStorageState): ResolvedRoot[] {
  const roots: ResolvedRoot[] = []
  const projects = state && Array.isArray(state.projects) ? state.projects : []
  for (const proj of projects) {
    if (!proj || typeof proj !== 'object') continue
    if (typeof proj.id !== 'string' || typeof proj.path !== 'string' || !proj.path.trim()) continue
    try {
      roots.push(makeRoot(proj.id, String(proj.name || proj.id), proj.path, false))
    } catch {
      continue
    }
  }
  // Sort projects by path length descending (most specific first)
  roots.sort((a, b) => b.path.length - a.path.length)

  // Add Home at the end as general fallback
  roots.push(getHomeRoot())
  return roots
}

function resolveTargetRoot(
  state: MomAiCodeStorageState,
  projectArg?: string,
  threadId?: string
): ResolvedRoot {
  const projects = state && Array.isArray(state.projects) ? state.projects : []

  // Explicit project argument
  if (typeof projectArg === 'string' && projectArg.trim().length > 0) {
    const query = projectArg.trim().toLowerCase()
    if (RESERVED_PROJECT_NAMES.has(query)) {
      return getHomeRoot()
    }
    const matches = projects.filter(
      (p) => p && typeof p.name === 'string' && p.name.trim().toLowerCase() === query
    )
    if (matches.length > 1) {
      throw new Error(
        `Nome de projeto ambíguo: '${projectArg}'. Renomeie um dos projetos para continuar.`
      )
    }
    const match = matches[0]
    if (!match) {
      const validNames = ['home', ...projects.map((p) => `"${p?.name || ''}"`)]
      throw new Error(
        `Projeto '${projectArg}' não encontrado entre os projetos autorizados. Projetos disponíveis: ${validNames.join(', ')}.`
      )
    }
    return makeRoot(match.id, match.name, match.path, false)
  }

  // Active project for this chat thread. A dangling reference fails closed
  // instead of silently falling back to Home and the union of every project.
  if (
    threadId &&
    state &&
    state.activeProjects &&
    Object.prototype.hasOwnProperty.call(state.activeProjects, threadId)
  ) {
    const activeId = state.activeProjects[threadId]
    if (typeof activeId === 'string' && activeId.trim().length > 0) {
      const match = projects.find((p) => p && p.id === activeId)
      if (!match) {
        throw new Error(
          `O projeto ativo desta conversa (id '${activeId}') não existe mais. ` +
            "Ative um projeto válido com code_project_use ou use o modo 'home' explicitamente."
        )
      }
      return makeRoot(match.id, match.name, match.path, false)
    }
  }

  // Default: Home
  return getHomeRoot()
}

/**
 * Resolves the folder a terminal call will run in from the call arguments.
 *
 * The permission policy and the executor both go through this helper, so the
 * folder evaluated for the approval is always the folder the command runs in:
 * an explicit `project` argument wins; without it, the conversation's active
 * project (or Home) is used.
 */
function resolveCommandRoot(
  state: MomAiCodeStorageState,
  args: Record<string, unknown> | undefined,
  threadId?: string
): ResolvedRoot {
  const projectArg =
    typeof args?.project === 'string' && args.project.trim().length > 0 ? args.project : undefined
  return resolveTargetRoot(state, projectArg, threadId)
}

/**
 * Checks if targetPath is strictly inside or equal to parentPath.
 */
function isInsideOrEqual(targetPath: string, parentPath: string): boolean {
  const normalizedTarget = normalizePath(targetPath)
  const normalizedParent = normalizePath(parentPath)

  if (process.platform === 'win32') {
    const lowerTarget = normalizedTarget.toLowerCase()
    const lowerParent = normalizedParent.toLowerCase()
    if (lowerTarget === lowerParent) return true
    return lowerTarget.startsWith(
      lowerParent.endsWith(path.sep) ? lowerParent : lowerParent + path.sep
    )
  }

  if (normalizedTarget === normalizedParent) return true
  return normalizedTarget.startsWith(
    normalizedParent.endsWith(path.sep) ? normalizedParent : normalizedParent + path.sep
  )
}

/**
 * Resolves the real, canonical path to prevent symlink traversal and escapes.
 * If the leaf does not exist yet, resolves the deepest existing ancestor.
 * Fails closed when checking or resolving an existing path is not possible
 * (dangling symlink, permission error, invalid path).
 */
function resolveCanonicalPath(targetPath: string): string {
  const abs = normalizePath(targetPath)
  const existing = lstatExisting(abs)
  if (existing) {
    try {
      return realpathNormalized(abs)
    } catch {
      throw new Error(
        `Não foi possível resolver o caminho '${targetPath}' com segurança (link inválido ou inacessível).`
      )
    }
  }

  // Find the deepest existing ancestor using lstat so dangling links are
  // detected instead of being treated as a regular segment.
  let current = abs
  const segments: string[] = []
  let foundAncestor = false
  while (true) {
    const parent = path.dirname(current)
    if (parent === current) break
    segments.unshift(path.basename(current))
    current = parent
    if (lstatExisting(current)) {
      foundAncestor = true
      break
    }
  }
  if (!foundAncestor) {
    if (!lstatExisting(current)) {
      throw new Error(`Não foi possível resolver o ancestral de '${targetPath}' com segurança.`)
    }
  }

  let canonicalParent: string
  try {
    canonicalParent = realpathNormalized(current)
  } catch {
    throw new Error(
      `Não foi possível resolver o ancestral '${current}' de '${targetPath}' com segurança.`
    )
  }

  return segments.length > 0
    ? normalizePath(path.join(canonicalParent, ...segments))
    : canonicalParent
}

export interface PerimeterCheckResult {
  fullPath: string
  canonicalPath: string
  baseRoot: ResolvedRoot
  allowed: boolean
  matchedRoot?: ResolvedRoot
}

export interface PerimeterOptions {
  /**
   * Extra read-only roots for this call only (e.g. the working copies the host
   * staged for the current message's attachments). Read tools pass them; write
   * tools never do, so attachments stay read-only for the extension.
   */
  extraReadRoots?: string[]
}

/**
 * Canonical roots authorized for a command evaluated in `baseRoot`'s scope.
 * Home mode keeps the union of Home and the authorized projects; a project
 * scope is limited to that project root.
 */
function getCommandAllowedRoots(
  state: MomAiCodeStorageState,
  baseRoot?: ResolvedRoot
): string[] {
  const root = baseRoot || getHomeRoot()
  const roots = root.isHome ? getAllAllowedRoots(state) : [root]
  const paths: string[] = []
  for (const candidate of roots) {
    try {
      paths.push(resolveCanonicalPath(candidate.path))
    } catch {
      // Fail closed: an unresolvable root is simply not authorized.
    }
  }
  return paths
}

/**
 * Validates that the target path resides within the allowed perimeter.
 *
 * - Home mode (no project in use): the perimeter is the union (Home plus every
 *   authorized project), so any authorized path stays reachable.
 * - Project in use (active project or an explicit `project` argument): the
 *   conversation is scoped to that project's root, even when the path is inside
 *   the user's Home. This is what makes "work on this project" mean the
 *   assistant stays inside it; `code_project_use` switches the scope.
 * - `options.extraReadRoots` adds per-call read allowances (host-staged
 *   attachments) without widening the writable perimeter.
 */
function validatePerimeter(
  inputPath: string,
  state: MomAiCodeStorageState,
  projectArg?: string,
  threadId?: string,
  options?: PerimeterOptions
): PerimeterCheckResult {
  if (typeof inputPath !== 'string') {
    throw new Error('Caminho inválido.')
  }
  const baseRoot = resolveTargetRoot(state, projectArg, threadId)
  const expandedInput = expandTilde(inputPath)
  const resolvedPath = path.isAbsolute(expandedInput)
    ? normalizePath(expandedInput)
    : normalizePath(path.resolve(baseRoot.path, expandedInput))

  const canonical = resolveCanonicalPath(resolvedPath)
  const baseRoots = baseRoot.isHome ? getAllAllowedRoots(state) : [baseRoot]
  const extraRoots: ResolvedRoot[] = []
  const extraCandidates = Array.isArray(options?.extraReadRoots) ? options.extraReadRoots : []
  for (let index = 0; index < extraCandidates.length; index++) {
    const candidate = extraCandidates[index]
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue
    try {
      const canonicalCandidate = resolveCanonicalPath(candidate)
      extraRoots.push({
        id: `turn-attachment-${index}`,
        name: 'Anexo da conversa (somente leitura)',
        path: canonicalCandidate,
        canonicalPath: canonicalCandidate,
        isHome: false
      })
    } catch {
      // An attachment root that cannot be canonicalized is not authorized.
    }
  }

  let matchedRoot: ResolvedRoot | undefined
  for (const root of [...baseRoots, ...extraRoots]) {
    const canonicalRoot = canonicalizeRootOrNull(root)
    if (!canonicalRoot) continue
    if (isInsideOrEqual(canonical, canonicalRoot)) {
      matchedRoot = root
      break
    }
  }

  if (!matchedRoot) {
    const rootList = baseRoots.map((r) => `${r.name} (${r.path})`).join('\n - ')
    const scopeHint = baseRoot.isHome
      ? 'Para acessar outra pasta fora da Home, solicite autorização com code_project_request.'
      : `O escopo atual é o projeto '${baseRoot.name}'. Use code_project_use { project: "home" } ou o nome de outro projeto para mudar o escopo desta conversa.`
    throw new Error(
      `Acesso negado: o caminho '${inputPath}' (resolvido como '${canonical}') está fora do perímetro de trabalho autorizado.\nRaízes autorizadas agora:\n - ${rootList}\n${scopeHint}`
    )
  }

  return {
    fullPath: resolvedPath,
    canonicalPath: canonical,
    baseRoot,
    allowed: true,
    matchedRoot
  }
}

module.exports = {
  normalizePath,
  getHomeRoot,
  getAllAllowedRoots,
  resolveTargetRoot,
  resolveCommandRoot,
  isInsideOrEqual,
  resolveCanonicalPath,
  validatePerimeter,
  isReservedProjectName,
  getCommandAllowedRoots
}
