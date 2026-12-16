const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const crypto = require('node:crypto')
const { normalizePath, resolveCanonicalPath, isInsideOrEqual } = require('./perimeter.ts')
import type { MomAiCodeStorageState, TerminalRule } from './types.ts'

const MAX_PATTERN_LENGTH = 512
const MAX_RULES = 200
const MAX_COMMAND_LENGTH = 20000
const MAX_SEGMENTS = 200
const MAX_DEPTH = 6
const MAX_REGEX_CACHE = 512

function hashText(value: string): string {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16)
}

const regexCache = new Map<string, RegExp>()

function compilePattern(pattern: string): RegExp {
  if (typeof pattern !== 'string') {
    throw new Error('Padrão de regra inválido.')
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error('Padrão de regra excede o tamanho máximo permitido.')
  }
  const trimmed = pattern.trim()
  let regexStr = '^'
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '*') {
      regexStr += '.*'
    } else if (ch === '?') {
      regexStr += '.'
    } else if (['.', '+', '^', '$', '(', ')', '[', ']', '{', '}', '\\', '|'].includes(ch)) {
      regexStr += '\\' + ch
    } else {
      regexStr += ch
    }
  }
  regexStr += '$'
  return new RegExp(regexStr, 'i')
}

function getCachedRegex(pattern: string): RegExp {
  const cached = regexCache.get(pattern)
  if (cached) {
    regexCache.delete(pattern)
    regexCache.set(pattern, cached)
    return cached
  }
  const rx = compilePattern(pattern)
  if (regexCache.size >= MAX_REGEX_CACHE) {
    const oldest = regexCache.keys().next()
    if (!oldest.done) regexCache.delete(oldest.value)
  }
  regexCache.set(pattern, rx)
  return rx
}

/**
 * Escapes characters for regex, keeping * and ? as placeholders.
 */
function patternToRegex(pattern: string): RegExp {
  return getCachedRegex(pattern)
}

/**
 * Splits a shell command string into segments based on shell operators:
 * &&, ||, ;, |, |&, &, and newlines, while respecting single and double quotes
 * and escaped operators.
 */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let inSingleQuote = false
  let inDoubleQuote = false
  let escaped = false

  let i = 0
  const len = command.length

  while (i < len) {
    const ch = command[i]
    const nextCh = i + 1 < len ? command[i + 1] : ''

    if (escaped) {
      current += ch
      escaped = false
      i++
      continue
    }

    if (inSingleQuote) {
      if (ch === "'") inSingleQuote = false
      current += ch
      i++
      continue
    }

    if (inDoubleQuote) {
      if (ch === '\\' && nextCh) {
        current += ch + nextCh
        i += 2
        continue
      }
      if (ch === '"') inDoubleQuote = false
      current += ch
      i++
      continue
    }

    if (ch === '\\' && nextCh) {
      current += ch
      escaped = true
      i++
      continue
    }

    if (ch === "'") {
      inSingleQuote = true
      current += ch
      i++
      continue
    }

    if (ch === '"') {
      inDoubleQuote = true
      current += ch
      i++
      continue
    }

    // Check operators
    if (ch === '&' && nextCh === '&') {
      if (current.trim().length > 0) segments.push(current.trim())
      current = ''
      i += 2
      continue
    }
    if (ch === '|' && nextCh === '|') {
      if (current.trim().length > 0) segments.push(current.trim())
      current = ''
      i += 2
      continue
    }
    if (ch === '|' && nextCh === '&') {
      if (current.trim().length > 0) segments.push(current.trim())
      current = ''
      i += 2
      continue
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      if (current.trim().length > 0) segments.push(current.trim())
      current = ''
      i++
      continue
    }

    current += ch
    i++
  }

  if (current.trim().length > 0) {
    segments.push(current.trim())
  }

  return segments.length > 0 ? segments : [command.trim()]
}

function normalizeCommand(cmd: string): string {
  return cmd.trim().replace(/\s+/g, ' ')
}

/** Quote-aware tokenizer: `Remove-Item -LiteralPath 'a b.txt' -Force` -> 4 tokens. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inSingleQuote = false
  let inDoubleQuote = false
  let escaped = false

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inSingleQuote) {
      current += ch
      if (ch === "'") inSingleQuote = false
      continue
    }
    if (inDoubleQuote) {
      if (ch === '\\' && i + 1 < segment.length) {
        current += ch + segment[i + 1]
        i++
        continue
      }
      current += ch
      if (ch === '"') inDoubleQuote = false
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += ch + segment[i + 1]
      i++
      continue
    }
    if (ch === "'") {
      inSingleQuote = true
      current += ch
      continue
    }
    if (ch === '"') {
      inDoubleQuote = true
      current += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

function stripQuotes(value: string): string {
  let out = String(value || '').trim()
  while (out.length >= 2) {
    const first = out[0]
    const last = out[out.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      out = out.slice(1, -1)
      continue
    }
    break
  }
  return out
}

function isAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

/** Deleting verbs across PowerShell (aliases included), cmd and POSIX shells. */
const DELETE_VERBS = new Set([
  'rm',
  'rmdir',
  'rd',
  'del',
  'erase',
  'unlink',
  'shred',
  'remove-item',
  'ri'
])

/** Verbs that read or transform file contents (secret guard and variables). */
const READ_OR_TRANSFORM_VERBS = new Set([
  'cat',
  'type',
  'get-content',
  'gc',
  'head',
  'tail',
  'more',
  'less',
  'select-string',
  'sls',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'findstr',
  'strings',
  'base64',
  'certutil',
  'xxd',
  'od',
  'hexdump',
  'sed',
  'awk',
  'perl',
  'python',
  'python3',
  'py',
  'node',
  'cp',
  'copy',
  'copy-item',
  'cpi',
  'mv',
  'move',
  'move-item',
  'mi',
  'tar',
  'zip',
  'unzip',
  '7z',
  'compress-archive',
  'expand-archive',
  'tee',
  'tr',
  'cut',
  'sort',
  'uniq',
  'nl',
  'tac',
  'rev',
  'fold',
  'fmt',
  'paste',
  'comm',
  'diff',
  'cmp',
  'openssl',
  'gpg',
  'scp',
  'rsync',
  'out-file',
  'set-content',
  'add-content'
])

/** Verbs that fetch remote content, and the shells a pipeline can pipe into. */
const DOWNLOADER_VERBS = new Set([
  'curl',
  'wget',
  'iwr',
  'invoke-webrequest',
  'irm',
  'invoke-restmethod',
  'start-bitstransfer'
])
const SHELL_VERBS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'pwsh',
  'powershell',
  'iex',
  'invoke-expression'
])

const ENV_FILE_RE = /^\.env(\.[a-z0-9_-]+)*$/i
const ENV_EXAMPLE_RE = /\.(example|sample|template)$/i

const WRAPPER_COMMANDS = new Set(['sudo', 'command', 'env', 'nohup', 'time', 'nice', 'timeout', 'xargs'])
const SHELL_COMMANDS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish'])
const CMD_COMMANDS = new Set(['cmd'])
const POWERSHELL_COMMANDS = new Set(['powershell', 'pwsh'])
const CMD_FLAG_LETTERS = new Set([
  'a',
  'b',
  'c',
  'd',
  'e',
  'f',
  'g',
  'h',
  'i',
  'k',
  'l',
  'm',
  'n',
  'o',
  'p',
  'q',
  'r',
  's',
  't',
  'u',
  'v',
  'w',
  'x',
  'y',
  'z',
  '?'
])

