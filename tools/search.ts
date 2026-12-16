const fs = require('node:fs')
const path = require('node:path')
const { spawn, execSync } = require('node:child_process')
const { StringDecoder } = require('node:string_decoder')

import type { ToolContext, CodeStateManager } from '../core/types.ts'
const { validatePerimeter, isInsideOrEqual, resolveCanonicalPath } = require('../core/perimeter.ts')
const { attachmentReadRoots } = require('../core/attachments.ts')
const {
  IGNORED_DIRS,
  BINARY_EXTENSIONS,
  isSensitiveFileName,
  decodeUtf8Strict,
  walkProject
} = require('../core/ignore.ts')
const { projectInstructionsField } = require('../core/project-instructions.ts')

const DEFAULT_GLOB_LIMIT = 50
const MAX_GLOB_LIMIT = 200
const DEFAULT_GREP_LIMIT = 30
const MAX_GREP_LIMIT = 100
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024
const MAX_GREP_CONTEXT_LINES = 3
const MAX_GLOB_PATTERN_LENGTH = 512
const MAX_GLOB_ALTERNATIVES = 64
const MAX_GLOB_BRACE_DEPTH = 8
const MAX_GLOB_SCAN_ENTRIES = 20000
const MAX_GLOB_DURATION_MS = 4000
const MAX_GREP_SCANNED_FILES = 1500
const MAX_GREP_SCANNED_ENTRIES = 20000
const MAX_GREP_DURATION_MS = 4000
const MAX_GREP_LINE_LENGTH = 10000
const MAX_RG_STDOUT_BYTES = 8 * 1024 * 1024
const MAX_REGEX_PATTERN_LENGTH = 500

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

function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

/** Expands simple `{a,b}` groups (no nesting) into one pattern per alternative, with hard bounds. */
function expandBraces(pattern: string): string[] {
  const results: string[] = []
  const expand = (current: string, depth: number): void => {
    if (depth > MAX_GLOB_BRACE_DEPTH) {
      throw new Error('Padrão glob muito complexo: grupos de alternância aninhados demais.')
    }
    const start = current.indexOf('{')
    if (start === -1) {
      results.push(current)
      if (results.length > MAX_GLOB_ALTERNATIVES) {
        throw new Error(`Padrão glob muito complexo: limite de ${MAX_GLOB_ALTERNATIVES} alternativas excedido.`)
      }
      return
    }
    const end = current.indexOf('}', start + 1)
    if (end === -1) {
      results.push(current)
      if (results.length > MAX_GLOB_ALTERNATIVES) {
        throw new Error(`Padrão glob muito complexo: limite de ${MAX_GLOB_ALTERNATIVES} alternativas excedido.`)
      }
      return
    }
    const prefix = current.slice(0, start)
    const body = current.slice(start + 1, end)
    const suffix = current.slice(end + 1)
    for (const alternative of body.split(',')) {
      expand(prefix + alternative + suffix, depth + 1)
      if (results.length > MAX_GLOB_ALTERNATIVES) {
        throw new Error(`Padrão glob muito complexo: limite de ${MAX_GLOB_ALTERNATIVES} alternativas excedido.`)
      }
    }
  }
  expand(pattern, 0)
  return results
}

/**
 * Converts one glob alternative to a regex source. `**` crosses directory
 * separators (`**\/` also matches zero directories), `*` and `?` stay inside a
 * single path segment.
 */
function globAlternativeToRegexSource(pattern: string): string {
  let source = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        const followedBySlash = pattern[i + 2] === '/'
        source += followedBySlash ? '(?:[^/]+/)*' : '.*'
        i += followedBySlash ? 2 : 1
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else {
      source += escapeRegexChar(ch)
    }
  }
  return source
}

export interface GlobFilter {
  pattern: string
  /** Patterns containing `/` are matched against the relative path. */
  matchesPath: boolean
  test: (relativePath: string, name: string) => boolean
}

/** Builds a glob matcher: `src/**\/*.ts` matches paths, `*.ts` matches file names. */
function createGlobFilter(rawPattern: string): GlobFilter {
  const pattern = String(rawPattern || '*').trim().replace(/\\/g, '/') || '*'
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
    throw new Error(`Padrão glob muito longo (limite ${MAX_GLOB_PATTERN_LENGTH} caracteres).`)
  }
  const alternatives = expandBraces(pattern).map(globAlternativeToRegexSource)
  const rx = new RegExp(`^(?:${alternatives.join('|')})$`, 'i')
  const matchesPath = pattern.includes('/')
  return {
    pattern,
    matchesPath,
    test: (relativePath: string, name: string) => rx.test(matchesPath ? relativePath : name)
  }
}

