const { CodeStateManager } = require('./core/storage.ts')
import type { ToolContext, TurnAttachment } from './core/types.ts'
const { executeCodeBash } = require('./tools/bash.ts')
const { executeCodeRead, executeCodeWrite, executeCodeEdit, executeCodeList } = require('./tools/files.ts')
const { executeCodeAttach } = require('./tools/attachments.ts')
const {
  executeCodeProjects,
  executeCodeProjectUse,
  executeCodeProjectRequest,
  executeCodeChatContext
} = require('./tools/projects.ts')
const { executeCodeGlob, executeCodeGrep } = require('./tools/search.ts')
const { executeCodeSettings } = require('./routes/settings.ts')
const {
  executeCodeProjectConfirm,
  executeCodeProjectCancel
} = require('./routes/projects.ts')
const { executeCodeCommandPolicy } = require('./tools/policy.ts')
const { executeCodeProcess } = require('./tools/process.ts')
const { executeCodeRollback } = require('./tools/rollback.ts')
const { executeCodeTurnChanges, executeCodeChanges } = require('./tools/changes.ts')

const stateManager = new CodeStateManager()

type UnknownRecord = Record<string, any>

interface NormalizedCall {
  toolName: string
  args: Record<string, any>
  context: ToolContext
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/** Root payload plus nested context/payload records, in priority order. */
function collectSources(root: unknown): UnknownRecord[] {
  if (!isRecord(root)) return []
  const sources: UnknownRecord[] = [root]
  if (isRecord(root.context)) sources.push(root.context)
  if (isRecord(root.payload)) {
    sources.push(root.payload)
    if (isRecord(root.payload.context)) sources.push(root.payload.context)
  }
  return sources
}

/** Attachments of the current message, however the host delivered them. */
function resolveAttachments(sources: UnknownRecord[]): TurnAttachment[] | undefined {
  for (const source of sources) {
    if (Array.isArray(source.attachments) && source.attachments.length > 0) {
      return source.attachments as TurnAttachment[]
    }
  }
  return undefined
}

function resolveArgs(sources: UnknownRecord[]): Record<string, any> {
  for (const source of sources) {
    if (isRecord(source.args)) return source.args
  }
  return {}
}

function normalizeStringCall(
  toolName: string,
  maybeArgs: unknown,
  maybeContext: unknown
): NormalizedCall {
  const args = isRecord(maybeArgs) ? maybeArgs : {}
  const sources = collectSources(maybeContext)
  const contextRecord = isRecord(maybeContext) ? maybeContext : undefined
  const momai = contextRecord
    ? isRecord(contextRecord.momai)
      ? contextRecord.momai
      : contextRecord
    : undefined
  const context: ToolContext = {
    toolName,
    args,
    threadId: firstString(...sources.map((source) => source.threadId)),
    turnStartedAt: firstFiniteNumber(...sources.map((source) => source.turnStartedAt)),
    attachments: resolveAttachments(sources),
    momai
  }
  return { toolName, args, context }
}

function normalizeObjectCall(payload: UnknownRecord): NormalizedCall {
  const sources = collectSources(payload)
  const toolName = firstString(payload.toolName, payload.tool, payload.name) || ''
  const args = resolveArgs(sources)

  let momai: UnknownRecord | undefined
  if (isRecord(payload.momai)) {
    momai = payload.momai
  } else if (isRecord(payload.context)) {
    momai = isRecord(payload.context.momai) ? payload.context.momai : payload.context
  } else if (isRecord(payload.payload)) {
    if (isRecord(payload.payload.momai)) momai = payload.payload.momai
    else if (isRecord(payload.payload.context)) {
      momai = isRecord(payload.payload.context.momai)
        ? payload.payload.context.momai
        : payload.payload.context
    }
  }

  const context: ToolContext = {
    toolName,
    args,
    threadId: firstString(...sources.map((source) => source.threadId)),
    turnStartedAt: firstFiniteNumber(...sources.map((source) => source.turnStartedAt)),
    attachments: resolveAttachments(sources),
    momai
  }
  return { toolName, args, context }
}

function errorResult(error: unknown, toolName?: string): Record<string, any> {
  const message =
    isRecord(error) && typeof error.message === 'string' && error.message
      ? error.message
      : typeof error === 'string' && error
        ? error
        : 'Erro desconhecido.'
  const result: Record<string, any> = { ok: false, error: message }
  if (isRecord(error) && typeof error.code === 'string' && error.code) {
    result.errorCode = error.code
  }
  if (toolName) {
    result.instruction = `Erro na execução de ${toolName}: ${message}`
  }
  return result
}

async function execute(payloadOrTool: any, maybeArgs?: any, maybeContext?: any): Promise<any> {
  let call: NormalizedCall

  if (typeof payloadOrTool === 'string') {
    call = normalizeStringCall(payloadOrTool, maybeArgs, maybeContext)
  } else if (isRecord(payloadOrTool)) {
    call = normalizeObjectCall(payloadOrTool)
  } else {
    return errorResult('Formato de chamada inválido.')
  }

  const { toolName, args, context } = call

  // Bind storage bridge if provided by host
  if (context.momai?.storage) {
    stateManager.setBridge(context.momai.storage)
  }

  try {
    switch (toolName) {
      // Public tools
      case 'code_bash':
        return await executeCodeBash(args, stateManager, context)
      case 'code_read':
        return await executeCodeRead(args, stateManager, context)
      case 'code_write':
        return await executeCodeWrite(args, stateManager, context)
      case 'code_edit':
        return await executeCodeEdit(args, stateManager, context)
      case 'code_list':
        return await executeCodeList(args, stateManager, context)
      case 'code_attach':
        return await executeCodeAttach(args, stateManager, context)
      case 'code_projects':
        return await executeCodeProjects(args, stateManager, context)
      case 'code_chat_context':
        return await executeCodeChatContext(args, stateManager, context)
      case 'code_project_use':
        return await executeCodeProjectUse(args, stateManager, context)
      case 'code_project_request':
        return await executeCodeProjectRequest(args, stateManager, context)
      case 'code_command_policy':
        return await executeCodeCommandPolicy(args, stateManager, context)
      case 'code_process':
        return await executeCodeProcess(args, stateManager, context)
      case 'code_glob':
        return await executeCodeGlob(args, stateManager, context)
      case 'code_grep':
        return await executeCodeGrep(args, stateManager, context)

      // Route / Internal tools
      case 'code_settings':
        return await executeCodeSettings(args, stateManager, context)
      case 'code_project_confirm':
        return await executeCodeProjectConfirm(args, stateManager, context)
      case 'code_project_cancel':
        return await executeCodeProjectCancel(args, stateManager, context)
      case 'code_rollback':
        return await executeCodeRollback(args, stateManager, context)
      case 'code_turn_changes':
        return await executeCodeTurnChanges(args, stateManager, context)
      case 'code_changes':
        return await executeCodeChanges(args, stateManager, context)

      default:
        return errorResult(`Ferramenta desconhecida: '${toolName}'.`)
    }
  } catch (err) {
    return errorResult(err, toolName)
  }
}

module.exports = {
  execute,
  executeTool: execute
}
