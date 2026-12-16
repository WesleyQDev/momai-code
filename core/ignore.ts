const fs = require('node:fs')
const path = require('node:path')
const { TextDecoder } = require('node:util')
const { isInsideOrEqual, resolveCanonicalPath } = require('./perimeter.ts')

/**
 * Directories skipped by every extension walk (list, glob and grep):
 * dependencies, VCS metadata, build output, caches and shadow worktrees.
 */
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  '.venv',
  '__pycache__',
  '.next',
  '.cache',
  '.turbo',
  '.kilo',
  'coverage',
  'out',
  '.output',
  'vendor',
  'target',
  '.idea',
  '.gradle',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.svelte-kit',
  '.angular',
  '.parcel-cache',
  '.nuxt',
  '.nyc_output',
  'DerivedData',
  '.worktrees',
  '.dev-data',
  'release',
  'temp',
  'tmp',
  '.husky'
])

const IGNORED_DIRS_LOWER = new Set(
  Array.from(IGNORED_DIRS).map((name) => name.toLowerCase())
)

/**
 * Common non-text extensions skipped by grep search to prevent reading huge
 * binary or encoded assets into memory.
 */
const BINARY_EXTENSIONS = new Set([
  // Images
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp', '.tiff', '.svgz',
  // Audio & Video
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.mp4', '.webm', '.avi', '.mov', '.mkv',
  // Archives & Compressed
  '.zip', '.tar', '.gz', '.7z', '.rar', '.bz2', '.xz', '.tgz',
  // Executables & Binaries
  '.exe', '.dll', '.so', '.dylib', '.bin', '.node',
  // ML / Models & Weights
  '.onnx', '.pt', '.pth', '.safetensors', '.tflite',
  // Fonts
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  // Documents & DBs
  '.pdf', '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm',
  // Bytecode & WebAssembly
  '.pyc', '.pyo', '.class', '.wasm'
])

/** Names that hold credentials or secrets and must never be read by file tools. */
const SENSITIVE_FILE_NAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  'service-account.json'
])

const SENSITIVE_FILE_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^secrets?(\..+)?$/i
]

function isIgnoredDirName(name: string): boolean {
  if (typeof name !== 'string' || !name) return false
  if (process.platform === 'win32') {
    return IGNORED_DIRS_LOWER.has(name.toLowerCase())
  }
  return IGNORED_DIRS.has(name)
}

function isSensitiveFileName(name: string): boolean {
  if (typeof name !== 'string') return false
  const base = path.basename(name).trim()
  if (!base) return false
  const lower = base.toLowerCase()
  if (SENSITIVE_FILE_NAMES.has(lower)) return true
  return SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(base))
}

function isBinaryBuffer(buffer: Buffer): boolean {
  return Buffer.isBuffer(buffer) && buffer.includes(0)
}

export interface DecodedUtf8Result {
  ok: boolean
  text?: string
  hasBom?: boolean
  reason?: 'binary' | 'invalid_utf8'
}

const UTF8_BOM_BYTES = [0xef, 0xbb, 0xbf]

/** Strict UTF-8 decoder: rejects binary (NUL) and invalid byte sequences instead of replacing them. */
function decodeUtf8Strict(buffer: Buffer): DecodedUtf8Result {
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, reason: 'invalid_utf8' }
  }
  if (isBinaryBuffer(buffer)) {
    return { ok: false, reason: 'binary' }
  }
  const hasBom =
    buffer.length >= 3 &&
    buffer[0] === UTF8_BOM_BYTES[0] &&
    buffer[1] === UTF8_BOM_BYTES[1] &&
    buffer[2] === UTF8_BOM_BYTES[2]
  const body = hasBom ? buffer.subarray(3) : buffer
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const text = decoder.decode(body)
    return { ok: true, text, hasBom }
  } catch {
    return { ok: false, reason: 'invalid_utf8' }
  }
}

function encodeUtf8(text: string, hasBom: boolean): Buffer {
  const body = Buffer.from(String(text), 'utf-8')
  if (!hasBom) return body
  return Buffer.concat([Buffer.from(UTF8_BOM_BYTES), body])
}

/** Detects lone UTF-16 surrogates that would be corrupted into U+FFFD when encoded as UTF-8. */
function hasLoneSurrogate(text: string): boolean {
  if (typeof text !== 'string') return false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++
        continue
      }
      return true
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