function normalizeVerbToken(token: string): string {
  // Remove quotes anywhere in the command word so `'git'`, `"r""m"` and
  // `r''m` normalize to the same verb the shell actually executes.
  let value = String(token || '')
    .trim()
    .replace(/["']/g, '')
  if (!value) return ''
  const parts = value.split(/[\\/]/)
  value = parts[parts.length - 1] || value
  value = value.toLowerCase()
  value = value.replace(/\.(exe|cmd|bat|com)$/i, '')
  return value
}

function isFlagToken(token: string): boolean {
  const cleaned = stripQuotes(String(token || '').trim())
  if (!cleaned) return false
  if (cleaned === '--') return true
  if (cleaned.startsWith('--')) return true
  if (/^-[a-zA-Z][a-zA-Z0-9-]*$/.test(cleaned)) return true
  if (/^-[a-zA-Z]$/.test(cleaned)) return true
  if (/^\/[a-zA-Z?](?::.*)?$/.test(cleaned) && CMD_FLAG_LETTERS.has(cleaned[1].toLowerCase())) return true
  return false
}

interface OpaqueInfo {
  reason: string
  scope: string
}

interface UnwrappedCommand {
  verb: string
  args: string[]
  commandText: string
  verbToken?: string
  opaque?: OpaqueInfo
  nestedScripts?: string[]
}

interface PowerShellFlagMatch {
  canonical: string
  takesValue?: boolean
  opaque?: 'encoded' | 'file'
  script?: boolean
}

const POWERSHELL_FLAGS: Array<{
  canonical: string
  aliases: string[]
  takesValue?: boolean
  opaque?: 'encoded' | 'file'
  script?: boolean
}> = [
  { canonical: 'encodedcommand', aliases: ['e', 'ec', 'enc', 'encodedcommand'], opaque: 'encoded' },
  { canonical: 'file', aliases: ['f', 'file'], opaque: 'file' },
  { canonical: 'command', aliases: ['c', 'command'], script: true },
  { canonical: 'executionpolicy', aliases: ['ep', 'executionpolicy'], takesValue: true },
  { canonical: 'outputformat', aliases: ['of', 'outputformat'], takesValue: true },
  { canonical: 'windowstyle', aliases: ['w', 'windowstyle'], takesValue: true },
  { canonical: 'inputformat', aliases: ['if', 'inputformat'], takesValue: true },
  { canonical: 'configurationname', aliases: ['config', 'configurationname'], takesValue: true },
  { canonical: 'workingdirectory', aliases: ['wd', 'workingdirectory'], takesValue: true },
  { canonical: 'psconsolefile', aliases: ['psconsolefile'], takesValue: true },
  { canonical: 'version', aliases: ['v', 'version'], takesValue: true },
  { canonical: 'settingsfile', aliases: ['settingsfile'], takesValue: true },
  { canonical: 'custompipename', aliases: ['custompipename'], takesValue: true },
  { canonical: 'encodedarguments', aliases: ['encodedarguments'], opaque: 'encoded' },
  { canonical: 'nologo', aliases: ['nologo'] },
  { canonical: 'noprofile', aliases: ['nop', 'noprofile'] },
  { canonical: 'noninteractive', aliases: ['noni', 'noninteractive'] },
  { canonical: 'noexit', aliases: ['noexit'] },
  { canonical: 'sta', aliases: ['sta'] },
  { canonical: 'mta', aliases: ['mta'] },
  { canonical: 'login', aliases: ['l', 'login'] },
  { canonical: 'noprofileloadtime', aliases: ['noprofileloadtime'] },
  { canonical: 'interactive', aliases: ['i', 'interactive'] }
]

function matchPowershellFlag(flag: string): PowerShellFlagMatch | 'unknown' | 'ambiguous' {
  const name = flag.replace(/^-+/, '').toLowerCase()
  if (!name) return 'unknown'
  for (const spec of POWERSHELL_FLAGS) {
    if (spec.aliases.includes(name) || spec.canonical === name) {
      return {
        canonical: spec.canonical,
        takesValue: spec.takesValue,
        opaque: spec.opaque,
        script: spec.script
      }
    }
  }
  const matches = POWERSHELL_FLAGS.filter(
    (spec) => spec.canonical.startsWith(name) || spec.aliases.some((alias) => alias.startsWith(name))
  )
  if (matches.length === 1) {
    const spec = matches[0]
    return {
      canonical: spec.canonical,
      takesValue: spec.takesValue,
      opaque: spec.opaque,
      script: spec.script
    }
  }
  if (matches.length > 1) return 'ambiguous'
  return 'unknown'
}

const SUDO_VALUE_FLAGS = new Set(['-u', '-g', '-h', '-p', '-c', '-C', '-D', '-r', '-t', '-T', '-U', '-R'])
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir'])
const TIME_VALUE_FLAGS = new Set(['-o', '-f', '--output', '--format'])
const NICE_VALUE_FLAGS = new Set(['-n', '--adjustment'])
const TIMEOUT_VALUE_FLAGS = new Set(['-s', '--signal', '-k', '--kill-after'])
const XARGS_VALUE_FLAGS = new Set([
  '-i',
  '-I',
  '-l',
  '-L',
  '-n',
  '-P',
  '-s',
  '-d',
  '-E',
  '-a',
  '--replace',
  '--max-lines',
  '--max-args',
  '--max-procs',
  '--delimiter',
  '--eof',
  '--arg-file'
])

/**
 * Unwraps `sudo`, `cmd /c`, `powershell -Command "..."`, `bash -c "..."` so the
 * actual verb and its targets are visible. Bounded to avoid loops. Flags that
 * hide the script (EncodedCommand, -File, unknown flags, dynamic eval) fail
 * closed with an opaque result that the caller turns into `ask`.
 */
function unwrapCommand(segment: string, depth = 0): UnwrappedCommand {
  const tokens = tokenizeSegment(segment)
  if (depth >= MAX_DEPTH) {
    return {
      verb: normalizeVerbToken(tokens[0] || ''),
      args: tokens.slice(1).map(stripQuotes),
      commandText: tokens.join(' '),
      verbToken: stripQuotes(tokens[0] || ''),
      opaque: {
        reason: 'Comando aninhado em excesso para avaliação segura.',
        scope: `shell:nested:${hashText(segment)}`
      }
    }
  }

  let index = 0
  let lastShellVerb = ''

  while (index < tokens.length) {
    const rawToken = tokens[index]
    const token = normalizeVerbToken(rawToken)
    const unquotedToken = stripQuotes(rawToken)

    if (isAssignmentToken(unquotedToken)) {
      index++
      continue
    }

    if (token === 'xargs') {
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (flag === '--') {
          index++
          break
        }
        if (!flag.startsWith('-') || flag === '-') break
        const lower = flag.toLowerCase()
        if (XARGS_VALUE_FLAGS.has(lower)) {
          index += 2
          continue
        }
        index++
      }
      const subTokens = tokens.slice(index)
      if (subTokens.length === 0) {
        return { verb: 'xargs', args: [], commandText: 'xargs', verbToken: 'xargs' }
      }
      const inner = unwrapCommand(subTokens.join(' '), depth + 1)
      return { ...inner, nestedScripts: inner.nestedScripts }
    }

    if (token === 'sudo') {
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (flag === '--') {
          index++
          break
        }
        if (!flag.startsWith('-') || flag === '-') break
        const lower = flag.toLowerCase()
        index++
        if (SUDO_VALUE_FLAGS.has(lower)) index++
      }
      continue
    }

    if (token === 'env') {
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (flag === '--') {
          index++
          break
        }
        if (!flag.startsWith('-') || flag === '-') break
        const lower = flag.toLowerCase()
        if (lower === '-s' || lower === '--split-string') {
          const script = stripQuotes(tokens[index + 1] || '')
          if (!script) {
            return {
              verb: 'env',
              args: [],
              commandText: tokens.join(' '),
              verbToken: 'env',
              opaque: {
                reason: 'env -S sem comando legível.',
                scope: `shell:env:${hashText(segment)}`
              }
            }
          }
          const inner = unwrapCommand(script, depth + 1)
          return { ...inner, nestedScripts: inner.nestedScripts }
        }
        if (lower.startsWith('--split-string=')) {
          const script = stripQuotes(flag.slice(flag.indexOf('=') + 1))
          if (!script) {
            return {
              verb: 'env',
              args: [],
              commandText: tokens.join(' '),
              verbToken: 'env',
              opaque: {
                reason: 'env --split-string sem comando legível.',
                scope: `shell:env:${hashText(segment)}`
              }
            }
          }
          const inner = unwrapCommand(script, depth + 1)
          return { ...inner, nestedScripts: inner.nestedScripts }
        }
        if (ENV_VALUE_FLAGS.has(lower)) {
          index += 2
          continue
        }
        index++
      }
      continue
    }

    if (token === 'command') {
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (flag === '--') {
          index++
          break
        }
        if (!flag.startsWith('-') || flag === '-') break
        const lower = flag.toLowerCase()
        if (lower === '-v' || lower === '-V') {
          return {
            verb: 'command',
            args: tokens.slice(index).map(stripQuotes),
            commandText: tokens.slice(index).join(' '),
            verbToken: stripQuotes(tokens[index] || 'command')
          }
        }
        index++
      }
      continue
    }

    if (token === 'nohup') {
      index++
      if (index < tokens.length && stripQuotes(tokens[index]) === '--') index++
      continue
    }

    if (token === 'time') {
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (!flag.startsWith('-') || flag === '-') break
        const lower = flag.toLowerCase()
        index++
        if (TIME_VALUE_FLAGS.has(lower)) index++
      }
      continue
    }

    if (token === 'nice') {
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (!flag.startsWith('-') || flag === '-') break
        const lower = flag.toLowerCase()
        index++
        if (NICE_VALUE_FLAGS.has(lower)) index++
      }
      continue
    }

    if (token === 'timeout') {
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (!flag.startsWith('-') || flag === '-') break
        const lower = flag.toLowerCase()
        index++
        if (TIMEOUT_VALUE_FLAGS.has(lower)) index++
      }
      // Skip the duration positional argument.
      if (index < tokens.length) index++
      continue
    }

    if (token === 'start-process') {
      index++
      let filePath = ''
      let argList = ''
      let sawArrayExpression = false
      const valueFlags = new Set([
        '-filepath',
        '-path',
        '-argumentlist',
        '-args',
        '-workingdirectory',
        '-verb',
        '-windowstyle',
        '-redirectstandardinput',
        '-redirectstandardoutput',
        '-redirectstandarderror',
        '-credential',
        '-environment'
      ])
      const boolFlags = new Set([
        '-wait',
        '-nonewwindow',
        '-passthru',
        '-usenewenvironment',
        '-loaduserprofile'
      ])
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index]).toLowerCase()
        if (flag === '-filepath' || flag === '-path') {
          filePath = stripQuotes(tokens[index + 1] || '')
          index += 2
          continue
        }
        if (flag === '-argumentlist' || flag === '-args') {
          const rawValue = tokens[index + 1] || ''
          if (/@\(|\$/.test(rawValue)) sawArrayExpression = true
          argList = stripQuotes(rawValue)
          index += 2
          continue
        }
        if (valueFlags.has(flag)) {
          index += 2
          continue
        }
        if (boolFlags.has(flag)) {
          index++
          continue
        }
        if (flag.startsWith('-')) {
          return {
            verb: 'start-process',
            args: [],
            commandText: tokens.slice(index).join(' '),
            verbToken: 'start-process',
            opaque: {
              reason: `Start-Process com opção não reconhecida (${flag}).`,
              scope: `shell:start-process:${hashText(segment)}`
            }
          }
        }
        if (!filePath) {
          filePath = stripQuotes(tokens[index])
          index++
          continue
        }
        break
      }
      if (!filePath || sawArrayExpression) {
        return {
          verb: 'start-process',
          args: [],
          commandText: tokens.slice(index).join(' '),
          verbToken: 'start-process',
          opaque: {
            reason: 'Start-Process sem executável identificável ou com expressão dinâmica.',
            scope: `shell:start-process:${hashText(segment)}`
          }
        }
      }
      const inner = [filePath, argList].filter(Boolean).join(' ')
      const unwrappedInner = unwrapCommand(inner, depth + 1)
      return { ...unwrappedInner, nestedScripts: unwrappedInner.nestedScripts }
    }

    if (CMD_COMMANDS.has(token)) {
      lastShellVerb = token
      index++
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index]).toLowerCase()
        if (flag === '/c' || flag === '/k') {
          const scriptTokens = tokens.slice(index + 1)
          if (scriptTokens.length === 0) {
            return { verb: 'cmd', args: [], commandText: 'cmd', verbToken: stripQuotes(rawToken) }
          }
          const scriptText =
            scriptTokens.length === 1 ? stripQuotes(scriptTokens[0]) : scriptTokens.join(' ')
          if (!scriptText.trim()) {
            return { verb: 'cmd', args: [], commandText: 'cmd', verbToken: stripQuotes(rawToken) }
          }
          const inner = unwrapCommand(scriptText, depth + 1)
          return {
            ...inner,
            nestedScripts: [scriptText, ...(inner.nestedScripts || [])]
          }
        }
        if (/^\/[a-z](?::[a-z]+)?$/i.test(flag)) {
          index++
          continue
        }
        break
      }
      const remaining = tokens.slice(index)
      if (remaining.length > 0) {
        return {
          verb: 'cmd',
          args: remaining.map(stripQuotes),
          commandText: remaining.join(' '),
          verbToken: stripQuotes(rawToken)
        }
      }
      return { verb: 'cmd', args: [], commandText: 'cmd', verbToken: stripQuotes(rawToken) }
    }

    if (POWERSHELL_COMMANDS.has(token)) {
      lastShellVerb = token
      index++
      while (index < tokens.length) {
        const rawFlag = tokens[index]
        const flag = stripQuotes(rawFlag)
        if (!flag.startsWith('-')) break
        if (flag === '-') {
          return {
            verb: token,
            args: [],
            commandText: token,
            verbToken: stripQuotes(rawToken)
          }
        }
        const match = matchPowershellFlag(flag)
        if (match === 'unknown' || match === 'ambiguous') {
          return {
            verb: token,
            args: [],
            commandText: tokens.slice(index).join(' '),
            verbToken: stripQuotes(rawToken),
            opaque: {
              reason: `Opção de PowerShell não reconhecida ou ambígua (${flag}); não é seguro avaliar o comando.`,
              scope: `shell:flag:${hashText(flag + '|' + tokens.slice(index).join(' '))}`
            }
          }
        }
        if (match.opaque === 'encoded') {
          const value = stripQuotes(tokens[index + 1] || '')
          return {
            verb: token,
            args: [],
            commandText: tokens.slice(index).join(' '),
            verbToken: stripQuotes(rawToken),
            opaque: {
              reason: 'Executa comando codificado (EncodedCommand) sem inspeção possível.',
              scope: `shell:encoded:${hashText(value || tokens.slice(index).join(' '))}`
            }
          }
        }
        if (match.opaque === 'file') {
          const value = stripQuotes(tokens[index + 1] || '')
          return {
            verb: token,
            args: value ? [value] : [],
            commandText: tokens.slice(index).join(' '),
            verbToken: stripQuotes(rawToken),
            opaque: {
              reason: `Executa script PowerShell (${value || 'arquivo'}) sem inspeção possível.`,
              scope: `shell:script:${hashText(value || tokens.slice(index).join(' '))}`
            }
          }
        }
        if (match.script) {
          const scriptTokens = tokens.slice(index + 1)
          if (scriptTokens.length === 0) {
            return { verb: token, args: [], commandText: token, verbToken: stripQuotes(rawToken) }
          }
          const scriptText =
            scriptTokens.length === 1 ? stripQuotes(scriptTokens[0]) : scriptTokens.join(' ')
          if (!scriptText.trim()) {
            return { verb: token, args: [], commandText: token, verbToken: stripQuotes(rawToken) }
          }
          const inner = unwrapCommand(scriptText, depth + 1)
          return {
            ...inner,
            nestedScripts: [scriptText, ...(inner.nestedScripts || [])]
          }
        }
        if (match.takesValue) {
          index += 2
          continue
        }
        index += 1
      }
      const remaining = tokens.slice(index)
      if (remaining.length > 0) {
        const scriptFile = stripQuotes(remaining[0])
        return {
          verb: token,
          args: remaining.map(stripQuotes),
          commandText: remaining.join(' '),
          verbToken: stripQuotes(rawToken),
          opaque: {
            reason: `Executa script PowerShell (${scriptFile}) sem inspeção possível.`,
            scope: `shell:script:${hashText(scriptFile)}`
          }
        }
      }
      return { verb: token, args: [], commandText: token, verbToken: stripQuotes(rawToken) }
    }

    if (SHELL_COMMANDS.has(token)) {
      lastShellVerb = token
      index++
      let stdinMode = false
      while (index < tokens.length) {
        const flag = stripQuotes(tokens[index])
        if (flag === '--') {
          index++
          break
        }
        if (flag === '-') {
          stdinMode = true
          index++
          break
        }
        if (!flag.startsWith('-')) break
        if (flag.startsWith('--')) {
          const lower = flag.toLowerCase()
          if (lower === '--rcfile' || lower === '--init-file') {
            index += 2
            continue
          }
          index++
          continue
        }
        if (/^[-+][oO]$/.test(flag)) {
          index += 2
          continue
        }
        if (/^-[a-zA-Z]+$/.test(flag)) {
          if (flag.includes('s')) stdinMode = true
          if (flag.includes('c')) {
            const scriptTokens = tokens.slice(index + 1)
            if (scriptTokens.length === 0) {
              return { verb: token, args: [], commandText: token, verbToken: stripQuotes(rawToken) }
            }
            const scriptText =
              scriptTokens.length === 1 ? stripQuotes(scriptTokens[0]) : scriptTokens.join(' ')
            if (!scriptText.trim()) {
              return { verb: token, args: [], commandText: token, verbToken: stripQuotes(rawToken) }
            }
            const inner = unwrapCommand(scriptText, depth + 1)
            return {
              ...inner,
              nestedScripts: [scriptText, ...(inner.nestedScripts || [])]
            }
          }
          index++
          continue
        }
        index++
      }
      const remaining = tokens.slice(index)
      if (stdinMode) {
        return {
          verb: token,
          args: [],
          commandText: remaining.join(' '),
          verbToken: stripQuotes(rawToken)
        }
      }
      if (remaining.length > 0) {
        return {
          verb: token,
          args: remaining.map(stripQuotes),
          commandText: remaining.join(' '),
          verbToken: stripQuotes(rawToken)
        }
      }
      return { verb: token, args: [], commandText: token, verbToken: stripQuotes(rawToken) }
    }

    if (token === 'eval') {
      const restTokens = tokens.slice(index + 1)
      if (restTokens.length === 0) {
        return {
          verb: 'eval',
          args: [],
          commandText: 'eval',
          verbToken: 'eval',
          opaque: {
            reason: 'eval sem script legível.',
            scope: `shell:eval:${hashText(segment)}`
          }
        }
      }
      const scriptText =
        restTokens.length === 1 ? stripQuotes(restTokens[0]) : restTokens.join(' ')
      if (!scriptText.trim() || /\$[A-Za-z_{(]|`/.test(scriptText)) {
        return {
          verb: 'eval',
          args: [],
          commandText: tokens.slice(index).join(' '),
          verbToken: 'eval',
          opaque: {
            reason: 'Executa comando dinâmico via eval sem inspeção possível.',
            scope: `shell:eval:${hashText(scriptText)}`
          }
        }
      }
      const inner = unwrapCommand(scriptText, depth + 1)
      return { ...inner, nestedScripts: [scriptText, ...(inner.nestedScripts || [])] }
    }

    if (token === 'iex' || token === 'invoke-expression') {
      const restTokens = tokens.slice(index + 1)
      if (restTokens.length === 0) {
        return { verb: token, args: [], commandText: token, verbToken: stripQuotes(rawToken) }
      }
      const rawRest = restTokens.map(stripQuotes).join(' ')
      if (
        /(iwr|irm|invoke-webrequest|invoke-restmethod|curl|wget|downloadstring|downloadfile|webclient|start-bitstransfer)/i.test(
          rawRest
        )
      ) {
        return {
          verb: token,
          args: [],
          commandText: tokens.slice(index).join(' '),
          verbToken: stripQuotes(rawToken),
          opaque: {
            reason: 'Baixa e executa código remoto em expressão (Invoke-Expression).',
            scope: `remote-exec:iex:${hashText(rawRest)}`
          }
        }
      }
      const scriptText =
        restTokens.length === 1 ? stripQuotes(restTokens[0]) : rawRest
      if (
        !scriptText.trim() ||
        scriptText.startsWith('(') ||
        scriptText.includes('$') ||
        scriptText.includes('`')
      ) {
        return {
          verb: token,
          args: [],
          commandText: tokens.slice(index).join(' '),
          verbToken: stripQuotes(rawToken),
          opaque: {
            reason: 'Executa expressão dinâmica (Invoke-Expression) sem inspeção possível.',
            scope: `shell:iex:${hashText(scriptText)}`
          }
        }
      }
      const inner = unwrapCommand(scriptText, depth + 1)
      return { ...inner, nestedScripts: [scriptText, ...(inner.nestedScripts || [])] }
    }

    break
  }

  if (index >= tokens.length) {
    if (lastShellVerb) {
      return { verb: lastShellVerb, args: [], commandText: lastShellVerb, verbToken: lastShellVerb }
    }
    return { verb: '', args: [], commandText: '', verbToken: '' }
  }

  const verbRaw = stripQuotes(tokens[index] || '')
  const verb = normalizeVerbToken(tokens[index] || '')
  const args = tokens.slice(index + 1).map(stripQuotes)
  return {
    verb,
    args,
    commandText: tokens.slice(index).join(' '),
    verbToken: verbRaw
  }
}

