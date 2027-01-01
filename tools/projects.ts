const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
import type {
  ToolContext,
  CodeStateManager,
  ProjectDefinition,
  PendingProjectRequest
} from '../core/types.ts'
const { getHomeRoot, normalizePath, isInsideOrEqual, resolveCanonicalPath } = require('../core/perimeter.ts')
const {
  PENDING_REQUEST_TTL_MS,
  MAX_PROJECTS,
  MAX_PENDING_REQUESTS
} = require('../core/storage.ts')

const MAX_PROJECT_NAME_LENGTH = 120
const MAX_PATH_LENGTH = 4096
const RESERVED_PROJECT_NAMES = new Set(['home', 'sem projeto', 'sem projeto (home)'])

interface InspectProjectDirectoryResult {
  ok: boolean
  code?: 'empty' | 'relative' | 'missing' | 'not-directory' | 'invalid' | 'system-directory'
  input?: string
  normalized?: string
  canonical?: string
  detail?: string
}

interface ExplicitProjectNameResult {
  provided: boolean
  name: string
  error?: string
}

interface ProjectNameSelection {
  ok: boolean
  name?: string
  error?: string
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return 'Erro desconhecido.'
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function logTolerant(context: ToolContext | undefined, message: string): void {
  try {
    context?.momai?.log?.(message)
  } catch {
    // Logging must never break a tool or route response.
  }
}

async function tryAttachProjectInstructions(
  stateManager: CodeStateManager,
  state: any,
  options: any,
  context?: ToolContext
): Promise<string> {
  try {
    const { attachProjectInstructions } = require('../core/project-instructions.ts')
    const result = await attachProjectInstructions(stateManager, state, options)
    return typeof result === 'string' ? result : ''
  } catch (err) {
    logTolerant(context, `[momai-code] Falha ao carregar instruções do projeto: ${errorMessage(err)}`)
    return ''
  }
}

async function persistState(stateManager: CodeStateManager, state: any): Promise<string | null> {
  try {
    const result: any = await stateManager.save(state)
    if (result && typeof result === 'object' && result.ok === false) {
      return typeof result.error === 'string' && result.error.trim()
        ? result.error
        : 'Falha ao salvar o estado.'
    }
    return null
  } catch (err) {
    return `Falha ao salvar o estado: ${errorMessage(err)}`
  }
}

function pathKey(value: string): string {
  const normalized = normalizePath(value)
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized
}

function isSameOrInsideKey(candidate: string, parent: string): boolean {
  const normCandidate = pathKey(candidate)
  const normParent = pathKey(parent)
  if (normCandidate === normParent) return true
  const sep = path.sep
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`
  return normCandidate.startsWith(prefix)
}

function getBlockedSystemRoots(): string[] {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
    const driveRoot = path.parse(systemRoot).root || 'C:\\'
    return [
      systemRoot,
      process.env.ProgramFiles || path.join(driveRoot, 'Program Files'),
      process.env['ProgramFiles(x86)'] || path.join(driveRoot, 'Program Files (x86)'),
      process.env.ProgramData || path.join(driveRoot, 'ProgramData'),
      path.join(driveRoot, 'System Volume Information'),
      path.join(driveRoot, '$Recycle.Bin'),
      path.join(driveRoot, 'Recovery')
    ].filter(Boolean)
  }

  if (process.platform === 'darwin') {
    return [
      '/System',
      '/Library',
      '/Applications',
      '/Network',
      '/etc',
      '/private/etc',
      '/var',
      '/private/var',
      '/usr',
      '/bin',
      '/sbin',
      '/dev'
    ]
  }

  return [
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    '/bin',
    '/sbin',
    '/usr',
    '/var',
    '/boot',
    '/lib',
    '/lib64',
    '/root',
    '/run',
    '/lost+found'
  ]
}

/**
 * Blocks filesystem roots, UNC share roots, and OS system directories across
 * Windows, macOS, and Linux (resolving symlinks so /etc -> /private/etc is caught).
 */
function isBlockedSystemProjectPath(targetPath: string): { blocked: boolean; reason?: string } {
  const normalized = pathKey(targetPath)
  const parsedRoot = path.parse(targetPath).root
  if (parsedRoot && normalized === pathKey(parsedRoot)) {
    return { blocked: true, reason: 'raiz do sistema de arquivos não pode ser adicionada como projeto' }
  }
  if (process.platform === 'win32' && /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?$/.test(targetPath)) {
    return { blocked: true, reason: 'raiz de compartilhamento de rede não pode ser adicionada como projeto' }
  }

  const tmpDir = os.tmpdir()
  if (tmpDir && isSameOrInsideKey(targetPath, canonicalizeExistingPath(tmpDir))) {
    return { blocked: false }
  }

  for (const blocked of getBlockedSystemRoots()) {
    const blockedCanonical = canonicalizeExistingPath(blocked)
    if (isSameOrInsideKey(targetPath, blockedCanonical)) {
      return { blocked: true, reason: 'diretório do sistema operacional não pode ser adicionado como projeto' }
    }
  }

  return { blocked: false }
}

function canonicalizeExistingPath(value: string): string {
  try {
    return normalizePath(resolveCanonicalPath(value))
  } catch {
    // Keep the lexical path when the target is already gone/unreadable.
    return normalizePath(value)
  }
}

function inspectProjectDirectory(rawPath: unknown): InspectProjectDirectoryResult {
  const input = typeof rawPath === 'string' ? rawPath.trim() : String(rawPath ?? '').trim()
  if (!input) return { ok: false, code: 'empty', input }
  if (input.length > MAX_PATH_LENGTH) {
    return {
      ok: false,
      code: 'invalid',
      input,
      detail: `caminho excede o limite de ${MAX_PATH_LENGTH} caracteres`
    }
  }
  if (!path.isAbsolute(input)) return { ok: false, code: 'relative', input }

  const normalized = normalizePath(input)
  let stat: any
  try {
    if (!fs.existsSync(normalized)) return { ok: false, code: 'missing', input }
    stat = fs.statSync(normalized)
  } catch (err) {
    return { ok: false, code: 'missing', input, detail: errorMessage(err) }
  }
  if (!stat.isDirectory()) return { ok: false, code: 'not-directory', input }

  let canonical: string
  try {
    canonical = normalizePath(resolveCanonicalPath(normalized))
  } catch (err) {
    return { ok: false, code: 'invalid', input, detail: errorMessage(err) }
  }
  if (!path.isAbsolute(canonical)) {
    return { ok: false, code: 'invalid', input, detail: 'caminho canônico inválido' }
  }
  const blocked = isBlockedSystemProjectPath(canonical)
  if (blocked.blocked) {
    return { ok: false, code: 'system-directory', input, detail: blocked.reason }
  }
  return { ok: true, input, normalized, canonical }
}

function getHomeInfo(): { name: string; path: string; canonical: string } {
  const home = getHomeRoot()
  let canonical = normalizePath(home.path)
  try {
    canonical = normalizePath(resolveCanonicalPath(home.path))
  } catch {
    // Home should always exist; keep the lexical path as a last resort.
  }
  return { name: home.name, path: home.path, canonical }
}

function projectCanonicalRoot(project: any): string {
  if (!project || typeof project.path !== 'string' || !project.path) return ''
  return canonicalizeExistingPath(project.path)
}

function findProjectByPath(projects: any[], canonicalPath: string): any | undefined {
  const targetKey = pathKey(canonicalPath)
  return (projects || []).find((project) => {
    if (!project || typeof project.path !== 'string' || !project.path) return false
    return pathKey(canonicalizeExistingPath(project.path)) === targetKey
  })
}

function isReservedProjectName(name: unknown): boolean {
  if (typeof name !== 'string') return false
  return RESERVED_PROJECT_NAMES.has(name.trim().toLowerCase())
}

function sanitizeProjectName(raw: unknown, fallback = 'Projeto'): string {
  const text = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim()
  if (!text) return fallback
  const bounded = text.slice(0, MAX_PROJECT_NAME_LENGTH).trim()
  return bounded || fallback
}

function validateExplicitProjectName(raw: unknown): ExplicitProjectNameResult {
  if (raw === undefined || raw === null) return { provided: false, name: '' }
  const name = typeof raw === 'string' ? raw.trim() : String(raw).trim()
  if (!name) return { provided: false, name: '' }
  if (name.length > MAX_PROJECT_NAME_LENGTH) {
    return {
      provided: true,
      name,
      error: `O nome do projeto deve ter no máximo ${MAX_PROJECT_NAME_LENGTH} caracteres.`
    }
  }
  if (isReservedProjectName(name)) {
    return {
      provided: true,
      name,
      error: `O nome '${name}' é reservado para o modo Home e não pode ser usado em um projeto.`
    }
  }
  return { provided: true, name }
}

function nextUniqueProjectName(projects: any[], baseName: unknown): string {
  let base = sanitizeProjectName(baseName, 'Projeto')
  if (isReservedProjectName(base)) base = 'Projeto'
  const names = new Set((projects || []).map((project) => String(project?.name || '').toLowerCase()))
  if (!names.has(base.toLowerCase())) return base
  let counter = 2
  let candidate = `${base} (${counter})`
  while (names.has(candidate.toLowerCase())) {
    counter += 1
    candidate = `${base} (${counter})`
  }
  return candidate
}

function chooseProjectName(
  projects: any[],
  rawName: unknown,
  fallbackBase: string
): ProjectNameSelection {
  const explicit = validateExplicitProjectName(rawName)
  if (explicit.error) return { ok: false, error: explicit.error }
  if (explicit.provided) {
    const duplicate = (projects || []).some(
      (project) => String(project?.name || '').toLowerCase() === explicit.name.toLowerCase()
    )
    if (duplicate) {
      return { ok: false, error: `Já existe um projeto cadastrado com o nome '${explicit.name}'.` }
    }
    return { ok: true, name: explicit.name }
  }
  return { ok: true, name: nextUniqueProjectName(projects, fallbackBase) }
}

function createProjectRecord(
  canonicalPath: string,
  name: string,
  addedBy: 'page' | 'chat'
): ProjectDefinition {
  return {
    id: `p_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
    name,
    path: canonicalPath,
    addedBy,
    createdAt: new Date().toISOString()
  }
}