export interface WalkEntry {
  name: string
  fullPath: string
  /** POSIX path relative to the walk root. */
  relativePath: string
  isDirectory: boolean
  isFile: boolean
  isSymlink: boolean
  depth: number
}

export interface WalkOptions {
  root: string
  /** Maximum depth to descend (children of root are depth 1). Unlimited when omitted. */
  maxDepth?: number
  /** Maximum number of directory entries inspected before stopping as truncated. */
  maxScanned?: number
  /** Absolute epoch-ms deadline; the walk stops once crossed. */
  deadline?: number
  /** Include directory entries in onEntry callbacks. */
  includeDirectories?: boolean
  /** Include symlink entries in onEntry callbacks (they are never traversed). */
  includeSymlinks?: boolean
  /**
   * Follow file symlinks only when their canonical target stays inside the
   * walk root / allowedRoots. Directory symlinks are never followed.
   */
  followSymlinks?: boolean
  allowedRoots?: string[]
  /** Skip credential/secret files. */
  skipSensitive?: boolean
  /** Apply .gitignore rules (root and nested files). */
  respectGitignore?: boolean
  /** Return false to stop the walk. */
  onEntry?: (entry: WalkEntry) => boolean | void
  onError?: (error: unknown, fullPath: string) => void
  onTruncated?: (reason: 'limit' | 'time') => void
}

export interface WalkResult {
  scanned: number
  truncated: boolean
  stopped: boolean
}

interface IgnoreRule {
  baseDir: string
  regex: RegExp
  negated: boolean
  dirOnly: boolean
}

function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

function gitignorePatternToRegex(pattern: string): RegExp | null {
  let value = pattern.trim()
  if (!value || value.startsWith('#')) return null
  let negated = false
  if (value.startsWith('!')) {
    negated = true
    value = value.slice(1)
  }
  const dirOnly = value.endsWith('/')
  if (dirOnly) value = value.slice(0, -1)
  const anchored = value.startsWith('/') || value.includes('/')
  if (value.startsWith('/')) value = value.slice(1)
  if (!value) return null

  let source = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === '*') {
      if (value[i + 1] === '*') {
        if (value[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else if (ch === '\\') {
      source += '[^/]'
    } else {
      source += escapeRegexChar(ch)
    }
  }
  const body = anchored ? `^${source}$` : `(?:^|/)${source}$`
  try {
    return new RegExp(body, process.platform === 'win32' ? 'i' : '')
  } catch {
    return null
  }
}

function loadGitignoreRules(dir: string, rules: IgnoreRule[]): void {
  try {
    const file = path.join(dir, '.gitignore')
    if (!fs.existsSync(file)) return
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 256 * 1024) return
    const content = fs.readFileSync(file, 'utf-8')
    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.replace(/\s+$/, '')
      if (!trimmed || trimmed.startsWith('#')) continue
      const regex = gitignorePatternToRegex(trimmed)
      if (!regex) continue
      rules.push({
        baseDir: dir,
        regex,
        negated: trimmed.startsWith('!'),
        dirOnly: trimmed.endsWith('/')
      })
    }
  } catch {
    /* an unreadable .gitignore behaves as absent */
  }
}

function isIgnoredByRules(rules: IgnoreRule[], fullPath: string, isDirectory: boolean): boolean {
  if (rules.length === 0) return false
  let ignored = false
  for (const rule of rules) {
    if (rule.dirOnly && !isDirectory) continue
    const relative = path.relative(rule.baseDir, fullPath)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue
    const posixRelative = relative.split(path.sep).join('/')
    if (rule.regex.test(posixRelative)) {
      ignored = !rule.negated
    }
  }
  return ignored
}

/**
 * Shared project walker used by list, glob and grep so ordering, ignored
 * directories, symlink containment, gitignore and error/limit reporting stay
 * consistent across tools and search engines.
 */
