const { spawn } = require('node:child_process')
const os = require('node:os')
import type { MomAiCodeSettings } from './types.ts'
const { resolveWindowsPowerShell, buildShellInvocation } = require('./shell.ts')
const {
  killTree: killProcessTreeShared,
  killTreeAsync: killProcessTreeSharedAsync,
  isAlive,
  identityTolerance
} = require('./process-tree.cjs')

export interface ProcessRunResult {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  cwd: string
  timedOut: boolean
  /** Shell actually used for the command (powershell, cmd or bash). */
  shell: string
  /** Signal that terminated the process, when it was killed by a signal. */
  signal?: string | null
  /** Set when the command outlived its timeout and was kept running. */
  background?: { id: string; pid: number; file: string }
}

const MAX_OUTPUT_BYTES = 64 * 1024 // 64 KB

/**
 * Port names the host app owns. The host exports them into every child, so a
 * project script that reads `PORT` (a common convention for dev servers) would
 * bind the MomAI core port and make the app refuse to boot. They never reach
 * user commands: a project that wants a port must ask for one explicitly.
 */
const HOST_PORT_ENV_KEYS = new Set([
  'PORT',
  'MOMAI_API_PORT',
  'MOMAI_NODE_CORE_PORT',
  'MOMAI_SERVER_PORT',
  'MOMAI_PYTHON_SIDECAR_PORT'
])

/** Child environment for a user command: host port names removed, shell fixed. */
function buildRunEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || HOST_PORT_ENV_KEYS.has(key)) continue
    env[key] = value
  }

  env.PAGER = 'cat'
  if (process.platform === 'win32') {
    env.PATHEXT =
      base.PATHEXT || '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'
    env.SystemRoot = base.SystemRoot || base.WINDIR || 'C:\\Windows'
    env.SystemDrive = base.SystemDrive || 'C:'
    env.COMSPEC = base.COMSPEC || 'C:\\Windows\\System32\\cmd.exe'
  }

  return env
}

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80
}

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  let index = buf.length - 1
  while (index >= 0 && isUtf8Continuation(buf[index])) index -= 1
  if (index < 0) return buf.subarray(0, 0)
  const lead = buf[index]
  let expected = 1
  if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else if (lead < 0x80) expected = 1
  else return buf.subarray(0, 0)
  if (index + expected > buf.length) return buf.subarray(0, index)
  return buf
}

function sliceValidHead(buf: Buffer, maxBytes: number): Buffer {
  let end = Math.max(0, Math.min(buf.length, Math.floor(maxBytes)))
  while (end > 0 && end < buf.length && isUtf8Continuation(buf[end])) end -= 1
  return trimIncompleteTrailingUtf8(buf.subarray(0, end))
}

function sliceValidTail(buf: Buffer, maxBytes: number): Buffer {
  let start = Math.max(0, buf.length - Math.max(0, Math.floor(maxBytes)))
  while (start < buf.length && isUtf8Continuation(buf[start])) start += 1
  return buf.subarray(start)
}

function decodeUtf8Head(buf: Buffer): string {
  return trimIncompleteTrailingUtf8(buf).toString('utf-8')
}

function decodeUtf8Tail(buf: Buffer): string {
  let start = 0
  while (start < buf.length && isUtf8Continuation(buf[start])) start += 1
  return buf.subarray(start).toString('utf-8')
}

function normalizeMaxBytes(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.max(1, Math.floor(value))
}

/**
 * Keeps the beginning and the end of a long output: errors usually land at the
 * tail, while the head carries the command's context. Cuts respect UTF-8
 * character boundaries and the result never splits a multibyte sequence.
 */
