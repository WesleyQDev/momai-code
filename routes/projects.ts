import type {
  ToolContext,
  CodeStateManager,
  ProjectDefinition,
  PendingProjectRequest
} from '../core/types.ts'
const {
  MAX_PROJECTS,
  inspectProjectDirectory,
  findProjectByPath,
  nextUniqueProjectName,
  createProjectRecord,
  persistState
} = require('../tools/projects.ts')

function routeFailure(error: string): Record<string, any> {
  return { ok: false, error }
}

function routeSuccess(message: string, extra: Record<string, any> = {}): Record<string, any> {
  return { ok: true, message, ...extra }
}

function confirmErrorMessage(input: string, code: string, detail?: string): string {
  switch (code) {
    case 'missing':
      return `A pasta solicitada não existe mais: '${input}'.`
    case 'not-directory':
      return `O caminho solicitado não é mais um diretório: '${input}'.`
    case 'system-directory':
      return `Por segurança, '${input}' não pode ser autorizado como projeto (${detail || 'diretório do sistema'}).`
    default:
      return `Não foi possível validar a pasta solicitada '${input}': ${detail || 'caminho inválido'}.`
  }
}

async function executeCodeProjectConfirm(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  _context?: ToolContext
): Promise<any> {
  const requestId = String(args.requestId || '').trim()
  if (!requestId) {
    return routeFailure('requestId ausente')
  }

  const state = await stateManager.load()
  if (!Array.isArray(state.pendingRequests)) state.pendingRequests = []
  if (!Array.isArray(state.projects)) state.projects = []

  const reqIndex = state.pendingRequests.findIndex((request) => request?.id === requestId)
  if (reqIndex < 0) {
    return routeFailure(
      'Solicitação expirada ou não encontrada. Peça ao agente para solicitar novamente se necessário.'
    )
  }

  const request: PendingProjectRequest = state.pendingRequests[reqIndex]

  const removeRequestAndSave = async (): Promise<string | null> => {
    state.pendingRequests.splice(reqIndex, 1)
    const saveError = await persistState(stateManager, state)
    if (saveError) {
      state.pendingRequests.splice(reqIndex, 0, request)
      return saveError
    }
    return null
  }

  // Revalidate expiration (the stored TTL may have elapsed while the card was open).
  const expiresAt = new Date(request.expiresAt).getTime()
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    const saveError = await removeRequestAndSave()
    if (saveError) return routeFailure(saveError)
    return routeFailure(
      'Solicitação expirada. Peça ao agente para solicitar novamente se necessário.'
    )
  }

  // Revalidate the folder itself before granting access.
  const inspected = inspectProjectDirectory(request.path)
  if (!inspected.ok) {
    const saveError = await removeRequestAndSave()
    if (saveError) return routeFailure(saveError)
    return routeFailure(confirmErrorMessage(inspected.input, inspected.code, inspected.detail))
  }

  const canonical = inspected.canonical
  const existing = findProjectByPath(state.projects, canonical)
  if (existing) {
    const saveError = await removeRequestAndSave()
    if (saveError) return routeFailure(saveError)
    return routeSuccess(
      `Projeto '${existing.name}' (${existing.path}) já estava autorizado; a solicitação pendente foi encerrada.`,
      { project: existing, alreadyExists: true }
    )
  }

  if (state.projects.length >= MAX_PROJECTS) {
    return routeFailure(
      `Limite de ${MAX_PROJECTS} projetos cadastrados atingido. Remova um projeto antes de confirmar outro.`
    )
  }

  const name = nextUniqueProjectName(state.projects, request.name)
  const newProject: ProjectDefinition = createProjectRecord(canonical, name, 'chat')

  state.pendingRequests.splice(reqIndex, 1)
  state.projects.push(newProject)
  const saveError = await persistState(stateManager, state)
  if (saveError) {
    state.projects.pop()
    state.pendingRequests.splice(reqIndex, 0, request)
    return routeFailure(saveError)
  }

  return routeSuccess(`Projeto '${newProject.name}' (${newProject.path}) adicionado com sucesso!`, {
    project: newProject
  })
}

async function executeCodeProjectCancel(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  _context?: ToolContext
): Promise<any> {
  const requestId = String(args.requestId || '').trim()
  if (!requestId) {
    return routeFailure('requestId ausente')
  }

  const state = await stateManager.load()
  if (!Array.isArray(state.pendingRequests)) state.pendingRequests = []
  const reqIndex = state.pendingRequests.findIndex((request) => request?.id === requestId)

  if (reqIndex >= 0) {
    const removed = state.pendingRequests.splice(reqIndex, 1)[0]
    const saveError = await persistState(stateManager, state)
    if (saveError) {
      state.pendingRequests.splice(reqIndex, 0, removed)
      return routeFailure(saveError)
    }
  }

  return routeSuccess('Solicitação de acesso a projeto cancelada.')
}

module.exports = {
  executeCodeProjectConfirm,
  executeCodeProjectCancel
}