function toolFailure(error: string): Record<string, any> {
  return { ok: false, error }
}

function toolInstruction(instruction: string, extra: Record<string, any> = {}): Record<string, any> {
  return { ok: true, instruction, ...extra }
}

async function executeCodeProjects(
  _args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const state = await stateManager.load()
  const home = getHomeRoot()
  const threadId = context?.threadId
  const rawActiveId = threadId && state.activeProjects ? state.activeProjects[threadId] : undefined
  const activeProject =
    rawActiveId && rawActiveId !== 'home'
      ? (state.projects || []).find((project) => project.id === rawActiveId) || null
      : null
  const activeProjectId = activeProject ? activeProject.id : undefined

  const projectList = [
    {
      id: 'home',
      name: home.name,
      path: home.path,
      isActive: !activeProject,
      addedBy: 'system'
    },
    ...(state.projects || []).map((project) => ({
      id: project.id,
      name: project.name,
      path: project.path,
      isActive: activeProjectId === project.id,
      addedBy: project.addedBy,
      lastUsedAt: project.lastUsedAt
    }))
  ]

  return {
    ok: true,
    instruction: JSON.stringify(
      {
        ok: true,
        activeProject: activeProject ? activeProject.name : 'Sem projeto (Home)',
        projectsCount: projectList.length,
        projects: projectList
      },
      null,
      2
    )
  }
}