function truncateOutput(output: string, maxBytes: number = MAX_OUTPUT_BYTES): string {
  const text = typeof output === 'string' ? output : String(output ?? '')
  const limit = normalizeMaxBytes(maxBytes, MAX_OUTPUT_BYTES)
  const buf = Buffer.from(text, 'utf-8')
  if (buf.length <= limit) return text

  let keepBytes = limit
  let marker = ''
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const omittedGuess = Math.max(0, buf.length - keepBytes)
    marker = `\n\n[... saída truncada: ${omittedGuess} bytes omitidos no meio ...]\n\n`
    const markerBytes = Buffer.byteLength(marker, 'utf-8')
    keepBytes = Math.max(0, limit - markerBytes)
  }

  if (keepBytes <= 0) {
    return sliceValidHead(buf, limit).toString('utf-8')
  }

  const headBytes = Math.floor(keepBytes * 0.6)
  const tailBytes = keepBytes - headBytes
  const headBuf = sliceValidHead(buf, headBytes)
  const tailBuf = sliceValidTail(buf, tailBytes)
  const omitted = Math.max(0, buf.length - headBuf.length - tailBuf.length)
  marker = `\n\n[... saída truncada: ${omitted} bytes omitidos no meio ...]\n\n`
  return `${decodeUtf8Head(headBuf)}${marker}${decodeUtf8Tail(tailBuf)}`
}

/**
 * Bounded in-memory capture: keeps head and tail buffers with a hard byte cap,
 * so a chatty command can never grow memory without bound while it runs.
 */
class BoundedCapture {
  private readonly maxBytes: number
  private readonly contentBudget: number
  private readonly headLimit: number
  private readonly tailLimit: number
  private full: Buffer = Buffer.alloc(0)
  private overflow = false
  private head: Buffer = Buffer.alloc(0)
  private tail: Buffer = Buffer.alloc(0)
  private totalBytes = 0

  constructor(maxBytes: number = MAX_OUTPUT_BYTES) {
    this.maxBytes = normalizeMaxBytes(maxBytes, MAX_OUTPUT_BYTES)
    const markerBudget = Math.min(160, Math.max(0, Math.floor(this.maxBytes / 3)))
    this.contentBudget = Math.max(0, this.maxBytes - markerBudget)
    this.headLimit = Math.floor(this.contentBudget * 0.6)
    this.tailLimit = this.contentBudget - this.headLimit
  }

  push(chunk: Buffer | string): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf-8')
    if (buf.length === 0) return
    this.totalBytes += buf.length
    if (!this.overflow) {
      if (this.full.length + buf.length <= this.maxBytes) {
        this.full = Buffer.concat([this.full, buf])
        return
      }
      const all = Buffer.concat([this.full, buf])
      this.full = Buffer.alloc(0)
      this.overflow = true
      this.head = Buffer.from(all.subarray(0, this.headLimit))
      this.tail = Buffer.from(all.subarray(Math.max(0, all.length - this.tailLimit)))
      return
    }
    if (this.tailLimit <= 0) {
      this.tail = Buffer.alloc(0)
      return
    }
    const combined = Buffer.concat([this.tail, buf])
    if (combined.length <= this.tailLimit) {
      this.tail = combined
    } else {
      this.tail = Buffer.from(combined.subarray(combined.length - this.tailLimit))
    }
  }

  toString(): string {
    if (!this.overflow) return decodeUtf8Head(this.full)
    const headBuf = sliceValidHead(this.head, this.head.length)
    const tailBuf = sliceValidTail(this.tail, this.tail.length)
    const head = decodeUtf8Head(headBuf)
    const tail = decodeUtf8Tail(tailBuf)
    const omitted = Math.max(0, this.totalBytes - headBuf.length - tailBuf.length)
    if (omitted <= 0) return `${head}${tail}`
    return `${head}\n\n[... saída truncada: ${omitted} bytes omitidos no meio ...]\n\n${tail}`
  }
}

/** Kills the process and its tree; returns whether a confirmed kill happened. */
function killProcessTree(
  pid: number,
  remembered?: any[],
  preloadedPairs?: Array<{ pid: number; ppid: number }>,
  options?: Record<string, any>
): boolean {
  const result = killProcessTreeShared(pid, remembered, preloadedPairs, options || {})
  return Boolean(result && result.killed > 0 && result.ok)
}