function isInsideAttachmentRoots(canonicalPath: string, context?: ToolContext): boolean {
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

async function executeCodeGlob(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  if (args.pattern === undefined || args.pattern === null) {
    return { ok: false, error: 'Parâmetro obrigatório ausente: pattern.' }
  }
  if (typeof args.pattern !== 'string') {
    return { ok: false, error: 'Parâmetro pattern inválido: deve ser texto.' }
  }
  const pattern = args.pattern.trim()
  if (!pattern) {
    return { ok: false, error: 'Parâmetro obrigatório ausente: pattern.' }
  }
  if (args.path !== undefined && args.path !== null && typeof args.path !== 'string') {
    return { ok: false, error: 'Parâmetro path inválido: deve ser texto.' }
  }
  const searchPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
  const limit = Math.min(
    Math.floor(toPositiveNumber(args.limit, DEFAULT_GLOB_LIMIT)),
    MAX_GLOB_LIMIT
  )

  let matcher: GlobFilter
  try {
    matcher = createGlobFilter(pattern)
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) }
  }

  const state = await stateManager.load()
  const perimeter = validatePerimeter(searchPath, state, args.project, context?.threadId)

  if (!fs.existsSync(perimeter.canonicalPath)) {
    return { ok: false, error: `Diretório não encontrado: '${searchPath}'.` }
  }

  const rootStat = fs.statSync(perimeter.canonicalPath)
  if (rootStat.isFile() && isSensitiveFileName(path.basename(perimeter.canonicalPath))) {
    return {
      ok: false,
      error: `Acesso negado: '${path.basename(perimeter.canonicalPath)}' é um arquivo sensível (credenciais/segredos).`
    }
  }

  const matches: string[] = []
  const errors: string[] = []
  let scanTruncated = false
  let matchedMoreThanLimit = false
  const recordError = (error: unknown, fullPath: string) => {
    if (errors.length >= 20) return
    const relative = path.relative(perimeter.canonicalPath, fullPath).split(path.sep).join('/')
    errors.push(`${relative || '.'}: ${(error as any)?.message || String(error)}`)
  }

  if (rootStat.isDirectory()) {
    walkProject({
      root: perimeter.canonicalPath,
      maxScanned: MAX_GLOB_SCAN_ENTRIES,
      deadline: Date.now() + MAX_GLOB_DURATION_MS,
      includeDirectories: false,
      followSymlinks: true,
      allowedRoots: [perimeter.canonicalPath],
      skipSensitive: true,
      respectGitignore: false,
      onEntry: (entry: any) => {
        if (!entry.isFile) return true
        if (matcher.test(entry.relativePath, entry.name)) {
          matches.push(entry.relativePath)
          if (matches.length >= limit + 1) {
            matchedMoreThanLimit = true
            return false
          }
        }
        return true
      },
      onError: (error: unknown, fullPath: string) => recordError(error, fullPath),
      onTruncated: () => {
        scanTruncated = true
      }
    })
  } else if (rootStat.isFile()) {
    const name = path.basename(perimeter.canonicalPath)
    if (matcher.test(name, name)) matches.push(name)
  }

  const shown = matches.slice(0, limit)
  const hasMore = matchedMoreThanLimit || matches.length > limit || scanTruncated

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
      pattern,
      matchesCount: shown.length,
      hasMore,
      ...(scanTruncated ? { truncated: true } : {}),
      ...(errors.length > 0 ? { errors: errors.slice(0, 10), errorCount: errors.length } : {}),
      ...projectFields,
      matches: shown
    })
  }
}

interface GrepMatch {
  file: string
  line: number
  content: string
  before?: string[]
  after?: string[]
}

let cachedRipgrepPath: string | null | undefined = undefined

function resolveRipgrepPath(): string | null {
  if (cachedRipgrepPath !== undefined) return cachedRipgrepPath
  try {
    const test = execSync('where.exe rg.exe', {
      stdio: 'pipe',
      encoding: 'utf-8',
      windowsHide: true
    })
    if (test && test.trim()) {
      cachedRipgrepPath = test.split(/\r?\n/)[0].trim()
      return cachedRipgrepPath
    }
  } catch {
    /* ripgrep is optional; the JS fallback takes over */
  }
  cachedRipgrepPath = null
  return null
}