/** Normalizes a filesystem path for comparison (drive letter casing on Windows). */
function normalizeFsPath(input: string): string {
  let resolved = path.resolve(input)
  if (process.platform === 'win32' && /^[a-zA-Z]:/.test(resolved)) {
    resolved = resolved[0].toUpperCase() + resolved.slice(1)
  }
  return resolved
}

function comparable(input: string): string {
  return process.platform === 'win32' ? input.toLowerCase() : input
}

function isAncestorOf(candidate: string, target: string): boolean {
  const parent = comparable(candidate)
  const child = comparable(target)
  if (parent === child) return false
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep
  return child.startsWith(prefix)
}

function safeCanonicalOrLexical(input: string): string {
  try {
    return resolveCanonicalPath(input)
  } catch {
    try {
      return normalizeFsPath(input)
    } catch {
      return input
    }
  }
}

function replaceKnownShellVars(
  input: string,
  cwd: string,
  variables?: Record<string, string>
): string {
  let out = String(input || '')
  const home = os.homedir()
  const parent = path.dirname(cwd || process.cwd())
  if (variables) {
    const keys = Object.keys(variables).sort((a, b) => b.length - a.length)
    for (const key of keys) {
      const value = variables[key]
      if (typeof value !== 'string') continue
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const patterns = [
        new RegExp(`\\$\\{${escaped}\\}`, 'g'),
        new RegExp(`\\$${escaped}(?![A-Za-z0-9_])`, 'g'),
        new RegExp(`\\$env:${escaped}(?![A-Za-z0-9_])`, 'gi'),
        new RegExp(`%${escaped}%`, 'gi')
      ]
      for (const rx of patterns) out = out.replace(rx, () => value)
    }
  }
  const replaceLeading = (rx: RegExp, value: string): void => {
    out = out.replace(rx, () => value)
  }
  replaceLeading(/^\$\{?PWD\}?(?=$|[\\/])/i, cwd || process.cwd())
  replaceLeading(/^\$env:PWD(?=$|[\\/])/i, cwd || process.cwd())
  replaceLeading(/^%CD%(?=$|[\\/])/i, cwd || process.cwd())
  replaceLeading(/^\$\{?OLDPWD\}?(?=$|[\\/])/i, parent)
  replaceLeading(/^\$env:OLDPWD(?=$|[\\/])/i, parent)
  replaceLeading(/^\$\{?HOME\}?(?=$|[\\/])/i, home)
  replaceLeading(/^\$env:HOME(?=$|[\\/])/i, home)
  replaceLeading(/^%USERPROFILE%(?=$|[\\/])/i, home)
  replaceLeading(/^\$env:USERPROFILE(?=$|[\\/])/i, home)
  if (out === '~' || out.startsWith('~/') || out.startsWith('~\\')) {
    out = path.join(home, out.slice(2))
  }
  return out
}