async function executeCodeProjectUse(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const rawProject = String(args.project || '').trim()
  if (!rawProject) {
    return toolFailure('Parâmetro obrigatório ausente: project.')
  }

  const threadId = context?.threadId || 'default'
  const state = await stateManager.load()
  if (!state.activeProjects) state.activeProjects = {}
  const query = rawProject.toLowerCase()
  const homeInfo = getHomeInfo()

  if (query === 'home' || query === 'sem projeto' || query === 'sem projeto (home)') {
    const previousActive = state.activeProjects[threadId]
    delete state.activeProjects[threadId]
    const saveError = await persistState(stateManager, state)
    if (saveError) {
      if (previousActive !== undefined) state.activeProjects[threadId] = previousActive
      return toolFailure(saveError)
    }
    return toolInstruction(
      `Projeto ativo desta conversa definido para: ${homeInfo.name} (${homeInfo.path}). O acesso desta conversa volta a cobrir a Home inteira e os projetos autorizados.`
    )
  }

  const matched = (state.projects || []).find(
    (project) => String(project?.name || '').toLowerCase() === query
  )
  if (!matched) {
    const validNames = ['home', ...(state.projects || []).map((project) => `"${project.name}"`)]
    return toolFailure(
      `Projeto '${rawProject}' não encontrado. Projetos autorizados disponíveis: ${validNames.join(', ')}.\nPara solicitar autorização de um novo caminho, utilize code_project_request.`
    )
  }

  const previousActive = state.activeProjects[threadId]
  const previousLastUsedAt = matched.lastUsedAt
  state.activeProjects[threadId] = matched.id
  matched.lastUsedAt = new Date().toISOString()
  const saveError = await persistState(stateManager, state)
  if (saveError) {
    if (previousActive === undefined) delete state.activeProjects[threadId]
    else state.activeProjects[threadId] = previousActive
    if (previousLastUsedAt === undefined) delete matched.lastUsedAt
    else matched.lastUsedAt = previousLastUsedAt
    return toolFailure(saveError)
  }

  // The project's AGENTS.md travels with the switch: the model starts the work
  // already aligned with the repository's rules instead of discovering them by
  // trial and error on the next tool calls.
  const instructions = await tryAttachProjectInstructions(
    stateManager,
    state,
    { threadId, project: matched, force: true },
    context
  )

  return toolInstruction(
    `Projeto ativo / Active project for this conversation: ${matched.name} (${matched.path}). Code tools are scoped to this directory; use code_project_use { project: "home" } to return to general access.${instructions}`
  )
}