function resetRipgrepCache(): void {
  cachedRipgrepPath = undefined
}

function setRipgrepPathForTests(value: string | null | undefined): void {
  cachedRipgrepPath = value
}

/** Rejects regular expressions with nested quantifiers that can backtrack catastrophically. */
function hasNestedQuantifierRisk(source: string): boolean {
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [
    { hasQuantifier: false, hasAlternation: false }
  ]
  let escaped = false
  let inClass = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (escaped) {
      // Backreferences can also drive super-linear backtracking; let them
      // through only when short and simple, reject obvious ones alongside risk.
      if (ch >= '1' && ch <= '9') return true
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '[') {
      inClass = true
      continue
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      continue
    }
    if (ch === ')') {
      const group = stack.pop() || { hasQuantifier: false, hasAlternation: false }
      const next = source[i + 1]
      if (
        (group.hasQuantifier || group.hasAlternation) &&
        next &&
        '*+?{'.includes(next)
      ) {
        return true
      }
      const parent = stack[stack.length - 1]
      if (parent) {
        if (group.hasQuantifier) parent.hasQuantifier = true
        if (group.hasAlternation) parent.hasAlternation = true
      }
      continue
    }
    if (ch === '|') {
      const current = stack[stack.length - 1]
      if (current) current.hasAlternation = true
      continue
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      const current = stack[stack.length - 1]
      if (current) current.hasQuantifier = true
      continue
    }
    if (ch === '{' && /^\{\d+(?:,\d*)?\}/.test(source.slice(i))) {
      const current = stack[stack.length - 1]
      if (current) current.hasQuantifier = true
      continue
    }
  }
  return false
}