function collectVariableAssignments(segments: string[]): Record<string, string> {
  const vars: Record<string, string> = {}
  const isLiteral = (value: string): boolean => {
    if (!value) return true
    return !/\$\(|`|\$\{?[A-Za-z_]|%[A-Za-z_][A-Za-z0-9_]*%/.test(value)
  }
  for (const segment of segments) {
    const shRe =
      /(?:^|[;&|]\s*)(?:export\s+|set\s+)?([A-Za-z_][A-Za-z0-9_]*)=("([^"]*)"|'([^']*)'|([^\s;&|]+))/g
    let match: RegExpExecArray | null
    while ((match = shRe.exec(segment)) !== null) {
      const value = match[3] ?? match[4] ?? match[5] ?? ''
      if (isLiteral(value)) vars[match[1]] = value
      else delete vars[match[1]]
    }
    const psRe =
      /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s;&|]+))/g
    while ((match = psRe.exec(segment)) !== null) {
      const value = match[3] ?? match[4] ?? match[5] ?? ''
      if (isLiteral(value)) vars[match[1]] = value
      else delete vars[match[1]]
    }
  }
  return vars
}

function isWholeTreeResolved(resolved: string, cwd: string): boolean {
  let resolvedNorm: string
  try {
    resolvedNorm = normalizePath(resolved)
  } catch {
    resolvedNorm = normalizeFsPath(resolved)
  }
  const base = normalizeFsPath(cwd || process.cwd())
  let root = normalizeFsPath(path.parse(resolvedNorm).root)
  const home = normalizeFsPath(os.homedir())

  const canonicalResolved = safeCanonicalOrLexical(resolvedNorm)
  const canonicalRoot = safeCanonicalOrLexical(root)
  const canonicalHome = safeCanonicalOrLexical(home)
  const canonicalBase = safeCanonicalOrLexical(base)

  if (comparable(canonicalResolved) === comparable(canonicalRoot)) return true
  if (comparable(canonicalResolved) === comparable(canonicalHome)) return true
  if (comparable(canonicalResolved) === comparable(canonicalBase)) return true
  if (isAncestorOf(canonicalResolved, canonicalBase)) return true

  // Lexical fallback for paths that failed canonicalization.
  if (comparable(resolvedNorm) === comparable(root)) return true
  if (comparable(resolvedNorm) === comparable(home)) return true
  if (comparable(resolvedNorm) === comparable(base)) return true
  if (isAncestorOf(resolvedNorm, base)) return true
  return false
}

/**
 * True when the target means "everything": a bare glob (including `.*`), the
 * filesystem/drive root, the Home directory, the working root itself or any
 * ancestor of it. Variables, `$PWD`, `~user` and unresolved variables that could
 * hide the root are also treated as whole-tree. These are refused outright — no
 * rule and no grant can unlock them.
 */
function isWholeTreeTarget(
  rawTarget: string,
  cwd: string,
  variables?: Record<string, string>
): boolean {
  const cleanedRaw = stripQuotes(String(rawTarget || '').trim())
  if (!cleanedRaw) return false

  // Another user's home cannot be expanded safely: any bare `~user` (or its
  // direct contents) means deleting that Home tree.
  if (/^~[A-Za-z0-9._-]+(?=$|[\\/])/.test(cleanedRaw)) {
    const baseTilde = cleanedRaw
      .replace(/[\\/]+$/, '')
      .replace(/[\\/](?:\*+|\.\*|\*\.\*)$/, '')
    if (/^~[A-Za-z0-9._-]+$/.test(baseTilde)) return true
    return false
  }

  let cleaned = replaceKnownShellVars(cleanedRaw, cwd, variables)
  if (/^~[A-Za-z0-9._-]+(?=$|[\\/])/.test(cleaned)) {
    const baseTilde = cleaned
      .replace(/[\\/]+$/, '')
      .replace(/[\\/](?:\*+|\.\*|\*\.\*)$/, '')
    if (/^~[A-Za-z0-9._-]+$/.test(baseTilde)) return true
    return false
  }
  if (/^[A-Za-z]:$/.test(cleaned)) return true

  const withoutTrailingGlob = cleaned.replace(/[\\/](?:\*+|\.\*)$/, '').trim()
  if (
    /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|%[A-Za-z_][A-Za-z0-9_]*%)$/.test(
      withoutTrailingGlob
    )
  ) {
    return true
  }

  const segments = cleaned.split(/[\\/]+/).filter(Boolean)
  const lastSeg = segments[segments.length - 1] || ''
  const everythingSeg = /^(?:\*+|\*+\.\*+|\.\*|\*\.\*|\.\*[*?]*)$/.test(lastSeg)
  if (everythingSeg) {
    let dirPart = cleaned.slice(0, cleaned.length - lastSeg.length)
    const keepRoot =
      /^[a-zA-Z]:[\\/]$/.test(dirPart) ||
      dirPart === '/' ||
      dirPart === '\\' ||
      /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]$/.test(dirPart)
    if (!keepRoot) dirPart = dirPart.replace(/[\\/]+$/, '')
    dirPart = dirPart.replace(/(?:^|[\\/])\*+$/, '').replace(/[\\/]+$/, '')
    if (!dirPart || dirPart === '*' || dirPart === '**') dirPart = '.'
    let dirResolved: string
    try {
      dirResolved = path.isAbsolute(dirPart)
        ? normalizePath(dirPart)
        : normalizePath(path.resolve(cwd || process.cwd(), dirPart))
    } catch {
      dirResolved = path.isAbsolute(dirPart)
        ? normalizeFsPath(dirPart)
        : normalizeFsPath(path.resolve(cwd || process.cwd(), dirPart))
    }
    return isWholeTreeResolved(dirResolved, cwd)
  }

  let resolved: string
  try {
    if (path.isAbsolute(cleaned)) {
      resolved = normalizePath(cleaned)
    } else {
      resolved = normalizePath(path.resolve(cwd || process.cwd(), cleaned))
    }
  } catch {
    resolved = path.isAbsolute(cleaned)
      ? normalizeFsPath(cleaned)
      : normalizeFsPath(path.resolve(cwd || process.cwd(), cleaned))
  }
  return isWholeTreeResolved(resolved, cwd)
}

export interface CommandPolicyResult {
  /**
   * Policy the host should apply to this command:
   * - `allow`: runs silently;
   * - `ask`: the host pauses and asks the user before running;
   * - `deny`: refused outright (a `block` rule or a whole-tree delete).
   * When segments disagree, the strictest one wins (`deny` > `ask` > `allow`).
   */
  policy: 'allow' | 'ask' | 'deny'
  matchedRule?: TerminalRule
  blockedSegment?: string
  /** Scope key for "allow always" when the ask came from a baseline check. */
  grantScope?: string
  /** Reason shown in the approval card or in the refusal. */
  reason?: string
}

export interface CommandPolicyOptions {
  /** Working directory the command will run in (the active project root). */
  cwd?: string
  /**
   * Authorized roots for best-effort path checks inside the command. The policy
   * hook passes the effective perimeter roots; direct callers default to cwd.
   */
  allowedRoots?: string[]
  /** Selected shell (`cmd` gets extra quoting checks). */
  shell?: string
}

const POLICY_RANK: Record<CommandPolicyResult['policy'], number> = {
  allow: 0,
  ask: 1,
  deny: 2
}

function policyForAction(action: TerminalRule['action']): CommandPolicyResult['policy'] {
  if (action === 'allow') return 'allow'
  if (action === 'ask') return 'ask'
  return 'deny'
}

function validateTerminalRule(rule: unknown): TerminalRule {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new Error('Regra do terminal malformada.')
  }
  const record = rule as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id.trim() || record.id.length > 128) {
    throw new Error('Regra do terminal com id inválido.')
  }
  if (
    typeof record.pattern !== 'string' ||
    !record.pattern.trim() ||
    record.pattern.length > MAX_PATTERN_LENGTH
  ) {
    throw new Error('Regra do terminal com padrão inválido.')
  }
  if (record.action !== 'allow' && record.action !== 'ask' && record.action !== 'block') {
    throw new Error('Regra do terminal com ação inválida.')
  }
  if (typeof record.enabled !== 'boolean') {
    throw new Error('Regra do terminal sem enabled booleano.')
  }
  return rule as TerminalRule
}

/** Last match wins over the ordered rules. Compiled regexes are cached. */
function matchRules(
  text: string,
  rules: TerminalRule[]
): { policy: CommandPolicyResult['policy']; matchedRule: TerminalRule } | null {
  let decision: CommandPolicyResult['policy'] = 'allow'
  let matchedRule: TerminalRule | undefined
  for (const rule of rules) {
    const rx = getCachedRegex(rule.pattern)
    if (rx.test(text)) {
      decision = policyForAction(rule.action)
      matchedRule = rule
    }
  }
  return matchedRule ? { policy: decision, matchedRule } : null
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path'
])

function gitSubcommandInfo(args: string[]): { subcommand: string; subArgs: string[] } | null {
  let i = 0
  while (i < args.length) {
    const raw = stripQuotes(args[i])
    if (!raw) {
      i++
      continue
    }
    if (raw === '--') {
      i++
      continue
    }
    if (/^--(?:git-dir|work-tree|namespace|super-prefix|config-env|exec-path)=/i.test(raw)) {
      i++
      continue
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(raw) || /^-[Cc]$/.test(raw)) {
      i += 2
      continue
    }
    if (raw.startsWith('-')) {
      i++
      continue
    }
    return { subcommand: raw.toLowerCase(), subArgs: args.slice(i + 1).map(stripQuotes) }
  }
  return null
}

function isGitForcePushCommand(unwrapped: UnwrappedCommand): boolean {
  if (unwrapped.verb !== 'git') return false
  const info = gitSubcommandInfo(unwrapped.args)
  if (!info || info.subcommand !== 'push') return false
  for (const arg of info.subArgs) {
    const value = stripQuotes(arg)
    const lower = value.toLowerCase()
    if (
      lower === '--force' ||
      lower === '-f' ||
      lower === '--force-with-lease' ||
      lower.startsWith('--force-with-lease=') ||
      lower === '--force-if-includes' ||
      lower === '--mirror'
    ) {
      return true
    }
    if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(value)) return true
    if (!value.startsWith('-') && value.startsWith('+')) return true
  }
  return false
}

function buildRuleTexts(segment: string, unwrapped: UnwrappedCommand): string[] {
  const texts = new Set<string>()
  const normSegment = normalizeCommand(segment)
  if (normSegment) texts.add(normSegment)
  if (unwrapped.commandText) {
    const commandText = normalizeCommand(unwrapped.commandText)
    if (commandText) texts.add(commandText)
  }
  const canonicalParts = [unwrapped.verb, ...unwrapped.args].filter(
    (part) => typeof part === 'string' && part.length > 0
  )
  if (canonicalParts.length > 0) {
    const canonical = normalizeCommand(canonicalParts.join(' '))
    if (canonical) texts.add(canonical)
  }
  if (unwrapped.verb === 'git') {
    const info = gitSubcommandInfo(unwrapped.args)
    if (info) {
      const gitCanonical = normalizeCommand(['git', info.subcommand, ...info.subArgs].join(' '))
      if (gitCanonical) texts.add(gitCanonical)
    }
  }
  return [...texts]
}

function normalizePathToken(rawToken: string): { value: string; skip: boolean } {
  let value = String(rawToken || '').trim()
  if (!value) return { value: '', skip: true }
  const unquoted = stripQuotes(value)
  if (!unquoted) return { value: '', skip: true }
  if (/^--?[A-Za-z][A-Za-z0-9-]*=/.test(unquoted)) {
    const eq = unquoted.indexOf('=')
    const val = stripQuotes(unquoted.slice(eq + 1))
    return { value: val, skip: !val }
  }
  if (isFlagToken(unquoted)) return { value: '', skip: true }
  let result = unquoted
  if (/^(?:2>&1|>&\d|\d?>&\d)$/.test(result)) return { value: '', skip: true }
  result = result.replace(/^(?:\d?>>?|\d?<|&>>?)/, '')
  if (!result) return { value: '', skip: true }
  while (result.startsWith('(')) result = result.slice(1)
  while (result.endsWith(')')) result = result.slice(0, -1)
  result = stripQuotes(result)
  return { value: result, skip: !result }
}

function isPathLikeToken(value: string): boolean {
  if (!value) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) return false
  if (/^[^\\/\s]+@[^\\/\s]+:/.test(value)) return false
  if (/^~[^\\/]/.test(value)) return true
  if (value.startsWith('/')) return true
  if (value.startsWith('\\\\')) return true
  if (value.startsWith('\\')) return /[\\/]/.test(value.slice(1))
  if (/^[a-zA-Z]:/.test(value)) return true
  if (/^\.{1,2}([\\/]|$)/.test(value)) return true
  if (/[\\/]/.test(value)) return true
  if (value.split(/[\\/]/).includes('..')) return true
  return false
}

function isSensitiveSecretTarget(raw: string): boolean {
  const value = stripQuotes(String(raw || '').trim())
  if (!value) return false
  const normalized = value.replace(/\\/g, '/')
  const lowerPath = normalized.toLowerCase()
  const base = normalized.split('/').filter(Boolean).pop() || normalized
  const lowerBase = base.toLowerCase()

  if (/^\.env\.(example|sample|template)(\.[a-z0-9_-]+)?$/i.test(lowerBase)) return false
  if (/^\.env\.(example|sample|template)[*?].*$/i.test(lowerBase)) return false
  if (lowerBase.startsWith('.env')) {
    if (lowerBase === '.env') return true
    if (/^\.env[.*?]/.test(lowerBase)) return true
    if (/^\.env\.[a-z0-9_.-]+$/i.test(lowerBase)) return true
  }
  if (/(^|\/)\.ssh(\/|$)/.test(lowerPath) && !/\.pub$/i.test(lowerBase)) return true
  if (/(^|\/)\.aws\/credentials$/.test(lowerPath)) return true
  if (lowerPath.endsWith('/.docker/config.json')) return true
  if (
    /^(\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.pgpass|\.htpasswd|credentials|credentials\.json|\.envrc)$/i.test(
      lowerBase
    )
  ) {
    return true
  }
  if (/\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i.test(lowerBase)) return true
  if (/^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i.test(lowerBase)) {
    return !/\.pub$/i.test(lowerBase)
  }
  if (/^(id_rsa|id_dsa|id_ecdsa|id_ed25519)[*?]/i.test(lowerBase)) return true
  if (/^service[-_]?account.*\.json$/i.test(lowerBase)) return true
  if (/^secrets?\.(json|ya?ml|env|txt)$/i.test(lowerBase)) return true
  return false
}

function hasUnresolvedVariable(value: string): boolean {
  return /\$(?:\{[A-Za-z_]|[A-Za-z_])|%[A-Za-z_][A-Za-z0-9_]*%/.test(value)
}

function toScopeClass(value: string): string {
  const normalized = String(value || '').replace(/\\/g, '/')
  const folded = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  if (folded.length <= 160) return folded
  return `sha256:${hashText(folded)}`
}

function resolveScopeTarget(raw: string, cwd: string): string {
  const value = stripQuotes(String(raw || '').trim())
  if (!value) return ''
  if (/^~[^\\/]/.test(value)) return toScopeClass(`tilde:${value.toLowerCase()}`)
  try {
    const expanded = replaceKnownShellVars(value, cwd)
    const abs = path.isAbsolute(expanded) ? expanded : path.resolve(cwd || process.cwd(), expanded)
    return toScopeClass(safeCanonicalOrLexical(abs))
  } catch {
    return toScopeClass(value)
  }
}

function targetClassForScope(
  rawTargets: string[],
  cwd: string,
  variables: Record<string, string>
): string {
  if (!rawTargets || rawTargets.length === 0) return 'stdin'
  const classes = new Set<string>()
  for (const target of rawTargets) {
    const value = stripQuotes(String(target || '').trim())
    if (!value) continue
    const expanded = replaceKnownShellVars(value, cwd, variables)
    if (/^~[^\\/]/.test(expanded)) {
      classes.add(toScopeClass(`tilde:${expanded.toLowerCase()}`))
      continue
    }
    try {
      const abs = path.isAbsolute(expanded)
        ? normalizePath(expanded)
        : normalizePath(path.resolve(cwd || process.cwd(), expanded))
      classes.add(toScopeClass(safeCanonicalOrLexical(abs)))
    } catch {
      classes.add(toScopeClass(expanded))
    }
  }
  if (classes.size === 0) return 'stdin'
  const joined = [...classes].sort().join('|')
  if (joined.length <= 160) return joined
  return `sha256:${hashText(joined)}`
}

function extractSearchTargets(verb: string, args: string[]): string[] {
  const positionals: string[] = []
  let i = 0
  while (i < args.length) {
    const arg = stripQuotes(args[i])
    if (arg === '--') {
      positionals.push(...args.slice(i + 1).map(stripQuotes))
      break
    }
    if (verb === 'rg' || verb === 'grep' || verb === 'egrep' || verb === 'fgrep') {
      if (arg === '-e' || arg === '--regexp' || arg === '-f' || arg === '--file') {
        i += 2
        continue
      }
      if (arg.startsWith('--regexp=') || arg.startsWith('--file=')) {
        i++
        continue
      }
    }
    if (isFlagToken(arg)) {
      i++
      continue
    }
    positionals.push(arg)
    i++
  }
  return positionals.slice(1)
}

function isRecursiveSecretSearch(verb: string, args: string[], cwd: string): boolean {
  const searchVerbs = new Set(['grep', 'egrep', 'fgrep', 'rg', 'select-string', 'sls', 'findstr'])
  if (!searchVerbs.has(verb)) return false
  const cleaned = args.map((arg) => stripQuotes(arg))
  let recursive = false
  if (verb === 'rg') recursive = true
  if (verb === 'grep' || verb === 'egrep' || verb === 'fgrep') {
    for (const arg of cleaned) {
      if (arg === '--') break
      if (arg === '--recursive' || arg === '--dereference-recursive') recursive = true
      if (/^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(arg)) recursive = true
    }
  }
  if (verb === 'select-string' || verb === 'sls') {
    recursive = cleaned.some((arg) => arg.toLowerCase() === '-recurse' || arg.toLowerCase() === '-r')
  }
  if (verb === 'findstr') {
    recursive = cleaned.some((arg) => /^\/s$/i.test(arg))
  }
  if (!recursive) return false
  if (verb === 'select-string' || verb === 'sls' || verb === 'findstr') return true
  const targets = extractSearchTargets(verb, cleaned)
  if (targets.length === 0) return true
  return targets.some((target) => {
    if (!target) return false
    if (target === '.' || target === '..' || target === './' || target === '.\\' || target === '*') {
      return true
    }
    if (/[*?]/.test(target)) return true
    if (/[\\/]$/.test(target)) return true
    try {
      const abs = path.isAbsolute(target) ? target : path.resolve(cwd || process.cwd(), target)
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return true
    } catch {}
    return !/\.[a-zA-Z0-9]{1,8}$/.test(target)
  })
}

const INLINE_INTERPRETERS: Record<string, string[]> = {
  node: ['-e', '--eval', '-p', '--print'],
  bun: ['-e', '--eval', '-p', '--print'],
  deno: ['eval'],
  python: ['-c'],
  python3: ['-c'],
  py: ['-c'],
  perl: ['-e', '-E'],
  ruby: ['-e'],
  php: ['-r']
}

function detectInlineCode(verb: string, args: string[]): { code: string } | null {
  const flags = INLINE_INTERPRETERS[verb]
  if (!flags) return null
  for (let i = 0; i < args.length; i++) {
    const arg = stripQuotes(args[i])
    if (verb === 'deno' && arg === 'eval') {
      return { code: stripQuotes(args[i + 1] || '') || 'deno-eval' }
    }
    for (const flag of flags) {
      if (arg === flag) return { code: stripQuotes(args[i + 1] || '') }
      if (arg.startsWith(flag + '=')) {
        return { code: stripQuotes(arg.slice(flag.length + 1)) }
      }
      if (/^-[a-zA-Z]$/.test(flag) && arg.startsWith(flag) && arg.length > flag.length) {
        return { code: stripQuotes(arg.slice(flag.length)) }
      }
    }
  }
  return null
}

interface SecretAccessMatch {
  scopeClass: string
  reason: string
}

function detectSecretAccess(
  segment: string,
  unwrapped: UnwrappedCommand,
  cwd: string,
  variables: Record<string, string>
): SecretAccessMatch | null {
  const tokens = tokenizeSegment(segment)
  for (const rawToken of tokens) {
    const unquotedRaw = stripQuotes(String(rawToken || '').trim())
    if (!unquotedRaw) continue
    if (isAssignmentToken(unquotedRaw)) continue
    const normalized = normalizePathToken(rawToken)
    if (normalized.skip || !normalized.value) continue
    const rawValue = normalized.value
    const expanded = replaceKnownShellVars(rawValue, cwd, variables)
    if (isSensitiveSecretTarget(expanded)) {
      return {
        scopeClass: resolveScopeTarget(expanded, cwd),
        reason: `Lê ou manipula arquivo sensível (${rawValue}) (segredos)`
      }
    }
    if (
      READ_OR_TRANSFORM_VERBS.has(unwrapped.verb) &&
      hasUnresolvedVariable(expanded) &&
      /^(?:\$[A-Za-z_]|\$\{|%[A-Za-z_])/.test(expanded.trim())
    ) {
      return {
        scopeClass: toScopeClass(`var:${expanded}`),
        reason: `Lê caminho por variável não resolvida (${rawValue})`
      }
    }
  }
  if (isRecursiveSecretSearch(unwrapped.verb, unwrapped.args, cwd)) {
    return {
      scopeClass: toScopeClass(`recursive:${unwrapped.verb}`),
      reason: `Busca recursiva (${unwrapped.verb}) pode ler arquivos sensíveis (.env/credenciais)`
    }
  }
  return null
}

function findOutsidePathToken(
  segment: string,
  cwd: string,
  variables: Record<string, string>,
  canonicalRoots: string[]
): { token: string; target: string } | null {
  const tokens = tokenizeSegment(segment)
  for (const rawToken of tokens) {
    const unquotedRaw = stripQuotes(String(rawToken || '').trim())
    if (!unquotedRaw) continue
    if (isAssignmentToken(unquotedRaw)) continue
    const normalized = normalizePathToken(rawToken)
    if (normalized.skip || !normalized.value) continue
    const rawValue = normalized.value
    if (rawValue.includes('\0')) return { token: rawValue, target: rawValue }
    if (/^~[A-Za-z0-9._-]+(?=$|[\\/])/.test(rawValue)) {
      return { token: rawValue, target: `tilde:${rawValue}` }
    }
    const expanded = replaceKnownShellVars(rawValue, cwd, variables)
    if (!isPathLikeToken(expanded)) continue
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(expanded)) continue
    if (hasUnresolvedVariable(expanded)) {
      return { token: rawValue, target: `var:${expanded}` }
    }
    let candidateAbs: string
    try {
      candidateAbs = path.isAbsolute(expanded)
        ? expanded
        : path.resolve(cwd || process.cwd(), expanded)
    } catch {
      return { token: rawValue, target: expanded }
    }
    let canonical: string
    try {
      canonical = resolveCanonicalPath(candidateAbs)
    } catch {
      return { token: rawValue, target: candidateAbs }
    }
    let inside = false
    for (const root of canonicalRoots) {
      if (isInsideOrEqual(canonical, root)) {
        inside = true
        break
      }
    }
    if (!inside) return { token: rawValue, target: canonical }
  }
  return null
}

function extractCommandSubstitutions(segment: string): string[] {
  const found: string[] = []
  let i = 0
  let inSingle = false
  let inDouble = false
  while (i < segment.length) {
    const ch = segment[i]
    if (inSingle) {
      if (ch === "'") inSingle = false
      i++
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      i += 2
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      i++
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = true
      i++
      continue
    }
    if (ch === '$' && segment[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let innerSingle = false
      let innerDouble = false
      let content = ''
      while (j < segment.length && depth > 0) {
        const c = segment[j]
        if (innerSingle) {
          content += c
          if (c === "'") innerSingle = false
          j++
          continue
        }
        if (c === '\\' && j + 1 < segment.length) {
          content += c + segment[j + 1]
          j += 2
          continue
        }
        if (c === '"' && !innerSingle) {
          innerDouble = !innerDouble
          content += c
          j++
          continue
        }
        if (c === "'" && !innerDouble) {
          innerSingle = true
          content += c
          j++
          continue
        }
        if (c === '(') {
          depth++
          content += c
          j++
          continue
        }
        if (c === ')') {
          depth--
          if (depth === 0) {
            j++
            break
          }
          content += c
          j++
          continue
        }
        content += c
        j++
      }
      if (content.trim()) found.push(content.trim())
      i = j
      continue
    }
    if (process.platform !== 'win32' && ch === '`') {
      let j = i + 1
      let content = ''
      while (j < segment.length) {
        const c = segment[j]
        if (c === '\\' && j + 1 < segment.length) {
          content += segment[j + 1]
          j += 2
          continue
        }
        if (c === '`') break
        content += c
        j++
      }
      if (j < segment.length && content.trim()) found.push(content.trim())
      i = j + 1
      continue
    }
    i++
  }
  return found
}

