const { rollbackCheckpoints } = require('../core/checkpoints.ts')
import type { ToolContext, CodeStateManager } from '../core/types.ts'

async function executeCodeRollback(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const contextThreadId =
    typeof context?.threadId === 'string' && context.threadId.trim()
      ? context.threadId.trim()
      : undefined
  const rawArgThreadId = args?.threadId
  if (rawArgThreadId !== undefined && rawArgThreadId !== null && typeof rawArgThreadId !== 'string') {
    return { ok: false, error: 'threadId inválido para reversão.', code: 'invalid_thread_id' }
  }
  const argThreadId =
    typeof rawArgThreadId === 'string' && rawArgThreadId.trim() ? rawArgThreadId.trim() : undefined
  if (contextThreadId && argThreadId && contextThreadId !== argThreadId) {
    return {
      ok: false,
      error: `threadId '${argThreadId}' diverge da conversa atual '${contextThreadId}'; reversão recusada.`,
      code: 'thread_mismatch'
    }
  }
  const threadId = contextThreadId || argThreadId || 'default'

  const trustedMessageId =
    typeof context?.messageId === 'string' && context.messageId.trim()
      ? context.messageId.trim()
      : undefined
  const argMessageId = args?.messageId
  if (
    trustedMessageId &&
    argMessageId !== undefined &&
    argMessageId !== null &&
    argMessageId !== trustedMessageId
  ) {
    return {
      ok: false,
      error: 'messageId diverge do contexto confiável do host; reversão recusada.',
      code: 'message_mismatch'
    }
  }
  const messageId = trustedMessageId ?? argMessageId
  const timestamp = args?.timestamp

  let state
  try {
    state = await stateManager.load()
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || String(err),
      code: err?.code || 'storage_read_failed',
      restoredCount: 0,
      restoredFiles: [],
      failedCount: 0,
      failedFiles: [],
      errors: []
    }
  }

  let result
  try {
    result = rollbackCheckpoints(threadId, { messageId, timestamp, state })
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || String(err),
      code: err?.code || 'rollback_failed',
      restoredCount: 0,
      restoredFiles: [],
      failedCount: 0,
      failedFiles: [],
      errors: []
    }
  }

  const failed = result.failedCount > 0
  const instruction = failed
    ? `Reversão parcial: ${result.restoredCount} arquivo(s) restaurado(s), ${result.failedCount} falhou(ram) (${result.failedFiles.join(', ')}). Os checkpoints com falha foram mantidos para nova tentativa.`
    : result.restoredCount > 0
      ? `Reversão de código concluída: ${result.restoredCount} arquivo(s) restaurado(s) para o estado anterior.`
      : 'Nenhuma alteração de código pendente de reversão para este ponto.'

  return {
    ok: !failed,
    ...result,
    ...(failed
      ? { error: `Falha ao reverter ${result.failedCount} arquivo(s): ${result.errors.map((e: any) => `${e.filePath}: ${e.error}`).join('; ')}` }
      : {}),
    instruction
  }
}

module.exports = {
  executeCodeRollback
}
