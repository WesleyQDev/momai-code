import type { ToolContext, TurnAttachment } from './types.ts'
const fs = require('node:fs')
const path = require('node:path')

/**
 * Helpers for the attachments the host staged for the current message.
 *
 * The host (Momai core) writes a working copy of every chat attachment and
 * hands their absolute paths to each extension tool call through the tool
 * context. These copies are the only attachment files this extension may read:
 * they are granted per call as read-only roots and expire with the
 * conversation. The extension never touches the user's original file.
 */

function normalizeForCompare(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/g, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function canonicalAttachmentKey(value: string): string {
  const trimmed = String(value || '').trim()
  if (!trimmed) return ''
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(trimmed) : fs.realpathSync(trimmed)
    return normalizeForCompare(String(real))
  } catch {
    try {
      return normalizeForCompare(path.resolve(trimmed))
    } catch {
      return normalizeForCompare(trimmed)
    }
  }
}

function collectAttachments(context?: ToolContext): TurnAttachment[] {
  const sources = [context?.attachments, context?.momai?.attachments]
  const seen = new Set<string>()
  const collected: TurnAttachment[] = []
  for (const source of sources) {
    if (!Array.isArray(source)) continue
    for (const item of source) {
      if (!item || typeof item !== 'object') continue
      const rawPath = typeof (item as any).path === 'string' ? (item as any).path.trim() : ''
      if (!rawPath) continue
      const key = canonicalAttachmentKey(rawPath)
      if (!key || seen.has(key)) continue
      seen.add(key)
      const rawName =
        typeof (item as any).name === 'string' && (item as any).name.trim().length > 0
          ? (item as any).name.trim()
          : path.basename(rawPath)
      collected.push({
        ...(item as any),
        path: rawPath,
        name: rawName
      })
    }
  }
  return collected
}

/** Read-only roots granted by the current message's attachments (deduplicated). */
function attachmentReadRoots(context?: ToolContext): string[] {
  return collectAttachments(context)
    .map((attachment) => (typeof attachment?.path === 'string' ? attachment.path.trim() : ''))
    .filter((candidate) => candidate.length > 0)
}

/**
 * Resolves the "attachment" argument of `code_attach` against the current
 * message's staged files: an absolute path must match one of the granted
 * copies, and a plain name must match exactly one of them. Anything else is
 * refused — the argument can never point outside the granted list.
 */
function resolveTurnAttachment(
  input: string,
  context?: ToolContext
): { attachment?: TurnAttachment; error?: string } {
  const requested = String(input ?? '').trim()
  if (!requested) return { error: 'Parâmetro obrigatório ausente: attachment.' }

  const available = collectAttachments(context)
  if (available.length === 0) {
    return {
      error:
        'Nenhum anexo disponível nesta mensagem. Peça ao usuário para anexar o arquivo e reenviar.'
    }
  }

  const requestedKey = canonicalAttachmentKey(requested)
  const byPath = available.find(
    (attachment) =>
      canonicalAttachmentKey(String(attachment.path)) === requestedKey ||
      normalizeForCompare(String(attachment.path)) === normalizeForCompare(requested)
  )
  if (byPath) return { attachment: byPath }

  const lowered = requested.toLowerCase()
  const byName = available.filter(
    (attachment) => String(attachment.name || '').toLowerCase() === lowered
  )
  if (byName.length === 1) return { attachment: byName[0] }
  if (byName.length > 1) {
    return {
      error:
        `Há ${byName.length} anexos com o nome '${requested}'. Informe o caminho da cópia de trabalho de um deles.\n` +
        byName.map((attachment) => `- ${attachment.path}`).join('\n')
    }
  }

  return {
    error:
      `Anexo '${requested}' não encontrado entre os anexos desta mensagem. Disponíveis:\n` +
      available
        .map((attachment) => `- ${String(attachment.name || 'arquivo')} (${attachment.path})`)
        .join('\n')
  }
}

module.exports = {
  collectAttachments,
  attachmentReadRoots,
  resolveTurnAttachment
}