function extractFindExecCommands(args: string[]): string[] {
  const commands: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = stripQuotes(args[i]).toLowerCase()
    if (arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir') {
      const cmdTokens: string[] = []
      let j = i + 1
      while (j < args.length) {
        const raw = stripQuotes(args[j])
        const term = raw.toLowerCase()
        if (term === ';' || term === '\\;' || term === '+' || term === '\\+') break
        cmdTokens.push(args[j])
        j++
      }
      if (cmdTokens.length > 0) commands.push(cmdTokens.join(' '))
      i = j
    }
  }
  return commands
}

function expandSegments(input: string[], depth: number, out: string[]): string[] {
  if (depth > MAX_DEPTH) return out
  for (const segment of input) {
    if (out.length >= MAX_SEGMENTS) break
    const trimmed = segment.trim()
    if (!trimmed) continue
    out.push(trimmed)
    for (const sub of extractCommandSubstitutions(trimmed)) {
      if (out.length >= MAX_SEGMENTS) break
      expandSegments(splitCommandSegments(sub), depth + 1, out)
    }
    const unwrapped = unwrapCommand(trimmed)
    if (unwrapped.nestedScripts && unwrapped.nestedScripts.length > 0) {
      for (const script of unwrapped.nestedScripts) {
        if (out.length >= MAX_SEGMENTS) break
        expandSegments(splitCommandSegments(script), depth + 1, out)
      }
    }
    if (unwrapped.verb === 'find') {
      for (const execCmd of extractFindExecCommands(unwrapped.args)) {
        if (out.length >= MAX_SEGMENTS) break
        expandSegments(splitCommandSegments(execCmd), depth + 1, out)
      }
    }
  }
  return out
}

