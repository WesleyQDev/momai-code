const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
import type { ToolContext, CodeStateManager } from '../core/types.ts'
const { validatePerimeter, isInsideOrEqual, resolveCanonicalPath } = require('../core/perimeter.ts')
const { attachmentReadRoots } = require('../core/attachments.ts')
const {
  isSensitiveFileName,
  decodeUtf8Strict,
  encodeUtf8,
  hasLoneSurrogate,
  walkProject
} = require('../core/ignore.ts')
const { projectInstructionsField } = require('../core/project-instructions.ts')
const { recordCheckpoint } = require('../core/checkpoints.ts')
const { countChangedLines } = require('../core/diff.ts')

/** Reads return up to this many lines per call, sized so one call covers most files. */
const DEFAULT_READ_LINES = 800
const MAX_READ_LINES = 2000
/**
 * Smaller requested windows are widened to this size: every extra slice costs a
 * full model round trip, while a few hundred more lines cost almost nothing.
 */
const MIN_READ_LINES = 300
/** Huge files are refused up front so a tool call cannot freeze the worker. */
const MAX_READABLE_FILE_BYTES = 20 * 1024 * 1024
const MAX_EDITABLE_FILE_BYTES = 20 * 1024 * 1024
const MAX_CHECKPOINT_CONTENT_BYTES = 20 * 1024 * 1024
const MAX_LIST_SCANNED_ENTRIES = 20000
const MAX_LIST_DURATION_MS = 4000

function formatMegabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`
}

function toPositiveNumber(value: any, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return fallback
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

function requirePathArg(args: Record<string, any>): { filePath?: string; error?: string } {
  const raw = args?.path
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { error: 'Parâmetro obrigatório ausente: path.' }
  }
  if (typeof raw !== 'string') {
    return { error: 'Parâmetro path inválido: deve ser texto.' }
  }
  return { filePath: raw.trim() }
}

function optionalPathArg(args: Record<string, any>, fallback: string): { filePath?: string; error?: string } {
  const raw = args?.path
  if (raw === undefined || raw === null) return { filePath: fallback }
  if (typeof raw !== 'string') {
    return { error: 'Parâmetro path inválido: deve ser texto.' }
  }
  return { filePath: raw.trim() || fallback }
}

function splitTextLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function isInsideAttachmentRoots(
  canonicalPath: string,
  context?: ToolContext
): boolean {
  const roots = attachmentReadRoots(context)
  if (roots.length === 0) return false
  return roots.some((root) => {
    try {
      return isInsideOrEqual(canonicalPath, resolveCanonicalPath(root))
    } catch {
      return false
    }
  })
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
      warning: `Checkpoint não registrado: conteúdo anterior excede ${formatMegabytes(MAX_CHECKPOINT_CONTENT_BYTES)}; a alteração não poderá ser revertida pelo chat.`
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

function writeFileAtomic(targetPath: string, data: Buffer): void {
  const parentDir = path.dirname(targetPath)
  fs.mkdirSync(parentDir, { recursive: true })
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  )
  try {
    fs.writeFileSync(tmpPath, data)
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

async function executeCodeRead(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const pathArg = requirePathArg(args)
  if (pathArg.error) return { ok: false, error: pathArg.error }
  const filePath = pathArg.filePath || ''

  const offset = Math.max(1, Math.floor(toPositiveNumber(args.offset, 1)))
  const requestedLimit = toPositiveNumber(args.limit, DEFAULT_READ_LINES)
  const limit = Math.min(Math.max(requestedLimit, MIN_READ_LINES), MAX_READ_LINES)
  const limitWidened = limit > requestedLimit

  const state = await stateManager.load()
  const perimeter = validatePerimeter(filePath, state, args.project, context?.threadId, {
    extraReadRoots: attachmentReadRoots(context)
  })

  if (isSensitiveFileName(path.basename(perimeter.canonicalPath)) && !isInsideAttachmentRoots(perimeter.canonicalPath, context)) {
    return {
      ok: false,
      error: `Acesso negado: '${path.basename(perimeter.canonicalPath)}' é um arquivo sensível (credenciais/segredos) e não pode ser lido por code_read.`
    }
  }

  if (!fs.existsSync(perimeter.canonicalPath)) {
    return {
      ok: false,
      error: `Arquivo não encontrado: '${filePath}' (resolvido como '${perimeter.canonicalPath}').`
    }
  }

  const stat = fs.statSync(perimeter.canonicalPath)
  if (stat.isDirectory()) {
    return {
      ok: false,
      error: `O caminho '${filePath}' é um diretório, não um arquivo. Use code_list para listar seu conteúdo.`
    }
  }

  if (stat.size > MAX_READABLE_FILE_BYTES) {
    return {
      ok: false,
      error: `Arquivo muito grande para leitura paginada (${formatMegabytes(stat.size)}; limite ${formatMegabytes(MAX_READABLE_FILE_BYTES)}). Use code_grep com 'include' e 'context' para localizar o trecho desejado.`
    }
  }

  let decoded: any
  try {
    decoded = decodeUtf8Strict(fs.readFileSync(perimeter.canonicalPath))
  } catch (err: any) {
    return { ok: false, error: `Não foi possível ler '${filePath}': ${err?.message || String(err)}` }
  }
  if (!decoded.ok) {
    return {
      ok: false,
      error:
        decoded.reason === 'binary'
          ? `O arquivo '${filePath}' parece ser binário (contém bytes NUL) e não pode ser lido por code_read.`
          : `O arquivo '${filePath}' não está em UTF-8 válido e não pode ser lido por code_read sem corromper o conteúdo.`
    }
  }

  const allLines = splitTextLines(decoded.text as string)
  const startIndex = Math.max(0, offset - 1)
  const selectedLines = allLines.slice(startIndex, startIndex + limit)
  const slicedLines = selectedLines.map((line, index) => `${startIndex + index + 1} | ${line}`)
  const totalLines = allLines.length
  const hasMore = startIndex + selectedLines.length < totalLines

  const formattedLines = slicedLines.join('\n')

  const projectFields = await projectInstructionsField(
    stateManager,
    state,
    perimeter.canonicalPath,
    context?.threadId
  )

  return {
    ok: true,
    instruction: JSON.stringify({
      ok: true,
      base: perimeter.baseRoot.name,
      path: perimeter.canonicalPath,
      offset,
      limit,
      totalLines,
      returnedLines: slicedLines.length,
      hasMore,
      ...(hasMore ? { nextOffset: startIndex + slicedLines.length + 1 } : {}),
      ...(limitWidened && slicedLines.length > requestedLimit
        ? {
            hint: `Leitura ampliada de ${requestedLimit} para ${limit} linhas (mínimo ${MIN_READ_LINES}) para evitar rodadas extras; o contexto ao redor já está incluído.`
          }
        : {}),
      ...projectFields,
      content: formattedLines
    })
  }
}

async function executeCodeWrite(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const pathArg = requirePathArg(args)
  if (pathArg.error) return { ok: false, error: pathArg.error }
  const filePath = pathArg.filePath || ''
  if (args.content === undefined || args.content === null) {
    return { ok: false, error: 'Parâmetro obrigatório ausente: content.' }
  }
  if (typeof args.content !== 'string') {
    return { ok: false, error: 'Parâmetro content inválido: deve ser texto.' }
  }

  const content = args.content
  if (hasLoneSurrogate(content)) {
    return {
      ok: false,
      error: 'Conteúdo inválido: o texto contém caracteres Unicode isolados (surrogates) que seriam corrompidos ao gravar em UTF-8.'
    }
  }
  if (content.includes('\u0000')) {
    return {
      ok: false,
      error: 'Conteúdo inválido: code_write só grava texto (o conteúdo contém byte NUL).'
    }
  }
  const bytesWritten = Buffer.byteLength(content, 'utf-8')
  if (bytesWritten > MAX_EDITABLE_FILE_BYTES) {
    return {
      ok: false,
      error: `Conteúdo muito grande para code_write (${formatMegabytes(bytesWritten)}; limite ${formatMegabytes(MAX_EDITABLE_FILE_BYTES)}).`
    }
  }

  const state = await stateManager.load()
  const perimeter = validatePerimeter(filePath, state, args.project, context?.threadId)

  let previousContent: string | null = null
  let existed = false
  if (fs.existsSync(perimeter.canonicalPath)) {
    const stat = fs.statSync(perimeter.canonicalPath)
    if (stat.isDirectory()) {
      return {
        ok: false,
        error: `O caminho '${filePath}' é um diretório, não um arquivo. Informe o caminho de um arquivo.`
      }
    }
    if (stat.size > MAX_EDITABLE_FILE_BYTES) {
      return {
        ok: false,
        error: `Arquivo existente muito grande para sobrescrita (${formatMegabytes(stat.size)}; limite ${formatMegabytes(MAX_EDITABLE_FILE_BYTES)}).`
      }
    }
    existed = true
    const previous = decodeUtf8Strict(fs.readFileSync(perimeter.canonicalPath))
    if (!previous.ok) {
      return {
        ok: false,
        error:
          previous.reason === 'binary'
            ? `O arquivo existente '${filePath}' é binário e não pode ser sobrescrito por code_write.`
            : `O arquivo existente '${filePath}' não está em UTF-8 válido e não pode ser sobrescrito por code_write sem corromper o conteúdo.`
      }
    }
    previousContent = `${previous.hasBom ? '\uFEFF' : ''}${previous.text}`
    void existed
  }

  try {
    writeFileAtomic(perimeter.canonicalPath, Buffer.from(content, 'utf-8'))
  } catch (err: any) {
    return { ok: false, error: `Não foi possível gravar '${filePath}': ${err?.message || String(err)}` }
  }

  const checkpoint = recordCheckpointSafe(
    context?.threadId || 'default',
    perimeter.canonicalPath,
    previousContent,
    context?.args?.messageId
  )

  const projectFields = await projectInstructionsField(
    stateManager,
    state,
    perimeter.canonicalPath,
    context?.threadId
  )

  return {
    ok: true,
    instruction: JSON.stringify({
      ok: true,
      base: perimeter.baseRoot.name,
      path: perimeter.canonicalPath,
      bytesWritten,
      ...(checkpoint.warning ? { warning: checkpoint.warning } : {}),
      ...projectFields,
      message: `Arquivo gravado com sucesso (${bytesWritten} bytes).`
    })
  }
}

async function executeCodeEdit(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const pathArg = requirePathArg(args)
  if (pathArg.error) return { ok: false, error: pathArg.error }
  const filePath = pathArg.filePath || ''

  type ChunkItem = { target: string; replacement: string; replaceAll?: boolean }
  const chunks: ChunkItem[] = []
  let isMultiChunk = false

  if (args.chunks !== undefined && args.chunks !== null) {
    if (!Array.isArray(args.chunks)) {
      return { ok: false, error: 'Parâmetro chunks inválido: deve ser uma lista de blocos.' }
    }
    if (args.chunks.length === 0) {
      return { ok: false, error: 'Parâmetro chunks não pode ser vazio.' }
    }
    isMultiChunk = true
    for (let i = 0; i < args.chunks.length; i++) {
      const rawChunk = args.chunks[i]
      if (!rawChunk || typeof rawChunk !== 'object' || Array.isArray(rawChunk)) {
        return {
          ok: false,
          error: `Bloco ${i + 1} inválido: esperado um objeto com 'target' e 'replacement'.`
        }
      }
      if (rawChunk.target === undefined || rawChunk.target === null) {
        return {
          ok: false,
          error: `Parâmetro obrigatório ausente no bloco ${i + 1}: target.`
        }
      }
      if (typeof rawChunk.target !== 'string') {
        return {
          ok: false,
          error: `Parâmetro target inválido no bloco ${i + 1}: deve ser texto.`
        }
      }
      if (rawChunk.target.length === 0) {
        return {
          ok: false,
          error: `Trecho alvo vazio no bloco ${i + 1} ('target' obrigatório).`
        }
      }
      if (rawChunk.replacement === undefined || rawChunk.replacement === null) {
        return {
          ok: false,
          error: `Parâmetro obrigatório ausente no bloco ${i + 1}: replacement.`
        }
      }
      if (typeof rawChunk.replacement !== 'string') {
        return {
          ok: false,
          error: `Parâmetro replacement inválido no bloco ${i + 1}: deve ser texto.`
        }
      }
      chunks.push({
        target: rawChunk.target,
        replacement: rawChunk.replacement,
        replaceAll: toBooleanArg(rawChunk.replaceAll, false)
      })
    }
  } else {
    if (args.target === undefined || args.target === null || args.target === '') {
      return { ok: false, error: 'Parâmetro obrigatório ausente: target.' }
    }
    if (typeof args.target !== 'string') {
      return { ok: false, error: 'Parâmetro target inválido: deve ser texto.' }
    }
    if (args.replacement === undefined || args.replacement === null) {
      return { ok: false, error: 'Parâmetro obrigatório ausente: replacement.' }
    }
    if (typeof args.replacement !== 'string') {
      return { ok: false, error: 'Parâmetro replacement inválido: deve ser texto.' }
    }
    chunks.push({
      target: args.target,
      replacement: args.replacement,
      replaceAll: toBooleanArg(args.replaceAll, false)
    })
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    if (hasLoneSurrogate(chunk.target) || hasLoneSurrogate(chunk.replacement)) {
      return {
        ok: false,
        error: isMultiChunk
          ? `Bloco ${i + 1}: texto contém caracteres Unicode isolados (surrogates) inválidos.`
          : 'Texto contém caracteres Unicode isolados (surrogates) inválidos.'
      }
    }
    if (chunk.replacement.includes('\u0000')) {
      return {
        ok: false,
        error: isMultiChunk
          ? `Bloco ${i + 1}: replacement contém byte NUL; code_edit só grava texto.`
          : 'replacement contém byte NUL; code_edit só grava texto.'
      }
    }
  }

  const state = await stateManager.load()
  const perimeter = validatePerimeter(filePath, state, args.project, context?.threadId)

  if (!fs.existsSync(perimeter.canonicalPath)) {
    return {
      ok: false,
      error: `Arquivo não encontrado para edição: '${filePath}'.`
    }
  }
  const fileStat = fs.statSync(perimeter.canonicalPath)
  if (fileStat.isDirectory()) {
    return {
      ok: false,
      error: `O caminho '${filePath}' é um diretório, não um arquivo. Informe o caminho de um arquivo para editar.`
    }
  }
  if (fileStat.size > MAX_EDITABLE_FILE_BYTES) {
    return {
      ok: false,
      error: `Arquivo muito grande para edição (${formatMegabytes(fileStat.size)}; limite ${formatMegabytes(MAX_EDITABLE_FILE_BYTES)}).`
    }
  }

  const decoded = decodeUtf8Strict(fs.readFileSync(perimeter.canonicalPath))
  if (!decoded.ok) {
    return {
      ok: false,
      error:
        decoded.reason === 'binary'
          ? `O arquivo '${filePath}' é binário e não pode ser editado por code_edit.`
          : `O arquivo '${filePath}' não está em UTF-8 válido e não pode ser editado por code_edit sem corromper o conteúdo.`
    }
  }
  const originalText = decoded.text as string
  const originalContent = `${decoded.hasBom ? '\uFEFF' : ''}${originalText}`
  const crlfCount = (originalText.match(/\r\n/g) || []).length
  const lfOnlyCount = (originalText.match(/(?<!\r)\n/g) || []).length
  const useCrlf = crlfCount > lfOnlyCount
  const normalizedContent = originalText.replace(/\r\n/g, '\n')

  // Atomic validation: verify that every chunk exists and satisfies uniqueness
  let testContent = normalizedContent
  const counts: number[] = []
  let totalAdded = 0
  let totalRemoved = 0

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    const normTarget = chunk.target.replace(/\r\n/g, '\n')
    const count = testContent.split(normTarget).length - 1

    if (count === 0) {
      const targetLabel = isMultiChunk ? ` ('target') do bloco ${i + 1}` : " ('target')"
      return {
        ok: false,
        error: `O texto alvo${targetLabel} não foi encontrado no arquivo '${perimeter.canonicalPath}'. Verifique se o conteúdo exato e os espaços coincidem.`
      }
    }

    if (count > 1 && !chunk.replaceAll) {
      const targetLabel = isMultiChunk ? ` ('target') do bloco ${i + 1}` : " ('target')"
      return {
        ok: false,
        error: `O texto alvo${targetLabel} foi encontrado ${count} vezes no arquivo '${perimeter.canonicalPath}'. Forneça mais contexto de linhas ao redor para torná-lo único, ou use replaceAll: true se a intenção for substituir todas as ocorrências.`
      }
    }

    counts.push(count)
    const normReplacement = chunk.replacement.replace(/\r\n/g, '\n')
    const occurrences = chunk.replaceAll ? count : 1
    const changed = countChangedLines(normTarget, normReplacement)
    totalAdded += changed.added * occurrences
    totalRemoved += changed.removed * occurrences
    testContent = chunk.replaceAll
      ? testContent.split(normTarget).join(normReplacement)
      : testContent.replace(normTarget, normReplacement)
  }

  // All chunks passed validation! Write atomically.
  let updatedContent = testContent
  if (useCrlf) {
    updatedContent = updatedContent.replace(/\n/g, '\r\n')
  }
  const updatedBytes = encodeUtf8(updatedContent, Boolean(decoded.hasBom))
  if (updatedBytes.length > MAX_EDITABLE_FILE_BYTES) {
    return {
      ok: false,
      error: `Resultado da edição muito grande (${formatMegabytes(updatedBytes.length)}; limite ${formatMegabytes(MAX_EDITABLE_FILE_BYTES)}).`
    }
  }

  try {
    writeFileAtomic(perimeter.canonicalPath, updatedBytes)
  } catch (err: any) {
    return { ok: false, error: `Não foi possível gravar '${filePath}': ${err?.message || String(err)}` }
  }

  const checkpoint = recordCheckpointSafe(
    context?.threadId || 'default',
    perimeter.canonicalPath,
    originalContent,
    context?.args?.messageId
  )

  const totalReplacements = counts.reduce((acc, c) => acc + c, 0)
  const projectFields = await projectInstructionsField(
    stateManager,
    state,
    perimeter.canonicalPath,
    context?.threadId
  )

  const summaryMsg = isMultiChunk
    ? `Arquivo editado com sucesso (${totalReplacements} substituição(ões) em ${chunks.length} blocos).`
    : `Arquivo editado com sucesso (${totalReplacements} substituição(ões)).`

  // Row presentation for the chat execution list: green/red changed-line
  // counts. Public contract: ToolResult.step (momai-sdk).
  const step =
    totalAdded + totalRemoved > 0
      ? {
          badges: [
            { text: `+${totalAdded}`, tone: 'success' },
            { text: `-${totalRemoved}`, tone: 'danger' }
          ]
        }
      : undefined

  return {
    ok: true,
    instruction: JSON.stringify({
      ok: true,
      base: perimeter.baseRoot.name,
      path: perimeter.canonicalPath,
      chunksApplied: chunks.length,
      replacementsCount: totalReplacements,
      ...(checkpoint.warning ? { warning: checkpoint.warning } : {}),
      ...projectFields,
      message: summaryMsg
    }),
    ...(step ? { step } : {})
  }
}

export interface DirEntryInfo {
  name: string
  type: 'file' | 'directory' | 'symlink' | 'other'
  size?: number
}

async function executeCodeList(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const pathArg = optionalPathArg(args, '.')
  if (pathArg.error) return { ok: false, error: pathArg.error }
  const dirPath = pathArg.filePath || '.'
  const maxDepth = Math.min(
    Math.floor(toPositiveNumber(args.depth, 1)),
    3
  )
  const limit = Math.min(
    Math.floor(toPositiveNumber(args.limit, 150)),
    500
  )

  const state = await stateManager.load()
  const perimeter = validatePerimeter(dirPath, state, args.project, context?.threadId)

  if (!fs.existsSync(perimeter.canonicalPath)) {
    return {
      ok: false,
      error: `Diretório não encontrado: '${dirPath}'.`
    }
  }

  const stat = fs.statSync(perimeter.canonicalPath)
  if (!stat.isDirectory()) {
    return {
      ok: false,
      error: `O caminho '${dirPath}' não é um diretório.`
    }
  }

  const collected: DirEntryInfo[] = []
  const errors: string[] = []
  const recordError = (error: unknown, fullPath: string) => {
    if (errors.length >= 20) return
    const relative = path.relative(perimeter.canonicalPath, fullPath).split(path.sep).join('/')
    errors.push(`${relative || '.'}: ${(error as any)?.message || String(error)}`)
  }

  const walkResult = walkProject({
    root: perimeter.canonicalPath,
    maxDepth,
    maxScanned: MAX_LIST_SCANNED_ENTRIES,
    deadline: Date.now() + MAX_LIST_DURATION_MS,
    includeDirectories: true,
    includeSymlinks: true,
    followSymlinks: false,
    skipSensitive: false,
    respectGitignore: false,
    onEntry: (entry: any) => {
      if (collected.length >= limit + 1) return false
      const type: DirEntryInfo['type'] = entry.isDirectory
        ? 'directory'
        : entry.isFile
          ? 'file'
          : entry.isSymlink
            ? 'symlink'
            : 'other'
      let size: number | undefined
      if (type === 'file') {
        try {
          size = fs.statSync(entry.fullPath).size
        } catch (err) {
          recordError(err, entry.fullPath)
        }
      }
      collected.push({
        name: entry.relativePath,
        type,
        ...(size !== undefined ? { size } : {})
      })
      if (collected.length >= limit + 1) return false
      return true
    },
    onError: (error: unknown, fullPath: string) => recordError(error, fullPath)
  })

  const entries = collected.slice(0, limit)
  const hasMore = collected.length > limit || walkResult.truncated
  const projectFields = await projectInstructionsField(
    stateManager,
    state,
    perimeter.canonicalPath,
    context?.threadId
  )

  return {
    ok: true,
    instruction: JSON.stringify({
      ok: true,
      base: perimeter.baseRoot.name,
      path: perimeter.canonicalPath,
      entriesCount: entries.length,
      hasMore,
      ...(walkResult.truncated ? { truncated: true } : {}),
      ...(errors.length > 0 ? { errors: errors.slice(0, 10), errorCount: errors.length } : {}),
      ...projectFields,
      entries
    })
  }
}

module.exports = {
  executeCodeRead,
  executeCodeWrite,
  executeCodeEdit,
  executeCodeList,
  MAX_READABLE_FILE_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  MAX_CHECKPOINT_CONTENT_BYTES
}