async function runRipgrepSearch(
  rgPath: string,
  canonicalPath: string,
  query: string,
  options: {
    limit: number
    isRegex: boolean
    caseSensitive: boolean
    include?: string
    contextLines?: number
  }
): Promise<{ ok: boolean; results: GrepMatch[]; searchTruncated?: boolean }> {
  return new Promise((resolve) => {
    let isFile = false
    try {
      isFile = fs.statSync(canonicalPath).isFile()
    } catch {
      resolve({ ok: false, results: [] })
      return
    }

    const cwd = isFile ? path.dirname(canonicalPath) : canonicalPath
    const targetArg = isFile ? path.basename(canonicalPath) : '.'

    const args: string[] = ['--json', '--color=never']
    if (!options.isRegex) args.push('-F')
    if (options.caseSensitive) args.push('-s')
    else args.push('-i')

    if (options.contextLines && options.contextLines > 0) {
      args.push('-C', String(options.contextLines))
    }

    if (options.include) {
      args.push('--glob', options.include)
    }

    for (const ignored of IGNORED_DIRS) {
      args.push('--glob', `!**/${ignored}/**`)
    }
    for (const binExt of BINARY_EXTENSIONS) {
      args.push('--glob', `!*${binExt}`)
    }

    // `--` terminates option parsing so a query or target starting with `-`
    // can never be interpreted as a ripgrep flag (e.g. `--pre`).
    args.push('--', query, targetArg)

    let child: any
    let settled = false
    let timedOut = false
    let capExceeded = false
    let hitLimit = false
    let totalBytes = 0
    let lineBuffer = ''
    const decoder = new StringDecoder('utf8')
    const matches: GrepMatch[] = []
    let currentFile = ''
    const contextBuf: { line: number; text: string }[] = []

    const killChild = (): void => {
      try {
        if (child?.pid) {
          if (process.platform === 'win32') {
            execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true })
          } else {
            try {
              process.kill(-child.pid, 'SIGKILL')
            } catch {
              child.kill('SIGKILL')
            }
          }
        }
      } catch {
        /* process may already be gone */
      }
    }

    const handleLine = (line: string): void => {
      if (!line.trim()) return
      if (matches.length >= options.limit + 1) return
      let parsed: any
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      try {
        if (parsed.type === 'begin') {
          currentFile = String(parsed.data?.path?.text || '')
            .replace(/^\.[/\\]?/, '')
            .replace(/\\/g, '/')
          contextBuf.length = 0
        } else if (parsed.type === 'context') {
          const num = parsed.data?.line_number || 0
          const rawText = typeof parsed.data?.lines?.text === 'string' ? parsed.data.lines.text : ''
          const text = rawText.replace(/\r?\n$/, '').trim()
          contextBuf.push({ line: num, text })
          if (contextBuf.length > 20) contextBuf.shift()

          if (matches.length > 0 && options.contextLines && options.contextLines > 0) {
            const last = matches[matches.length - 1]
            if (last.file === (currentFile || path.basename(canonicalPath)) && num > last.line && num <= last.line + options.contextLines) {
              last.after = last.after || []
              last.after.push(text)
            }
          }
        } else if (parsed.type === 'match') {
          const num = parsed.data?.line_number || 0
          const rawText = typeof parsed.data?.lines?.text === 'string' ? parsed.data.lines.text : ''
          const text = rawText.replace(/\r?\n$/, '').trim()
          const before = (options.contextLines && options.contextLines > 0)
            ? contextBuf.filter((c) => c.line < num && c.line >= num - options.contextLines).map((c) => c.text)
            : undefined

          const entry: GrepMatch = {
            file: currentFile || (isFile ? path.basename(canonicalPath) : ''),
            line: num,
            content: text
          }
          if (before && before.length > 0) entry.before = before
          matches.push(entry)
          if (matches.length >= options.limit + 1) {
            hitLimit = true
            if (!settled) killChild()
            return
          }
        } else if (parsed.type === 'end') {
          if (matches.length > 0 && options.contextLines && options.contextLines > 0) {
            const last = matches[matches.length - 1]
            const matchFile = currentFile || path.basename(canonicalPath)
            if (last.file === matchFile && (!last.after || last.after.length === 0)) {
              try {
                const targetFilePath = isFile ? canonicalPath : path.join(cwd, currentFile)
                const stat = fs.statSync(targetFilePath)
                if (stat.size > 0) {
                  const buf = Buffer.alloc(1)
                  const fd = fs.openSync(targetFilePath, 'r')
                  try {
                    fs.readSync(fd, buf, 0, 1, stat.size - 1)
                  } finally {
                    fs.closeSync(fd)
                  }
                  if (buf[0] === 10) {
                    last.after = ['']
                  }
                }
              } catch {
                /* best effort context marker */
              }
            }
          }
          contextBuf.length = 0
        }
      } catch {
        /* ignore malformed ripgrep line */
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, 4000)

    try {
      child = spawn(rgPath, args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      clearTimeout(timer)
      resolve({ ok: false, results: [] })
      return
    }

    const finish = (result: { ok: boolean; results: GrepMatch[]; searchTruncated?: boolean }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      if (totalBytes + chunk.length > MAX_RG_STDOUT_BYTES) {
        const remaining = MAX_RG_STDOUT_BYTES - totalBytes
        if (remaining > 0) {
          lineBuffer += decoder.write(chunk.subarray(0, remaining))
          totalBytes += remaining
        }
        capExceeded = true
        killChild()
      } else {
        totalBytes += chunk.length
        lineBuffer += decoder.write(chunk)
      }
      let newlineIndex = lineBuffer.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = lineBuffer.slice(0, newlineIndex)
        lineBuffer = lineBuffer.slice(newlineIndex + 1)
        handleLine(line)
        if (hitLimit) break
        newlineIndex = lineBuffer.indexOf('\n')
      }
    })
    child.stderr?.resume()

    child.on('close', (code: number | null) => {
      if (settled) return
      try {
        lineBuffer += decoder.end()
        if (lineBuffer.trim()) handleLine(lineBuffer.trim())
      } catch {
        /* ignore incomplete trailing JSON */
      }
      const searchTruncated = timedOut || capExceeded
      if (timedOut || capExceeded || hitLimit) {
        finish({
          ok: true,
          results: matches,
          searchTruncated
        })
        return
      }
      if (code !== 0 && code !== 1) {
        finish({ ok: false, results: [] })
        return
      }
      finish({ ok: true, results: matches, searchTruncated: false })
    })

    child.on('error', () => {
      finish({ ok: false, results: [] })
    })
  })
}