interface ActiveForeground {
  pid: number
  identity: { pid: number; createdAt: number; executable?: string; toleranceMs?: number }
}

const activeForegroundPids = new Map<number, ActiveForeground>()

function killActiveForegroundProcesses(
  preloadedPairs?: Array<{ pid: number; ppid: number }>
): number {
  let killed = 0
  for (const [pid, active] of [...activeForegroundPids.entries()]) {
    activeForegroundPids.delete(pid)
    const result = killProcessTreeShared(pid, [], preloadedPairs, {
      rootIdentity: active.identity,
      graceful: false,
      force: true
    })
    if (result && result.killed > 0) killed += 1
  }
  return killed
}

function signalToExitCode(signal: string | null | undefined): number {
  if (!signal) return 0
  const signals = (os.constants as any)?.signals
  const number = signals && typeof signals[signal] === 'number' ? signals[signal] : 0
  return number > 0 ? 128 + number : 1
}

/**
 * Runs a command and waits for it to finish. When it outlives `timeoutMs` the
 * process is not killed: it is adopted as a background process, its output keeps
 * streaming to a file and the caller gets the id back. That is what keeps the
 * chat responsive around dev servers and watchers.
 */
async function runProcess(
  command: string,
  cwd: string,
  options?: {
    timeoutMs?: number
    shellPreference?: MomAiCodeSettings['shell']
    threadId?: string
    /** Set to false to kill the process on timeout instead of adopting it. */
    promoteOnTimeout?: boolean
  }
): Promise<ProcessRunResult> {
  const timeoutMs = options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 30000
  const { executable, args, name: shellName } = buildShellInvocation(
    command,
    options?.shellPreference || 'powershell'
  )
  const promoteOnTimeout = options?.promoteOnTimeout !== false

  const startTime = Date.now()
  const childIdentity = {
    pid: 0,
    createdAt: startTime,
    executable,
    toleranceMs: identityTolerance()
  }

  return new Promise<ProcessRunResult>((resolve) => {
    let child: any
    let settled = false
    let promoted = false
    let timedOut = false
    let foregroundId: string | null = null
    let timer: NodeJS.Timeout | null = null
    let drainTimer: NodeJS.Timeout | null = null
    let killDeadline: NodeJS.Timeout | null = null
    let exitInfo: { code: number | null; signal: string | null } | null = null
    let killPromise: Promise<any> | null = null

    const runEnv = buildRunEnv(process.env)

    const cleanupTracking = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (drainTimer) {
        clearTimeout(drainTimer)
        drainTimer = null
      }
      if (killDeadline) {
        clearTimeout(killDeadline)
        killDeadline = null
      }
      if (child?.pid) activeForegroundPids.delete(child.pid)
      if (foregroundId) {
        const id = foregroundId
        foregroundId = null
        try {
          require('./processes.ts').unregisterForegroundProcess(id)
        } catch {
          /* tracking cleanup is best-effort */
        }
      }
    }

    const finish = (result: ProcessRunResult): void => {
      if (settled) return
      settled = true
      cleanupTracking()
      resolve(result)
    }

    try {
      child = spawn(executable, args, {
        cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: runEnv
      })
    } catch (err: any) {
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: `Erro ao iniciar processo: ${err?.message || err}`,
        durationMs: Date.now() - startTime,
        cwd,
        timedOut: false,
        signal: null,
        shell: shellName
      })
      return
    }

    if (child?.pid) {
      childIdentity.pid = child.pid
      activeForegroundPids.set(child.pid, { pid: child.pid, identity: childIdentity })
      try {
        const { registerForegroundProcess } = require('./processes.ts')
        foregroundId = registerForegroundProcess({
          pid: child.pid,
          command,
          cwd,
          threadId: options?.threadId,
          identity: childIdentity
        })
      } catch {
        foregroundId = null
      }
    }

    const stdoutCapture = new BoundedCapture(MAX_OUTPUT_BYTES)
    const stderrCapture = new BoundedCapture(MAX_OUTPUT_BYTES)

    if (child.stdout) {
      child.stdout.on('data', (chunk: Buffer) => {
        if (promoted) return
        stdoutCapture.push(chunk)
      })
      child.stdout.on('error', () => {})
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        if (promoted) return
        stderrCapture.push(chunk)
      })
      child.stderr.on('error', () => {})
    }

    const buildResult = (
      code: number | null,
      signal: string | null,
      wasTimedOut: boolean,
      extraStderr?: string
    ): ProcessRunResult => {
      const stderrText = stderrCapture.toString() + (extraStderr || '')
      const exitCode =
        code !== null && code !== undefined
          ? code
          : signal
            ? signalToExitCode(signal)
            : wasTimedOut
              ? 1
              : 1
      return {
        exitCode,
        stdout: stdoutCapture.toString(),
        stderr: extraStderr ? truncateOutput(stderrText) : stderrText,
        durationMs: Date.now() - startTime,
        cwd,
        timedOut: wasTimedOut,
        signal: signal || null,
        shell: shellName
      }
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (promoted || settled) return

        if (promoteOnTimeout && child.pid && isAlive(child.pid)) {
          timedOut = true
          const collected = stdoutCapture.toString() + stderrCapture.toString()
          let adopted: any = null
          promoted = true
          try {
            const { adoptRunningProcess } = require('./processes.ts')
            adopted = adoptRunningProcess({
              child,
              command,
              cwd,
              threadId: options?.threadId,
              collected,
              startedAt: startTime,
              executable
            })
          } catch {
            promoted = false
            adopted = null
          }
          if (adopted) {
            const stdout = stdoutCapture.toString()
            const stderr = stderrCapture.toString()
            finish({
              exitCode: 0,
              stdout,
              stderr,
              durationMs: Date.now() - startTime,
              cwd,
              timedOut: true,
              signal: null,
              shell: shellName,
              background: adopted
            })
            return
          }
        }

        timedOut = true
        if (child.pid) {
          killPromise = killProcessTreeSharedAsync(child.pid, [], undefined, {
            rootIdentity: childIdentity,
            graceful: false,
            force: true
          }).catch(() => null)
        }
        killDeadline = setTimeout(() => {
          if (settled) return
          try {
            child.stdout?.destroy()
            child.stderr?.destroy()
          } catch {
            /* streams already closed */
          }
          const code = exitInfo ? exitInfo.code : null
          const signal = exitInfo ? exitInfo.signal : null
          finish(buildResult(code, signal, true))
        }, 1500)
      }, timeoutMs)
    }

    child.on('exit', (code: number | null, signal: string | null) => {
      exitInfo = { code, signal }
      if (promoted || settled) return
      if (drainTimer) return
      // A grandchild that inherited the pipes can keep them open after this
      // shell exits; give the pipes a short grace, then close them ourselves.
      drainTimer = setTimeout(() => {
        drainTimer = null
        if (settled || promoted) return
        try {
          child.stdout?.destroy()
          child.stderr?.destroy()
        } catch {
          /* streams already closed */
        }
        const current = exitInfo || { code, signal }
        finish(buildResult(current.code, current.signal, timedOut))
      }, 120)
    })

    child.on('close', (code: number | null, signal: string | null) => {
      if (promoted || settled) return
      const current = exitInfo || { code, signal }
      finish(buildResult(current.code ?? code, current.signal ?? signal, timedOut))
    })

    child.on('error', (err: any) => {
      if (promoted || settled) return
      finish(
        buildResult(null, null, timedOut, `\nErro do processo: ${err?.message || err}`)
      )
    })

    // Avoid an unhandled rejection if the async kill finishes after settlement.
    if (killPromise) killPromise.catch(() => null)
  })
}

module.exports = {
  MAX_OUTPUT_BYTES,
  truncateOutput,
  killProcessTree,
  killActiveForegroundProcesses,
  resolveWindowsPowerShell,
  buildRunEnv,
  runProcess,
  signalToExitCode
}
