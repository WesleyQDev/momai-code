const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
import type { ToolContext, CodeStateManager } from '../core/types.ts'
const { validatePerimeter, isInsideOrEqual, resolveCanonicalPath } = require('../core/perimeter.ts')
const { resolveTurnAttachment, collectAttachments } = require('../core/attachments.ts')
const { recordCheckpoint } = require('../core/checkpoints.ts')
const { decodeUtf8Strict } = require('../core/ignore.ts')

/**
 * Copies an attachment staged by the host into the active project.
 *
 * The source is restricted to the working copies granted for the current
 * message (`context.attachments`); the destination is validated by the regular
 * project perimeter, so the tool can read an attachment anywhere but can only
 * write inside the conversation's authorized scope.
 */

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
const MAX_CHECKPOINT_CONTENT_BYTES = 20 * 1024 * 1024
const MAX_FILE_NAME_LENGTH = 120
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const KNOWN_EXTENSIONLESS_FILES = new Set([
  'license',
  'licence',
  'makefile',
  'gnumakefile',
  'dockerfile',
  'containerfile',
  'readme',
  'changelog',
  'authors',
  'copying',
  'notice',
  'procfile',
  'gemfile',
  'rakefile',
  'vagrantfile',
  'jenkinsfile'
])

function sanitizeFileName(value: string, fallback: string): string {
  const raw = String(value ?? '').trim()
  const base = raw.split(/[\\/]/).pop() || ''
  let cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
  if (!cleaned) return fallback

  if (cleaned.length > MAX_FILE_NAME_LENGTH) {
    const ext = path.extname(cleaned)
    const safeExt = ext && ext.length <= 30 ? ext : ''
    const stem = safeExt ? cleaned.slice(0, cleaned.length - safeExt.length) : cleaned
    const maxStem = Math.max(1, MAX_FILE_NAME_LENGTH - safeExt.length)
    cleaned = `${stem.slice(0, maxStem)}${safeExt}`
  }
  if (WINDOWS_RESERVED_NAME.test(cleaned)) {
    const ext = path.extname(cleaned)
    const stem = ext ? cleaned.slice(0, cleaned.length - ext.length) : cleaned
    const prefixedStem = `_${stem}`
    const maxStem = Math.max(1, MAX_FILE_NAME_LENGTH - ext.length)
    cleaned = `${prefixedStem.slice(0, maxStem)}${ext}`
  }
  cleaned = cleaned.replace(/[.\s]+$/, '')
  return cleaned || fallback
}

function looksLikeFileDestination(targetPath: string): boolean {
  const base = path.basename(targetPath)
  if (!base) return false
  if (path.extname(base) !== '' || base.startsWith('.')) return true
  return KNOWN_EXTENSIONLESS_FILES.has(base.toLowerCase())
}