async function executeCodeGrep(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  if (args.query === undefined || args.query === null) {
    return { ok: false, error: 'Parâmetro obrigatório ausente: query.' }
  }
  if (typeof args.query !== 'string') {
    return { ok: false, error: 'Parâmetro query inválido: deve ser texto.' }
  }
  const query = args.query
  if (!query.trim()) {
    return { ok: false, error: 'Parâmetro obrigatório ausente: query.' }
  }
  if (args.path !== undefined && args.path !== null && typeof args.path !== 'string') {
    return { ok: false, error: 'Parâmetro path inválido: deve ser texto.' }
  }
  const searchPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
  const limit = Math.min(
    Math.floor(toPositiveNumber(args.limit, DEFAULT_GREP_LIMIT)),
    MAX_GREP_LIMIT
  )
  const isRegex = toBooleanArg(args.isRegex, false)
  const caseSensitive = toBooleanArg(args.caseSensitive, false)
  if (args.include !== undefined && args.include !== null && typeof args.include !== 'string') {
    return { ok: false, error: 'Parâmetro include inválido: deve ser texto.' }
  }
  const include = typeof args.include === 'string' ? args.include.trim() : ''
  const contextLines = Math.min(
    Math.floor(toPositiveNumber(args.context, 0)),
    MAX_GREP_CONTEXT_LINES
  )

  const regexSource = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (isRegex && query.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      ok: false,
      error: `Expressão regular longa demais (${query.length} caracteres; limite ${MAX_REGEX_PATTERN_LENGTH}).`
    }
  }
  let matcher: RegExp
  try {
    matcher = new RegExp(regexSource, caseSensitive ? '' : 'i')
  } catch (err: any) {
    return { ok: false, error: `Expressão regular inválida: ${err?.message || err}` }
  }
  if (isRegex && hasNestedQuantifierRisk(query)) {
    return {
      ok: false,
      error:
        'Expressão regular recusada: possível backtracking catastrófico (quantificadores aninhados). Simplifique o padrão.'
    }
  }

  let includeFilter: GlobFilter | null = null
  if (include) {
    try {
      includeFilter = createGlobFilter(include)
    } catch (err: any) {
      return { ok: false, error: `Filtro include inválido: ${err?.message || String(err)}` }
    }
  }

  const state = await stateManager.load()
  const extraReadRoots = attachmentReadRoots(context)
  const perimeter = validatePerimeter(searchPath, state, args.project, context?.threadId, {
    extraReadRoots
  })

  if (!fs.existsSync(perimeter.canonicalPath)) {
    return { ok: false, error: `Diretório ou arquivo não encontrado: '${searchPath}'.` }
  }

  const rootStat = fs.statSync(perimeter.canonicalPath)
  if (
    rootStat.isFile() &&
    isSensitiveFileName(path.basename(perimeter.canonicalPath)) &&
    !isInsideAttachmentRoots(perimeter.canonicalPath, context)
  ) {
    return {
      ok: false,
      error: `Acesso negado: '${path.basename(perimeter.canonicalPath)}' é um arquivo sensível (credenciais/segredos) e não pode ser buscado por code_grep.`
    }
  }

  // 1. Try native Ripgrep first (fastest, SIMD, respects .gitignore)
  const rgPath = resolveRipgrepPath()
  if (rgPath) {
    const rgResult = await runRipgrepSearch(rgPath, perimeter.canonicalPath, query, {
      limit,
      isRegex,
      caseSensitive,
      include,
      contextLines
    })

    if (rgResult.ok) {
      const hasMore = rgResult.results.length > limit || Boolean(rgResult.searchTruncated)
      const results = rgResult.results.slice(0, limit)
      const projectFields = await projectInstructionsField(
        stateManager,
        state,
        perimeter.canonicalPath,
        context?.threadId
      )
      const regexHint =
        results.length === 0 && !isRegex && query.includes('|')
          ? {
              hint: "A busca foi literal e não encontrou nada. Se a intenção era 'A ou B', refaça com isRegex: true."
            }
          : rgResult.searchTruncated
            ? {
                hint: "A busca foi limitada para proteger o desempenho. Especifique 'path' ou 'include' para restringir o diretório ou tipo de arquivo."
              }
            : {}

      return {
        ok: true,
        instruction: JSON.stringify({
          ok: true,
          base: perimeter.baseRoot.name,
          path: perimeter.canonicalPath,
          query,
          ...(include ? { include } : {}),
          matchesCount: results.length,
          hasMore,
          ...(rgResult.searchTruncated ? { truncated: true } : {}),
          ...regexHint,
          ...projectFields,
          results
        })
      }
    }
  }

  // 2. Fallback to JavaScript search engine (same ignore/symlink/encoding contract)
  const results: GrepMatch[] = []
  const errors: string[] = []
  let searchTruncated = false
  let scannedFilesCount = 0
  const searchStartTime = Date.now()
  const deadline = searchStartTime + MAX_GREP_DURATION_MS
  const recordError = (error: unknown, fullPath: string) => {
    if (errors.length >= 20) return
    const relative = path.relative(perimeter.canonicalPath, fullPath).split(path.sep).join('/')
    errors.push(`${relative || '.'}: ${(error as any)?.message || String(error)}`)
  }

  const searchFile = (fullPath: string, relativePath: string): void => {
    if (results.length >= limit + 1 || searchTruncated) return
    if (scannedFilesCount >= MAX_GREP_SCANNED_FILES || Date.now() > deadline) {
      searchTruncated = true
      return
    }
    scannedFilesCount += 1

    const ext = path.extname(fullPath).toLowerCase()
    if (BINARY_EXTENSIONS.has(ext)) return

    let stat: any
    try {
      stat = fs.statSync(fullPath)
      if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) return
    } catch (error) {
      recordError(error, fullPath)
      return
    }

    let decoded: any
    try {
      decoded = decodeUtf8Strict(fs.readFileSync(fullPath))
    } catch (error) {
      recordError(error, fullPath)
      return
    }
    if (!decoded.ok) return

    const lines = (decoded.text as string).split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (results.length >= limit + 1) return
      if ((i & 63) === 0 && Date.now() > deadline) {
        searchTruncated = true
        return
      }
      const rawLine = lines[i]
      const candidate = rawLine.length > MAX_GREP_LINE_LENGTH
        ? rawLine.slice(0, MAX_GREP_LINE_LENGTH)
        : rawLine
      if (!matcher.test(candidate)) continue
      const entry: GrepMatch = {
        file: relativePath,
        line: i + 1,
        content: rawLine.trim()
      }
      if (contextLines > 0) {
        entry.before = lines.slice(Math.max(0, i - contextLines), i).map((line) => line.trim())
        entry.after = lines.slice(i + 1, i + 1 + contextLines).map((line) => line.trim())
      }
      results.push(entry)
    }
  }

  if (rootStat.isFile()) {
    // A file path searches just that file — a directory-only walk used to
    // return zero matches silently here.
    const name = path.basename(perimeter.canonicalPath)
    if (!includeFilter || includeFilter.test(name, name)) {
      searchFile(perimeter.canonicalPath, name)
    }
  } else {
    walkProject({
      root: perimeter.canonicalPath,
      maxScanned: MAX_GREP_SCANNED_ENTRIES,
      deadline,
      includeDirectories: false,
      followSymlinks: true,
      allowedRoots: [perimeter.canonicalPath, ...extraReadRoots],
      skipSensitive: true,
      respectGitignore: true,
      onEntry: (entry: any) => {
        if (results.length >= limit + 1 || searchTruncated) return false
        if (includeFilter && !includeFilter.test(entry.relativePath, entry.name)) return true
        searchFile(entry.fullPath, entry.relativePath)
        if (results.length >= limit + 1 || searchTruncated) return false
        return true
      },
      onError: (error: unknown, fullPath: string) => recordError(error, fullPath),
      onTruncated: () => {
        searchTruncated = true
      }
    })
  }

  const hasMore = results.length > limit || searchTruncated
  const shown = results.slice(0, limit)

  const projectFields = await projectInstructionsField(
    stateManager,
    state,
    perimeter.canonicalPath,
    context?.threadId
  )
  // `|`-style queries are the usual regex intent, but a literal search can
  // never match them; point the model at the fix instead of a silent zero.
  const regexHint =
    shown.length === 0 && !isRegex && query.includes('|')
      ? {
          hint: "A busca foi literal e não encontrou nada. Se a intenção era 'A ou B', refaça com isRegex: true."
        }
      : searchTruncated
        ? {
            hint: "A busca foi limitada para proteger o desempenho. Especifique 'path' ou 'include' para restringir o diretório ou tipo de arquivo."
          }
        : {}

  return {
    ok: true,
    instruction: JSON.stringify({
      ok: true,
      base: perimeter.baseRoot.name,
      path: perimeter.canonicalPath,
      query,
      ...(include ? { include } : {}),
      matchesCount: shown.length,
      hasMore,
      ...(searchTruncated ? { truncated: true } : {}),
      ...regexHint,
      ...(errors.length > 0 ? { errors: errors.slice(0, 10), errorCount: errors.length } : {}),
      ...projectFields,
      results: shown
    })
  }
}

module.exports = {
  executeCodeGlob,
  executeCodeGrep,
  resetRipgrepCache,
  setRipgrepPathForTests,
  createGlobFilter
}