function buildCanonicalRoots(allowedRoots: string[]): string[] {
  const roots: string[] = []
  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim()) continue
    try {
      roots.push(resolveCanonicalPath(root))
    } catch {
      try {
        roots.push(normalizePath(root))
      } catch {
        // fail closed: skip unresolvable root
      }
    }
  }
  return roots
}

interface EvalContext {
  cwd: string
  variables: Record<string, string>
  canonicalRoots: string[]
}

function ruleDecisionResult(
  decision: { policy: CommandPolicyResult['policy']; matchedRule: TerminalRule },
  segment: string,
  unwrapped: UnwrappedCommand
): CommandPolicyResult {
  const { policy, matchedRule } = decision
  const forcePush =
    policy === 'ask' && matchedRule.group === 'git' && isGitForcePushCommand(unwrapped)
  return {
    policy,
    matchedRule,
    blockedSegment: segment,
    ...(forcePush ? { grantScope: `${matchedRule.id}:force-push` } : {}),
    reason:
      policy === 'deny'
        ? `Regra '${matchedRule.pattern}' bloqueia este comando sem aprovação (segmento: ${segment})`
        : `Regra '${matchedRule.pattern}' (segmento: ${segment})`
  }
}

function evaluateSegment(
  segment: string,
  rules: TerminalRule[],
  ctx: EvalContext
): CommandPolicyResult {
  const unwrapped = unwrapCommand(segment)
  const verb = unwrapped.verb
  const args = unwrapped.args

  let isDeleteVerb = DELETE_VERBS.has(verb)
  let deleteTargets = args.filter((token) => !isFlagToken(token))
  let findDelete = false
  let findDeleteHasFilter = false
  if (verb === 'find' && args.some((arg) => stripQuotes(arg).toLowerCase() === '-delete')) {
    findDelete = true
    isDeleteVerb = true
    const firstOptionIndex = args.findIndex((arg) => {
      const cleaned = stripQuotes(arg)
      return cleaned.startsWith('-') && cleaned !== '-'
    })
    deleteTargets = (firstOptionIndex >= 0 ? args.slice(0, firstOptionIndex) : args).filter(
      (token) => !isFlagToken(token)
    )
    if (deleteTargets.length === 0) deleteTargets = ['.']
    findDeleteHasFilter = args.some((arg) => {
      const cleaned = stripQuotes(arg).toLowerCase()
      return [
        '-name',
        '-iname',
        '-path',
        '-ipath',
        '-regex',
        '-iregex',
        '-type',
        '-size',
        '-mtime',
        '-mmin',
        '-newer',
        '-user',
        '-perm',
        '-not',
        '-o'
      ].includes(cleaned)
    })
  }

  // 1. Whole-tree deletes are always refused, whatever the rules say.
  if (isDeleteVerb) {
    const wipeTarget =
      findDelete && findDeleteHasFilter
        ? undefined
        : deleteTargets.find((target) => isWholeTreeTarget(target, ctx.cwd, ctx.variables))
    if (wipeTarget) {
      return {
        policy: 'deny',
        blockedSegment: segment,
        reason: `Apaga tudo (${stripQuotes(wipeTarget)}) e está bloqueado por segurança`
      }
    }
  }

  // 2. User/preset rules, matched against the segment and its normalized forms.
  const texts = buildRuleTexts(segment, unwrapped)
  let ruleDecision: { policy: CommandPolicyResult['policy']; matchedRule: TerminalRule } | null = null
  for (const text of texts) {
    const decision = matchRules(text, rules)
    if (
      decision &&
      (!ruleDecision || POLICY_RANK[decision.policy] > POLICY_RANK[ruleDecision.policy])
    ) {
      ruleDecision = decision
    }
  }

  // 3. Opaque wrappers (EncodedCommand, -File, dynamic eval/iex): fail closed.
  if (unwrapped.opaque) {
    if (ruleDecision?.policy === 'deny') {
      return ruleDecisionResult(ruleDecision, segment, unwrapped)
    }
    return {
      policy: 'ask',
      blockedSegment: segment,
      grantScope: unwrapped.opaque.scope,
      reason: unwrapped.opaque.reason
    }
  }

  // 4. Inline interpreter code (`node -e`, `python -c`, ...) cannot be inspected.
  const inline = detectInlineCode(verb, args)
  if (inline) {
    if (ruleDecision?.policy === 'deny') {
      return ruleDecisionResult(ruleDecision, segment, unwrapped)
    }
    const code = inline.code || args.join(' ')
    return {
      policy: 'ask',
      blockedSegment: segment,
      grantScope: `inline-exec:${verb}:${hashText(code)}`,
      reason: `Executa código inline (${verb}) sem inspeção possível das regras.`
    }
  }

  if (ruleDecision) {
    return ruleDecisionResult(ruleDecision, segment, unwrapped)
  }

  // 5. Deleting a specific file or folder asks by default, scoped by verb and
  //    normalized target class so approving one target does not release others.
  if (isDeleteVerb) {
    const label = deleteTargets.map((target) => stripQuotes(target)).join(', ')
    if (findDelete) {
      const targetClass = targetClassForScope(deleteTargets, ctx.cwd, ctx.variables)
      const filterClass = hashText(
        args
          .filter((arg) => stripQuotes(arg).toLowerCase() !== '-delete')
          .map(stripQuotes)
          .join(' ')
      )
      return {
        policy: 'ask',
        blockedSegment: segment,
        grantScope: `delete:find:${targetClass}:${filterClass}`,
        reason: label ? `Exclui com find: ${label}` : 'Exclui a entrada do comando'
      }
    }
    const targetClass = targetClassForScope(deleteTargets, ctx.cwd, ctx.variables)
    return {
      policy: 'ask',
      blockedSegment: segment,
      grantScope: `delete:${verb}:${targetClass}`,
      reason: label ? `Exclui ${label}` : 'Exclui a entrada do comando'
    }
  }

  // 6. Sensitive files (.env, keys, credentials) and recursive searches that
  //    could read them.
  const secret = detectSecretAccess(segment, unwrapped, ctx.cwd, ctx.variables)
  if (secret) {
    return {
      policy: 'ask',
      blockedSegment: segment,
      grantScope: `read:env:${secret.scopeClass}`,
      reason: secret.reason
    }
  }

  // 7. Paths in the command that escape the authorized roots (best-effort).
  const outside = findOutsidePathToken(segment, ctx.cwd, ctx.variables, ctx.canonicalRoots)
  if (outside) {
    return {
      policy: 'ask',
      blockedSegment: segment,
      grantScope: `path:outside:${hashText(outside.target)}`,
      reason: `Acessa caminho fora do perímetro autorizado (${outside.token})`
    }
  }

  return { policy: 'allow' }
}