function toBooleanArg(value: any, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true') return true
    if (normalized === 'false') return false
  }
  return fallback
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`
}

function recordCheckpointSafe(
  threadId: string,
  filePath: string,
  previousContent: string | null,
  messageId?: string
): { recorded: boolean; warning?: string } {
  if (
    typeof previousContent === 'string' &&
    Buffer.byteLength(previousContent, 'utf-8') > MAX_CHECKPOINT_CONTENT_BYTES
  ) {
    return {
      recorded: false,
      warning: `Checkpoint não registrado: conteúdo anterior excede ${formatBytes(MAX_CHECKPOINT_CONTENT_BYTES)}; a alteração não poderá ser revertida pelo chat.`
    }
  }
  try {
    recordCheckpoint(threadId || 'default', filePath, previousContent, messageId)
    return { recorded: true }
  } catch (err: any) {
    return {
      recorded: false,
      warning: `Falha ao registrar checkpoint em '${filePath}': ${err?.message || String(err)}`
    }
  }
}

function writeCopyAtomic(sourcePath: string, targetPath: string): void {
  const parentDir = path.dirname(targetPath)
  fs.mkdirSync(parentDir, { recursive: true })
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  )
  try {
    fs.copyFileSync(sourcePath, tmpPath)
    fs.renameSync(tmpPath, targetPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* best-effort cleanup */
    }
    throw err
  }
}

async function executeCodeAttach(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  if (args.attachment !== undefined && args.attachment !== null && typeof args.attachment !== 'string') {
    return { ok: false, error: 'Parâmetro attachment inválido: deve ser texto.' }
  }
  const resolved = resolveTurnAttachment(String(args.attachment ?? ''), context)
  if (!resolved.attachment) {
    return { ok: false, error: resolved.error }
  }
  const source = resolved.attachment
  const sourcePath = String(source.path)

  let sourceStat: any
  try {
    sourceStat = fs.statSync(sourcePath)
  } catch {
    sourceStat = null
  }
  if (!sourceStat || !sourceStat.isFile()) {
    return {
      ok: false,
      error:
        `A cópia de trabalho do anexo '${source.name || sourcePath}' não está mais disponível ` +
        `(${sourcePath}). Peça ao usuário para reenviar o anexo nesta conversa.`
    }
  }
  if (sourceStat.size > MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      error: `Anexo muito grande para copiar (${formatBytes(sourceStat.size)}; limite ${formatBytes(MAX_ATTACHMENT_BYTES)}).`
    }
  }

  if (args.destination !== undefined && args.destination !== null && typeof args.destination !== 'string') {
    return { ok: false, error: 'Parâmetro destination inválido: deve ser texto.' }
  }
  if (args.fileName !== undefined && args.fileName !== null && typeof args.fileName !== 'string') {
    return { ok: false, error: 'Parâmetro fileName inválido: deve ser texto.' }
  }

  const state = await stateManager.load()
  const destinationInput = typeof args.destination === 'string' ? args.destination.trim() : ''
  let perimeter
  try {
    perimeter = validatePerimeter(destinationInput || '.', state, args.project, context?.threadId)
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) }
  }
  // Without an explicit destination, defaulting to the Home root would drop
  // the file loose in the user's home folder; require a project or a path.
  if (!destinationInput && !args.project && perimeter.baseRoot.isHome) {
    return {
      ok: false,
      error:
        'Nenhum projeto ativo na conversa. Ative um projeto com code_project_use e repita, ' +
        "ou informe explicitamente um 'destination' (ex: \"Downloads/imagens\")."
    }
  }

  const requestedName =
    typeof args.fileName === 'string' && args.fileName.trim()
      ? args.fileName
      : String(source.name || '')
  const fileName = sanitizeFileName(requestedName, 'anexo')

  let targetPath = perimeter.canonicalPath
  const destinationHadTrailingSep = /[\\/]$/.test(
    typeof args.destination === 'string' ? args.destination : ''
  )
  const destinationExists = fs.existsSync(targetPath)
  let destinationIsDir = false
  if (destinationExists) {
    try {
      destinationIsDir = fs.statSync(targetPath).isDirectory()
    } catch {
      destinationIsDir = false
    }
  }
  if (
    destinationIsDir ||
    destinationHadTrailingSep ||
    (!destinationExists && !looksLikeFileDestination(targetPath))
  ) {
    targetPath = path.join(targetPath, fileName)
  }

  // Validate the final path after joining the file name, so a symlink planted
  // at the final destination cannot escape the perimeter on overwrite.
  let finalPerimeter
  try {
    finalPerimeter = validatePerimeter(targetPath, state, args.project, context?.threadId)
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) }
  }
  targetPath = finalPerimeter.canonicalPath

  // Writing into any attachment staging area would corrupt the read-only
  // source; compare both lexical and canonical paths against every staged
  // attachment directory.
  const stagingRoots = new Set<string>()
  for (const attachment of collectAttachments(context)) {
    const attachmentPath = typeof attachment.path === 'string' ? attachment.path.trim() : ''
    if (!attachmentPath) continue
    const dir = path.dirname(attachmentPath)
    stagingRoots.add(path.resolve(dir))
    try {
      stagingRoots.add(resolveCanonicalPath(dir))
    } catch {
      /* best effort */
    }
  }
  const finalLexical = path.resolve(targetPath)
  if (
    Array.from(stagingRoots).some(
      (root) => isInsideOrEqual(finalLexical, root) || isInsideOrEqual(targetPath, root)
    )
  ) {
    return {
      ok: false,
      error: `O destino '${destinationInput}' aponta para a pasta de anexos da conversa. Escolha um destino dentro do projeto.`
    }
  }

  const overwrite = toBooleanArg(args.overwrite, false)
  const targetExistedBefore = fs.existsSync(targetPath)
  if (targetExistedBefore) {
    const targetStat = fs.statSync(targetPath)
    if (targetStat.isDirectory()) {
      return {
        ok: false,
        error: `O destino '${targetPath}' é um diretório. Informe o nome do arquivo.`
      }
    }
    if (!overwrite) {
      return {
        ok: false,
        error:
          `Já existe um arquivo em '${targetPath}'. Use overwrite: true para substituí-lo ` +
          'ou informe outro destino/fileName.'
      }
    }
  }

  let previousContent: string | null | undefined = undefined
  let checkpointWarning = ''
  if (targetExistedBefore) {
    // Text checkpoint mirrors code_write/code_edit so the chat rollback can
    // restore the previous content. Binary or invalid UTF-8 targets are
    // skipped instead of storing a lossy read; the result warns the user.
    try {
      const targetStat = fs.statSync(targetPath)
      if (targetStat.size > MAX_CHECKPOINT_CONTENT_BYTES) {
        checkpointWarning = `O arquivo existente em '${targetPath}' é grande demais para checkpoint; a substituição não poderá ser revertida pelo chat.`
      } else {
        const decoded = decodeUtf8Strict(fs.readFileSync(targetPath))
        if (decoded.ok) {
          previousContent = `${decoded.hasBom ? '\uFEFF' : ''}${decoded.text}`
        } else {
          checkpointWarning =
            decoded.reason === 'binary'
              ? `O arquivo existente em '${targetPath}' é binário; nenhum checkpoint de rollback foi criado para esta substituição.`
              : `O arquivo existente em '${targetPath}' não está em UTF-8 válido; nenhum checkpoint de rollback foi criado para esta substituição.`
        }
      }
    } catch {
      checkpointWarning = `Não foi possível ler o arquivo existente em '${targetPath}' para checkpoint; a substituição não poderá ser revertida pelo chat.`
    }
  }

  try {
    writeCopyAtomic(sourcePath, targetPath)
  } catch (err: any) {
    return {
      ok: false,
      error: `Não foi possível copiar o anexo para '${targetPath}': ${err?.message || String(err)}`
    }
  }

  let bytes = 0
  try {
    bytes = fs.statSync(targetPath).size
  } catch {
    bytes = sourceStat.size
  }

  if (!targetExistedBefore) {
    const checkpoint = recordCheckpointSafe(
      context?.threadId || 'default',
      targetPath,
      null,
      context?.args?.messageId
    )
    if (checkpoint.warning) checkpointWarning = checkpoint.warning
  } else if (previousContent !== undefined) {
    const checkpoint = recordCheckpointSafe(
      context?.threadId || 'default',
      targetPath,
      previousContent,
      context?.args?.messageId
    )
    if (checkpoint.warning) {
      checkpointWarning = checkpointWarning ? `${checkpointWarning} ${checkpoint.warning}` : checkpoint.warning
    }
  }

  return {
    ok: true,
    instruction: JSON.stringify({
      ok: true,
      base: finalPerimeter.baseRoot.name,
      path: targetPath,
      source: sourcePath,
      bytes,
      ...(checkpointWarning ? { warning: checkpointWarning } : {}),
      message: `Anexo '${source.name || fileName}' copiado para '${targetPath}' (${formatBytes(bytes)}).`
    })
  }
}

module.exports = {
  executeCodeAttach,
  sanitizeFileName
}