interface RegisterProjectResult {
  ok: boolean
  project?: ProjectDefinition
  error?: string
}

/**
 * Registers a project whose path is already inside an authorized area. Used
 * when no new permission is being granted, so no confirmation card is shown.
 */
async function registerProject(
  state: any,
  stateManager: CodeStateManager,
  canonicalPath: string,
  rawName: unknown
): Promise<RegisterProjectResult> {
  if (!Array.isArray(state.projects)) state.projects = []

  const existing = findProjectByPath(state.projects, canonicalPath)
  if (existing) return { ok: true, project: existing }

  if (state.projects.length >= MAX_PROJECTS) {
    return {
      ok: false,
      error: `Limite de ${MAX_PROJECTS} projetos cadastrados atingido. Remova um projeto antes de adicionar outro.`
    }
  }

  const fallbackBase = path.basename(canonicalPath) || 'Projeto'
  const nameChoice = chooseProjectName(state.projects, rawName, fallbackBase)
  if (!nameChoice.ok || !nameChoice.name) {
    return { ok: false, error: nameChoice.error || 'Nome de projeto inválido.' }
  }

  const project = createProjectRecord(canonicalPath, nameChoice.name, 'chat')
  state.projects.push(project)
  const saveError = await persistState(stateManager, state)
  if (saveError) {
    state.projects.pop()
    return { ok: false, error: saveError }
  }
  return { ok: true, project }
}

function isPendingExpired(request: any, now: number): boolean {
  const expiresAt = new Date(request?.expiresAt).getTime()
  return !Number.isFinite(expiresAt) || expiresAt <= now
}