function walkProject(options: WalkOptions): WalkResult {
  const root = options.root
  const maxDepth = options.maxDepth
  const maxScanned = typeof options.maxScanned === 'number' && options.maxScanned > 0
    ? options.maxScanned
    : Number.POSITIVE_INFINITY
  const deadline = options.deadline
  const rules: IgnoreRule[] = []
  if (options.respectGitignore) loadGitignoreRules(root, rules)

  const allowedRoots: string[] = [
    root,
    ...(options.allowedRoots || [])
  ]
    .filter((candidate) => typeof candidate === 'string' && candidate.length > 0)
    .map((candidate) => {
      try {
        return resolveCanonicalPath(candidate)
      } catch {
        return candidate
      }
    })

  let scanned = 0
  let truncated = false
  let stopped = false
  let truncationReason: 'limit' | 'time' | null = null

  const noteTruncation = (reason: 'limit' | 'time') => {
    if (truncated) return
    truncated = true
    truncationReason = reason
    try {
      options.onTruncated?.(reason)
    } catch {
      /* callback errors must not break the walk */
    }
  }

  const checkBudget = (): boolean => {
    if (scanned >= maxScanned) {
      noteTruncation('limit')
      return false
    }
    if (deadline !== undefined && Date.now() > deadline) {
      noteTruncation('time')
      return false
    }
    return true
  }

  const visit = (dir: string, depth: number): void => {
    if (stopped || truncated) return
    if (depth > 0 && options.respectGitignore) loadGitignoreRules(dir, rules)
    let items: any[]
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      try {
        options.onError?.(error, dir)
      } catch {
        /* ignore callback failure */
      }
      return
    }
    items.sort((a: any, b: any) => {
      const aDir = a.isDirectory()
      const bDir = b.isDirectory()
      if (aDir && !bDir) return -1
      if (!aDir && bDir) return 1
      return a.name.localeCompare(b.name)
    })

    for (const item of items) {
      if (stopped || truncated) break
      if (!checkBudget()) break
      scanned++

      const fullPath = path.join(dir, item.name)
      const entryDepth = depth + 1
      const relativePath = path.relative(root, fullPath).split(path.sep).join('/')
      const isSymlink = item.isSymbolicLink()
      let isDirectory = item.isDirectory()
      let isFile = item.isFile()

      if (isSymlink) {
        if (options.includeSymlinks && !options.followSymlinks) {
          if (options.skipSensitive && isSensitiveFileName(item.name)) continue
          if (options.respectGitignore && isIgnoredByRules(rules, fullPath, false)) continue
          const proceed = options.onEntry?.({
            name: item.name,
            fullPath,
            relativePath,
            isDirectory: false,
            isFile: false,
            isSymlink: true,
            depth: entryDepth
          })
          if (proceed === false) {
            stopped = true
            break
          }
          continue
        }
        if (!options.followSymlinks) continue
        try {
          const targetStat = fs.statSync(fullPath)
          if (!targetStat.isFile()) continue
          const canonicalTarget = resolveCanonicalPath(fullPath)
          if (!allowedRoots.some((allowed) => isInsideOrEqual(canonicalTarget, allowed))) continue
        } catch (error) {
          try {
            options.onError?.(error, fullPath)
          } catch {
            /* ignore */
          }
          continue
        }
        isDirectory = false
        isFile = true
      }

      if (isDirectory) {
        if (isIgnoredDirName(item.name)) continue
        if (options.respectGitignore && isIgnoredByRules(rules, fullPath, true)) continue
        if (options.includeDirectories) {
          const proceed = options.onEntry?.({
            name: item.name,
            fullPath,
            relativePath,
            isDirectory: true,
            isFile: false,
            isSymlink: false,
            depth: entryDepth
          })
          if (proceed === false) {
            stopped = true
            break
          }
        }
        if (maxDepth !== undefined && entryDepth >= maxDepth) continue
        visit(fullPath, entryDepth)
        if (stopped || truncated) break
        continue
      }

      if (!isFile) continue
      if (options.skipSensitive && isSensitiveFileName(item.name)) continue
      if (options.respectGitignore && isIgnoredByRules(rules, fullPath, false)) continue

      const proceed = options.onEntry?.({
        name: item.name,
        fullPath,
        relativePath,
        isDirectory: false,
        isFile: true,
        isSymlink,
        depth: entryDepth
      })
      if (proceed === false) {
        stopped = true
        break
      }
    }
  }

  visit(root, 0)
  void truncationReason
  return { scanned, truncated, stopped }
}

module.exports = {
  IGNORED_DIRS,
  BINARY_EXTENSIONS,
  isIgnoredDirName,
  isSensitiveFileName,
  isBinaryBuffer,
  decodeUtf8Strict,
  encodeUtf8,
  hasLoneSurrogate,
  walkProject
}
