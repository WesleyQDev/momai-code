import { describe, it, expect, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-runner-'))
const previousStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
process.env.MOMAI_EXTENSION_STORAGE_DIR = storageDir

const {
  MAX_OUTPUT_BYTES,
  truncateOutput,
  resolveWindowsPowerShell,
  buildRunEnv,
  runProcess,
  signalToExitCode
} = require('../core/process-runner.ts')
const { getProcess, stopProcessAsync, clearRegistryForTests } = require('../core/processes.ts')

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 50
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await wait(intervalMs)
  }
  return Boolean(await predicate())
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === 'EPERM'
  }
}

async function killPidForce(pid: number): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0 || !alive(pid)) return
  try {
    if (process.platform === 'win32') {
      const { spawn } = require('node:child_process')
      const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      await new Promise((resolve) => child.once('close', resolve))
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        process.kill(pid, 'SIGKILL')
      }
    }
  } catch {
    /* already dead */
  }
}

afterAll(async () => {
  try {
    const stored = require('../core/processes.ts')
    for (const entry of stored.listProcesses({ includeEnded: false, includeForeground: true })) {
      await stopProcessAsync(entry.id, { graceful: false, force: true })
    }
  } catch {
    /* best effort */
  }
  try {
    clearRegistryForTests()
  } catch {
    /* ignore */
  }
  if (previousStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
  else process.env.MOMAI_EXTENSION_STORAGE_DIR = previousStorageDir
  try {
    fs.rmSync(storageDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('truncateOutput', () => {
  it('returns short output untouched', () => {
    expect(truncateOutput('hello', 100)).toBe('hello')
    expect(truncateOutput('hello', 0)).toBe('hello')
    expect(truncateOutput('hello', Number.NaN)).toBe('hello')
  })

  it('keeps the head and the tail, marking the omitted middle', () => {
    const head = 'HEAD-'.repeat(50)
    const middle = 'M'.repeat(5000)
    const tail = '-TAIL'.repeat(50)
    const result = truncateOutput(`${head}${middle}${tail}`, 400)

    expect(result.startsWith('HEAD-')).toBe(true)
    expect(result.endsWith('-TAIL')).toBe(true)
    expect(result).toContain('bytes omitidos no meio')
    expect(Buffer.byteLength(result, 'utf-8')).toBeLessThanOrEqual(420)
  })

  it('never splits a multibyte UTF-8 character at head or tail cuts', () => {
    const text = `${'é'.repeat(2000)}-TAIL`
    const result = truncateOutput(text, 301)
    expect(result).toContain('bytes omitidos no meio')
    expect(result).not.toContain('\uFFFD')
    expect(result.endsWith('-TAIL')).toBe(true)
    expect(Buffer.byteLength(result, 'utf-8')).toBeLessThanOrEqual(301)

    const tight = truncateOutput('á'.repeat(100), 101)
    expect(tight).not.toContain('\uFFFD')
    expect(Buffer.byteLength(tight, 'utf-8')).toBeLessThanOrEqual(101)
  })

  it('maps signals to non-zero exit codes', () => {
    expect(signalToExitCode('SIGTERM')).toBeGreaterThan(0)
    expect(signalToExitCode('SIGKILL')).toBeGreaterThan(0)
    expect(signalToExitCode(null)).toBe(0)
  })
})

describe('runEnv for user commands', () => {
  it('drops host port names and keeps the rest', () => {
    const env = buildRunEnv({
      PORT: '8050',
      MOMAI_NODE_CORE_PORT: '8050',
      MOMAI_API_PORT: '8050',
      MOMAI_KEEP_ME: 'kept'
    } as NodeJS.ProcessEnv)

    expect(env.PORT).toBeUndefined()
    expect(env.MOMAI_NODE_CORE_PORT).toBeUndefined()
    expect(env.MOMAI_API_PORT).toBeUndefined()
    expect(env.MOMAI_KEEP_ME).toBe('kept')
    expect(env.PAGER).toBe('cat')
  })

  it('never hands the host PORT to a command process', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-env-'))
    const script = path.join(dir, 'print-port.cjs')
    fs.writeFileSync(script, "console.log(process.env.PORT === undefined ? 'unset' : process.env.PORT)\n")

    const previous = process.env.PORT
    process.env.PORT = '8050'
    try {
      const res = await runProcess(`node "${script}"`, process.cwd(), { timeoutMs: 15000 })
      expect(res.exitCode).toBe(0)
      expect(res.stdout.trim()).toBe('unset')
    } finally {
      if (previous === undefined) delete process.env.PORT
      else process.env.PORT = previous
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 20000)
})

describe('runProcess output, timeout and signals', () => {
  it('caps large multibyte output without breaking UTF-8 and keeps the tail', async () => {
    const script = path.join(storageDir, 'large-utf8.cjs')
    fs.writeFileSync(
      script,
      "process.stdout.write(('é'.repeat(100000)) + '-TAIL-MARKER')\n"
    )
    const res = await runProcess(`node "${script}"`, storageDir, {
      timeoutMs: 15000,
      promoteOnTimeout: false
    })
    expect(res.exitCode).toBe(0)
    expect(res.timedOut).toBe(false)
    expect(res.stdout).toContain('bytes omitidos no meio')
    expect(res.stdout).toContain('TAIL-MARKER')
    expect(res.stdout).not.toContain('\uFFFD')
    expect(Buffer.byteLength(res.stdout, 'utf-8')).toBeLessThanOrEqual(MAX_OUTPUT_BYTES)
  }, 25000)

  it('adopts into background on timeout when promotion is enabled', async () => {
    const script = path.join(storageDir, 'promote-me.cjs')
    fs.writeFileSync(
      script,
      "console.log('promoted-output'); setInterval(function () {}, 1000)\n"
    )
    let backgroundId = ''
    try {
      const res = await runProcess(`node "${script}"`, storageDir, {
        timeoutMs: 700,
        promoteOnTimeout: true,
        threadId: 'runner-thread'
      })
      expect(res.timedOut).toBe(true)
      expect(res.exitCode).toBe(0)
      expect(res.background).toBeTruthy()
      expect(String(res.background.id)).toMatch(/^bg_/)
      backgroundId = res.background.id
      const entry = getProcess(backgroundId, { threadId: 'runner-thread' })
      expect(entry?.status).toBe('running')
      expect(await waitFor(() => alive(res.background.pid), 2000)).toBe(true)
    } finally {
      if (backgroundId) {
        const stopped = await stopProcessAsync(backgroundId, {
          threadId: 'runner-thread',
          graceful: false,
          force: true
        })
        expect(stopped.ok).toBe(true)
      }
    }
  }, 25000)

  it('kills the tree and resolves even when a grandchild holds the stdout pipe', async () => {
    const script = path.join(storageDir, 'pipe-holder.cjs')
    fs.writeFileSync(
      script,
      `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], {
  stdio: ['ignore', 'inherit', 'inherit'],
  windowsHide: true
});
console.log('GRANDCHILD:' + child.pid);
setInterval(function () {}, 1000);
`
    )
    const startedAt = Date.now()
    const res = await runProcess(`node "${script}"`, storageDir, {
      timeoutMs: 900,
      promoteOnTimeout: false
    })
    const duration = Date.now() - startedAt
    expect(res.timedOut).toBe(true)
    expect(res.exitCode).not.toBe(0)
    expect(duration).toBeLessThan(8000)

    const match = res.stdout.match(/GRANDCHILD:(\d+)/)
    expect(match).toBeTruthy()
    const grandchildPid = Number(match![1])
    try {
      expect(await waitFor(() => !alive(grandchildPid), 6000)).toBe(true)
    } finally {
      await killPidForce(grandchildPid)
    }
  }, 25000)

  it('reports non-zero exit codes and spawn errors cleanly', async () => {
    const script = path.join(storageDir, 'exit-code.cjs')
    fs.writeFileSync(script, 'process.stderr.write("nope\\n"); process.exit(7)\n')
    const res = await runProcess(`node "${script}"`, storageDir, { timeoutMs: 15000 })
    if (process.platform === 'win32') {
      expect(res.exitCode).not.toBe(0)
    } else {
      expect(res.exitCode).toBe(7)
    }
    expect(res.timedOut).toBe(false)
    expect(res.stderr).toContain('nope')

    const missing = await runProcess(
      `node "${path.join(storageDir, 'does-not-exist.cjs')}"`,
      storageDir,
      { timeoutMs: 15000 }
    )
    expect(missing.exitCode).not.toBe(0)
  }, 25000)

  it.runIf(process.platform !== 'win32')('exposes the terminating signal and a non-zero exitCode', async () => {
    const script = path.join(storageDir, 'signal-self.cjs')
    fs.writeFileSync(script, "process.kill(process.pid, 'SIGTERM')\n")
    const res = await runProcess(`node "${script}"`, storageDir, { timeoutMs: 15000 })
    expect(res.exitCode).not.toBe(0)
    expect(res.signal).toBe('SIGTERM')
    expect(res.exitCode).toBe(signalToExitCode('SIGTERM'))
  }, 20000)
})

describe.runIf(process.platform === 'win32')('resolveWindowsPowerShell', () => {
  it('never resolves to the Microsoft Store app execution alias', () => {
    const shell = resolveWindowsPowerShell() as string

    expect(shell.toLowerCase()).not.toContain('windowsapps')
    if (path.isAbsolute(shell)) {
      expect(fs.statSync(shell).isFile()).toBe(true)
    }
  })

  it('resolves executables in PowerShell even if PATHEXT was missing in parent environment', async () => {
    const origPathext = process.env.PATHEXT
    try {
      delete process.env.PATHEXT
      const res = await runProcess('git --version', process.cwd(), { timeoutMs: 20000 })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('git version')
    } finally {
      if (origPathext) process.env.PATHEXT = origPathext
      else delete process.env.PATHEXT
    }
  }, 30000)
})