function buildProjectRequestResponse(request: PendingProjectRequest): Record<string, any> {
  const parsedRoot = path.parse(request.path).root
  const isWideDrive =
    Boolean(parsedRoot && pathKey(request.path) === pathKey(parsedRoot)) ||
    request.path === '/'
  const isSystemDir = isBlockedSystemProjectPath(request.path).blocked

  const warningNote = isWideDrive || isSystemDir
    ? ' (Atenção: este diretório abrange arquivos amplos do sistema)'
    : ''

  const structuredResponse = {
    type: 'generic-extension',
    extension: 'momai-code',
    header: {
      title: 'Autorização de Acesso a Projeto',
      subtitle: `O agente de código solicitou permissão para trabalhar na pasta:${warningNote}`
    },
    items: [
      {
        id: request.id,
        label: request.name,
        description: request.path,
        badge: { text: 'Aguardando Aprovação', variant: 'warning' },
        primaryAction: {
          type: 'primary',
          label: 'Adicionar Projeto',
          endpoint: '/extensions/momai-code/projects/confirm',
          payload: { requestId: request.id },
          actionType: 'execute'
        },
        actions: [
          {
            type: 'ghost',
            label: 'Cancelar',
            endpoint: '/extensions/momai-code/projects/cancel',
            payload: { requestId: request.id },
            actionType: 'execute'
          }
        ]
      }
    ]
  }

  return {
    ok: true,
    structuredResponse,
    instruction: JSON.stringify({
      status: 'PROJECT_REQUEST_CARD_RENDERED',
      requestId: request.id,
      name: request.name,
      path: request.path,
      message:
        'Um card de autorização foi apresentado ao usuário no chat. O acesso só será liberado se o usuário clicar em "Adicionar Projeto".'
    })
  }
}

async function executeCodeProjectRequest(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  _context?: ToolContext
): Promise<any> {
  const inspected = inspectProjectDirectory(args.path)
  if (!inspected.ok) {
    const input = inspected.input || ''
    switch (inspected.code) {
      case 'empty':
        return toolFailure('Parâmetro obrigatório ausente: path.')
      case 'relative':
        return toolFailure(
          `O caminho '${input}' deve ser absoluto para adicionar um novo projeto.`
        )
      case 'missing':
        return toolFailure(
          `O caminho especificado não existe no sistema: '${input}'.`
        )
      case 'not-directory':
        return toolFailure(
          `O caminho especificado não é um diretório: '${input}'.`
        )
      case 'system-directory':
        return toolFailure(
          `Por segurança, '${input}' não pode ser adicionado como projeto (${inspected.detail || 'diretório do sistema'}). Escolha uma subpasta de trabalho.`
        )
      default:
        return toolFailure(
          `Não foi possível validar o caminho '${input}': ${inspected.detail || 'caminho inválido'}.`
        )
    }
  }

  const canonical = inspected.canonical
  if (!canonical) return toolFailure('Não foi possível resolver o caminho do projeto.')
  const state = await stateManager.load()
  if (!Array.isArray(state.projects)) state.projects = []
  if (!Array.isArray(state.pendingRequests)) state.pendingRequests = []

  const homeInfo = getHomeInfo()

  const existing = findProjectByPath(state.projects, canonical)
  if (existing) {
    return toolInstruction(
      `A pasta '${canonical}' já é o projeto autorizado '${existing.name}'. Use code_project_use { project: "${existing.name}" } para ativá-lo nesta conversa.`
    )
  }

  if (pathKey(canonical) === pathKey(homeInfo.canonical)) {
    return toolInstruction(
      `A pasta '${canonical}' é a própria Home, que já é a base padrão da extensão. Use code_project_use { project: "home" } para o modo geral.`
    )
  }

  // Paths inside Home (or inside an already authorized project) add no new
  // access: they are registered directly, without the confirmation card. The
  // card stays reserved for paths outside every authorized root, where real
  // permission is being granted. Registering a subfolder is how the user scopes
  // the assistant to one project, so nesting is allowed on purpose.
  const insideHome = isInsideOrEqual(canonical, homeInfo.canonical)
  const insideAuthorizedProject = state.projects.some((project) =>
    isInsideOrEqual(canonical, projectCanonicalRoot(project))
  )
  if (insideHome || insideAuthorizedProject) {
    const registered = await registerProject(state, stateManager, canonical, args.name)
    if (!registered.ok || !registered.project) {
      return toolFailure(registered.error || 'Não foi possível adicionar o projeto.')
    }
    const project = registered.project
    return toolInstruction(
      `Projeto '${project.name}' adicionado (${project.path}). O caminho já estava dentro de uma área autorizada (${insideHome ? 'a Home' : 'um projeto existente'}), então nenhuma autorização nova foi necessária. ` +
        `Chame code_project_use { project: "${project.name}" } para ativá-lo: as ferramentas da conversa ficam limitadas a essa pasta e o AGENTS.md do repositório é carregado quando existir.`
    )
  }

  const explicit = validateExplicitProjectName(args.name)
  if (explicit.error) return toolFailure(explicit.error)
  let suggestedName = explicit.provided
    ? explicit.name
    : sanitizeProjectName(path.basename(canonical), 'Novo Projeto')
  if (!explicit.provided && isReservedProjectName(suggestedName)) {
    suggestedName = 'Novo Projeto'
  }

  const now = Date.now()
  const originalPending = state.pendingRequests.slice()
  const activePending = state.pendingRequests.filter((request: any) => !isPendingExpired(request, now))
  const pendingPruned = activePending.length !== state.pendingRequests.length

  const duplicate = activePending.find((request: any) => {
    if (!request || typeof request.path !== 'string' || !request.path) return false
    return pathKey(canonicalizeExistingPath(request.path)) === pathKey(canonical)
  })

  if (pendingPruned) {
    state.pendingRequests.splice(0, state.pendingRequests.length, ...activePending)
  }

  if (duplicate) {
    if (pendingPruned) {
      const saveError = await persistState(stateManager, state)
      if (saveError) {
        state.pendingRequests.splice(0, state.pendingRequests.length, ...originalPending)
        return toolFailure(saveError)
      }
    }
    return buildProjectRequestResponse(duplicate)
  }

  if (activePending.length >= MAX_PENDING_REQUESTS) {
    state.pendingRequests.splice(0, state.pendingRequests.length, ...originalPending)
    return toolFailure(
      `Limite de ${MAX_PENDING_REQUESTS} solicitações pendentes atingido. Confirme ou cancele uma solicitação existente antes de criar outra.`
    )
  }

  const requestId = `req_proj_${now}_${crypto.randomBytes(6).toString('hex')}`
  const request: PendingProjectRequest = {
    id: requestId,
    name: suggestedName,
    path: canonical,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PENDING_REQUEST_TTL_MS).toISOString()
  }

  // Guard request in state with 15m TTL
  state.pendingRequests.push(request)
  const saveError = await persistState(stateManager, state)
  if (saveError) {
    state.pendingRequests.splice(0, state.pendingRequests.length, ...originalPending)
    return toolFailure(saveError)
  }

  return buildProjectRequestResponse(request)
}