function extractHostFromArgs(args: string[]): string {
  for (const token of args) {
    const value = stripQuotes(token)
    if (/^https?:\/\//i.test(value)) {
      try {
        return new URL(value).host.toLowerCase()
      } catch {
        return 'unknown'
      }
    }
  }
  return 'unknown'
}

/**
 * `curl ... | sh` / `iwr ... | iex` runs remote code: ask even though neither
 * segment looks dangerous on its own.
 */
function detectRemoteExecPipeline(
  segments: string[]
): CommandPolicyResult | null {
  if (segments.length < 2) return null
  const lastSegment = segments[segments.length - 1]
  const last = unwrapCommand(lastSegment)
  if (!SHELL_VERBS.has(last.verb)) return null
  const hasScriptArgument = last.args.some((argument) => {
    const cleaned = stripQuotes(argument)
    if (!cleaned || cleaned === '-' || cleaned === '--') return false
    if (isFlagToken(cleaned)) return false
    return true
  })
  if (hasScriptArgument) return null
  const downloaders = segments
    .slice(0, -1)
    .map((segment) => unwrapCommand(segment))
    .filter((unwrapped) => DOWNLOADER_VERBS.has(unwrapped.verb))
  if (downloaders.length === 0) return null
  const hosts = downloaders
    .map((downloader) => extractHostFromArgs(downloader.args))
    .filter((host) => host !== 'unknown')
  const hostKey = hosts.length > 0 ? hosts.join('+') : 'unknown'
  const classKey = toScopeClass(
    `${downloaders.map((downloader) => downloader.verb).join('+')}:${hostKey}:${last.verb}`
  )
  return {
    policy: 'ask',
    blockedSegment: lastSegment,
    grantScope: `remote-exec:pipe:${classKey}`,
    reason: 'Baixa e executa código remoto (pipe para o shell)'
  }
}

function extractUrlBasename(args: string[]): string | null {
  for (const token of args) {
    const value = stripQuotes(token)
    if (!/^https?:\/\//i.test(value)) continue
    try {
      const base = new URL(value).pathname.split('/').filter(Boolean).pop()
      if (base) {
        try {
          return decodeURIComponent(base)
        } catch {
          return base
        }
      }
    } catch {
      continue
    }
  }
  return null
}

function addDownloadedPath(
  results: string[],
  raw: string,
  cwd: string,
  variables: Record<string, string>
): void {
  const value = stripQuotes(raw)
  if (!value || value === '-' || value === '/dev/null' || value.toLowerCase() === 'nul') return
  const expanded = replaceKnownShellVars(value, cwd, variables)
  try {
    const abs = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded)
    results.push(normalizePath(abs))
  } catch {
    try {
      results.push(normalizeFsPath(expanded))
    } catch {
      // ignore invalid path
    }
  }
}