async function executeCodeChatContext(
  _args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const threadId = context?.threadId || 'default'
  const state = await stateManager.load()
  const activeProjectId = state.activeProjects ? state.activeProjects[threadId] : undefined

  if (!activeProjectId || activeProjectId === 'home') {
    return toolInstruction('')
  }

  const matched = (state.projects || []).find((project) => project.id === activeProjectId)
  if (!matched) {
    return toolInstruction('')
  }

  const instructions = await tryAttachProjectInstructions(
    stateManager,
    state,
    { threadId, project: matched },
    context
  )

  return toolInstruction(
    `[MomAI Code - Projeto Ativo / Active Project: "${matched.name}"]\nThe user selected project "${matched.name}" (${matched.path}) for this conversation. Execute code tools (code_read, code_grep, code_glob, code_bash, etc.) within this directory without asking for project confirmation.${instructions}`
  )
}

module.exports = {
  executeCodeProjects,
  executeCodeProjectUse,
  executeCodeProjectRequest,
  executeCodeChatContext,
  MAX_PROJECTS,
  MAX_PENDING_REQUESTS,
  MAX_PROJECT_NAME_LENGTH,
  errorMessage,
  isRecord,
  inspectProjectDirectory,
  pathKey,
  canonicalizeExistingPath,
  getHomeInfo,
  projectCanonicalRoot,
  findProjectByPath,
  isReservedProjectName,
  sanitizeProjectName,
  validateExplicitProjectName,
  nextUniqueProjectName,
  chooseProjectName,
  createProjectRecord,
  persistState,
  tryAttachProjectInstructions,
  logTolerant
}