function extractDownloadedFiles(
  segment: string,
  unwrapped: UnwrappedCommand,
  cwd: string,
  variables: Record<string, string>
): string[] {
  const results: string[] = []
  if (!DOWNLOADER_VERBS.has(unwrapped.verb)) return results
  const args = unwrapped.args
  if (unwrapped.verb === 'wget') {
    let explicitOut: string | null = null
    for (let i = 0; i < args.length; i++) {
      const arg = stripQuotes(args[i])
      const lower = arg.toLowerCase()
      if (arg === '-O' || arg === '--output-document') {
        explicitOut = args[i + 1] ? stripQuotes(args[i + 1]) : null
        i++
        continue
      }
      if (lower.startsWith('--output-document=')) {
        explicitOut = arg.slice(arg.indexOf('=') + 1)
        continue
      }
      if (/^-O.+/.test(arg)) {
        explicitOut = arg.slice(2)
      }
    }
    if (explicitOut) addDownloadedPath(results, explicitOut, cwd, variables)
    else {
      const base = extractUrlBasename(args)
      if (base) addDownloadedPath(results, base, cwd, variables)
    }
  } else if (unwrapped.verb === 'curl') {
    for (let i = 0; i < args.length; i++) {
      const arg = stripQuotes(args[i])
      const lower = arg.toLowerCase()
      if (arg === '-o' || arg === '--output') {
        if (args[i + 1]) addDownloadedPath(results, args[i + 1], cwd, variables)
        i++
        continue
      }
      if (lower.startsWith('--output=')) {
        addDownloadedPath(results, arg.slice(arg.indexOf('=') + 1), cwd, variables)
        continue
      }
      if (/^-o.+/.test(arg)) {
        addDownloadedPath(results, arg.slice(2), cwd, variables)
        continue
      }
      if (arg === '-O' || arg === '--remote-name') {
        const base = extractUrlBasename(args)
        if (base) addDownloadedPath(results, base, cwd, variables)
      }
    }
  } else {
    for (let i = 0; i < args.length; i++) {
      const arg = stripQuotes(args[i])
      const lower = arg.toLowerCase()
      if (lower === '-outfile' || lower === '-output' || lower === '-destination') {
        if (args[i + 1]) addDownloadedPath(results, args[i + 1], cwd, variables)
        i++
        continue
      }
      if (lower.startsWith('-outfile=')) {
        addDownloadedPath(results, arg.slice(arg.indexOf('=') + 1), cwd, variables)
      }
    }
  }
  const tokens = tokenizeSegment(segment)
  for (let i = 0; i < tokens.length; i++) {
    const token = stripQuotes(tokens[i])
    if (token === '>' || token === '>>' || /^\d?>$/.test(token) || /^\d?>>$/.test(token)) {
      if (tokens[i + 1]) {
        addDownloadedPath(results, tokens[i + 1], cwd, variables)
        i++
      }
      continue
    }
    const attached = token.match(/^(?:\d?>>?)(.+)$/)
    if (attached && attached[1]) addDownloadedPath(results, attached[1], cwd, variables)
  }
  return results
}

function resolveExecTarget(
  raw: string,
  cwd: string,
  variables: Record<string, string>
): string | null {
  const value = stripQuotes(String(raw || '').trim())
  if (!value || value === '-' || value.startsWith('-')) return null
  const expanded = replaceKnownShellVars(value, cwd, variables)
  if (!expanded || hasUnresolvedVariable(expanded)) return null
  try {
    const abs = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded)
    return normalizePath(abs)
  } catch {
    return null
  }
}

function findExecutionTargets(
  segment: string,
  unwrapped: UnwrappedCommand,
  cwd: string,
  variables: Record<string, string>
): string[] {
  const targets: string[] = []
  const add = (raw: string | undefined): void => {
    if (!raw) return
    const resolved = resolveExecTarget(raw, cwd, variables)
    if (resolved) targets.push(resolved)
  }
  const interpreterVerbs = new Set([
    ...SHELL_COMMANDS,
    'cmd',
    'powershell',
    'pwsh',
    'node',
    'python',
    'python3',
    'py',
    'perl',
    'ruby',
    'php',
    'deno',
    'bun',
    'source',
    '.'
  ])
  if (unwrapped.verbToken) {
    const verbToken = stripQuotes(unwrapped.verbToken)
    if (verbToken && !interpreterVerbs.has(unwrapped.verb)) {
      const looksLikePath =
        /[\\/]/.test(verbToken) ||
        verbToken.startsWith('.') ||
        /\.(?:exe|cmd|bat|com|ps1|sh|js|cjs|mjs|py)$/i.test(verbToken)
      if (looksLikePath) add(verbToken)
    }
  }
  if (!interpreterVerbs.has(unwrapped.verb)) return targets
  if (unwrapped.verb === 'powershell' || unwrapped.verb === 'pwsh') {
    const tokens = tokenizeSegment(segment).map(stripQuotes)
    for (let i = 0; i < tokens.length; i++) {
      const lower = tokens[i].toLowerCase()
      if (lower === '-file' || lower === '-f') {
        add(tokens[i + 1])
        break
      }
    }
    return targets
  }
  if (unwrapped.verb === 'cmd') {
    const tokens = tokenizeSegment(segment).map(stripQuotes)
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].toLowerCase() === '/c' || tokens[i].toLowerCase() === '/k') {
        if (tokens[i + 1]) add(tokens[i + 1])
        break
      }
    }
    return targets
  }
  const args = unwrapped.args.map(stripQuotes)
  if (unwrapped.verb === 'node' || unwrapped.verb === 'bun') {
    if (args.some((arg) => ['-e', '--eval', '-p', '--print'].some((flag) => arg === flag || arg.startsWith(flag + '=')))) {
      return targets
    }
  }
  for (const arg of args) {
    const cleaned = stripQuotes(arg)
    if (!cleaned || cleaned.startsWith('-') || cleaned === '-' || cleaned === '--') continue
    add(cleaned)
    break
  }
  return targets
}

function pathCompareKey(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function detectDownloadThenExec(
  segments: string[],
  cwd: string,
  variables: Record<string, string>
): CommandPolicyResult | null {
  const downloaded = new Map<string, string>()
  for (const segment of segments) {
    const unwrapped = unwrapCommand(segment)
    const produced = extractDownloadedFiles(segment, unwrapped, cwd, variables)
    for (const file of produced) {
      try {
        downloaded.set(pathCompareKey(file), file)
      } catch {
        // ignore invalid key
      }
    }
    if (downloaded.size === 0) continue
    const execTargets = findExecutionTargets(segment, unwrapped, cwd, variables)
    for (const target of execTargets) {
      const key = pathCompareKey(target)
      if (downloaded.has(key)) {
        return {
          policy: 'ask',
          blockedSegment: segment,
          grantScope: `remote-exec:file:${toScopeClass(target)}`,
          reason: 'Baixa e executa código remoto (arquivo baixado).'
        }
      }
    }
  }
  return null
}

function isAmbiguousCmdQuoting(command: string): boolean {
  const quoteCount = (command.match(/"/g) || []).length
  if (quoteCount === 0) return false
  if (quoteCount > 2) return true
  if (/[&|<>^]/.test(command)) return true
  return false
}

/**
 * Evaluates a command and returns the policy for the host gate
 * (`permission.policyTool`). Rules are the domain of this extension; pausing,
 * showing the card and remembering "allow always" are the host's job, so this
 * function never executes or grants anything. Any internal failure fails closed
 * with `deny`.
 */
function evaluateCommandPolicy(
  command: string,
  state: MomAiCodeStorageState,
  options?: CommandPolicyOptions
): CommandPolicyResult {
  try {
    if (typeof command !== 'string') {
      return { policy: 'deny', reason: 'Comando inválido para avaliação de política.' }
    }
    if (command.length > MAX_COMMAND_LENGTH) {
      return {
        policy: 'ask',
        blockedSegment: command.slice(0, 120) + '...',
        grantScope: `command:too-long:${hashText(command)}`,
        reason: `Comando excede o limite seguro de análise (${MAX_COMMAND_LENGTH} caracteres).`
      }
    }
    const rawRules = state && Array.isArray(state.terminalRules) ? state.terminalRules : []
    const enabledRules: TerminalRule[] = []
    for (const rawRule of rawRules) {
      const rule = validateTerminalRule(rawRule)
      if (rule.enabled) enabledRules.push(rule)
    }
    if (enabledRules.length > MAX_RULES) {
      return {
        policy: 'deny',
        reason: `Limite de regras habilitadas excedido (${MAX_RULES}); revise as regras do terminal.`
      }
    }

    const cwd = options?.cwd || process.cwd()
    const topSegments = splitCommandSegments(command)
    const segments = expandSegments(topSegments, 0, [])
    const variables = collectVariableAssignments(segments)
    const allowedRootList =
      options?.allowedRoots !== undefined ? options.allowedRoots : [cwd]
    const canonicalRoots = buildCanonicalRoots(
      Array.isArray(allowedRootList) ? allowedRootList : [cwd]
    )
    const ctx: EvalContext = { cwd, variables, canonicalRoots }

    let result: CommandPolicyResult = { policy: 'allow' }
    for (const segment of segments) {
      const segmentResult = evaluateSegment(segment, enabledRules, ctx)
      if (
        segmentResult.policy !== 'allow' &&
        POLICY_RANK[segmentResult.policy] > POLICY_RANK[result.policy]
      ) {
        result = segmentResult
      }
    }

    if (POLICY_RANK[result.policy] < POLICY_RANK.ask) {
      const remoteExec = detectRemoteExecPipeline(segments)
      if (remoteExec) result = remoteExec
    }
    if (POLICY_RANK[result.policy] < POLICY_RANK.ask) {
      const remoteFile = detectDownloadThenExec(segments, cwd, variables)
      if (remoteFile) result = remoteFile
    }
    if (
      POLICY_RANK[result.policy] < POLICY_RANK.ask &&
      options?.shell === 'cmd' &&
      isAmbiguousCmdQuoting(command)
    ) {
      result = {
        policy: 'ask',
        grantScope: `shell:cmd-quotes:${hashText(command)}`,
        reason: 'Aspas combinadas com operadores em cmd.exe exigem confirmação (interpretação incerta).'
      }
    }

    return result
  } catch (err: unknown) {
    const message =
      err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message)
        : String(err)
    return {
      policy: 'deny',
      reason: `Não foi possível avaliar o comando com segurança: ${message}`
    }
  }
}

module.exports = {
  patternToRegex,
  splitCommandSegments,
  normalizeCommand,
  tokenizeSegment,
  unwrapCommand,
  isWholeTreeTarget,
  evaluateCommandPolicy
}
