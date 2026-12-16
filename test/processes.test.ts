import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-processes-'))
const previousStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
process.env.MOMAI_EXTENSION_STORAGE_DIR = storageDir

const {
  startBackgroundProcess,
  listProcesses,
  getProcess,
  readOutput,
  stopProcess,
  stopProcessAsync,
  stopAllProcesses,
  clearRegistryForTests
} = require('../core/processes.ts')
const { runProcess } = require('../core/process-runner.ts')

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8000,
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
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === 'EPERM'
  }
}

async function killPid(pid: number, tree = false): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0 || !alive(pid)) return
  try {
    if (process.platform === 'win32') {
      const args = ['/PID', String(pid), '/F']
      if (tree) args.push('/T')
      const child = spawn('taskkill', args, { stdio: 'ignore', windowsHide: true })
      await new Promise((resolve) => child.once('close', resolve))
    } else {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already dead */
      }
    }
  } catch {
    /* already dead */
  }
}

function readStoreEntries(dir: string): any[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'processes.json'), 'utf-8'))
    return Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : []
  } catch {
    return []
  }
}

async function freshProcessesModule(tag: string): Promise<any> {
  const freshId = `../core/processes.ts?${tag}=${Date.now()}_${Math.random().toString(36).slice(2)}`
  return import(/* @vite-ignore */ freshId)
}

const runningScript = path.join(storageDir, 'keep-running.cjs')
fs.writeFileSync(runningScript, "console.log('bg-output'); setInterval(function () {}, 1000)\n")

describe('background processes', () => {
  beforeAll(() => {
    clearRegistryForTests()
  })

  afterAll(async () => {
    for (const entry of listProcesses({ includeEnded: true, includeForeground: true })) {
      await stopProcessAsync(entry.id, { graceful: false, force: true })
    }
  })

  it('starts detached, lists the process and streams its output to a file', async () => {
    const started = startBackgroundProcess(`node "${runningScript}"`, storageDir, {
      env: process.env
    })

    expect(started.id).toMatch(/^bg_/)
    expect(started.pid).toBeGreaterThan(0)

    const listed = listProcesses()
    expect(listed.some((entry: any) => entry.id === started.id)).toBe(true)

    let output = ''
    expect(
      await waitFor(() => {
        output = readOutput(started.id).output || ''
        return output.includes('bg-output')
      }, 10000)
    ).toBe(true)

    const stopped = stopProcess(started.id, { graceful: false, force: true })
    expect(stopped.ok).toBe(true)
    expect(await waitFor(() => !listProcesses().some((entry: any) => entry.id === started.id), 5000)).toBe(true)
  }, 30000)

  it('stops every running process when the worker shuts down', async () => {
    const first = startBackgroundProcess(`node "${runningScript}"`, storageDir, { env: process.env })
    const second = startBackgroundProcess(`node "${runningScript}"`, storageDir, { env: process.env })

    expect(stopAllProcesses()).toBe(2)

    expect(
      await waitFor(() => {
        const ids = listProcesses().map((entry: any) => entry.id)
        return !ids.includes(first.id) && !ids.includes(second.id)
      }, 5000)
    ).toBe(true)
  }, 30000)

  it('reports an unknown id instead of throwing', async () => {
    const missing = getProcess('bg_missing')
    expect(missing).toBeNull()

    const result = await stopProcessAsync('bg_missing')
    expect(result.ok).toBe(false)
    expect(String(result.error)).toContain('não encontrado')
  })
})

describe('background processes per thread', () => {
  beforeAll(() => {
    clearRegistryForTests()
  })

  afterAll(async () => {
    for (const entry of listProcesses({ includeEnded: true, includeForeground: true })) {
      await stopProcessAsync(entry.id, { graceful: false, force: true })
    }
  })

  it('isolates list, output, get and stop by thread', async () => {
    const first = startBackgroundProcess(`node "${runningScript}"`, storageDir, {
      env: process.env,
      threadId: 'thread-a'
    })
    const second = startBackgroundProcess(`node "${runningScript}"`, storageDir, {
      env: process.env,
      threadId: 'thread-b'
    })
    const untagged = startBackgroundProcess(`node "${runningScript}"`, storageDir, {
      env: process.env
    })

    try {
      expect(listProcesses({ threadId: 'thread-a' }).map((entry: any) => entry.id)).toEqual([first.id])
      expect(listProcesses({ threadId: 'thread-b' }).map((entry: any) => entry.id)).toEqual([second.id])
      expect(listProcesses({ threadId: 'thread-new' })).toEqual([])
      expect(listProcesses().map((entry: any) => entry.id)).toEqual(
        expect.arrayContaining([first.id, second.id, untagged.id])
      )

      expect(getProcess(second.id, { threadId: 'thread-a' })).toBeNull()
      expect(readOutput(second.id, 1024, { threadId: 'thread-a' }).ok).toBe(false)
      const crossStop = await stopProcessAsync(second.id, { threadId: 'thread-a' })
      expect(crossStop.ok).toBe(false)
      expect(boolAlive(second.pid)).toBe(true)
    } finally {
      await stopProcessAsync(first.id, { threadId: 'thread-a', graceful: false, force: true })
      await stopProcessAsync(second.id, { threadId: 'thread-b', graceful: false, force: true })
      await stopProcessAsync(untagged.id, { graceful: false, force: true })
    }
  }, 30000)

  it('keeps the context thread authoritative in code_process', async () => {
    const { executeCodeProcess } = require('../tools/process.ts')
    const first = startBackgroundProcess(`node "${runningScript}"`, storageDir, {
      env: process.env,
      threadId: 'thread-a'
    })
    const second = startBackgroundProcess(`node "${runningScript}"`, storageDir, {
      env: process.env,
      threadId: 'thread-b'
    })

    try {
      const viaArgs = await executeCodeProcess({ action: 'list', threadId: 'thread-a' })
      expect(viaArgs.processes.map((entry: any) => entry.id)).toEqual([first.id])

      const viaContext = await executeCodeProcess({ action: 'list' }, undefined, { threadId: 'thread-b' })
      expect(viaContext.processes.map((entry: any) => entry.id)).toEqual([second.id])

      const outputWithInvalidLimit = await executeCodeProcess(
        { action: 'output', id: first.id, limitBytes: 'not-a-number' },
        undefined,
        { threadId: 'thread-a' }
      )
      expect(outputWithInvalidLimit.ok).toBe(true)

      const conflict = await executeCodeProcess(
        { action: 'list', threadId: 'thread-a' },
        undefined,
        { threadId: 'thread-b' }
      )
      expect(conflict.ok).toBe(false)
      expect(String(conflict.error)).toContain('threadId')

      const crossOutput = await executeCodeProcess(
        { action: 'output', id: second.id },
        undefined,
        { threadId: 'thread-a' }
      )
      expect(crossOutput.ok).toBe(false)

      const crossStop = await executeCodeProcess(
        { action: 'stop', id: second.id },
        undefined,
        { threadId: 'thread-a' }
      )
      expect(crossStop.ok).toBe(false)
      expect(boolAlive(second.pid)).toBe(true)

      const ownStop = await executeCodeProcess(
        { action: 'stop', id: second.id },
        undefined,
        { threadId: 'thread-b' }
      )
      expect(ownStop.ok).toBe(true)
    } finally {
      await stopProcessAsync(first.id, { graceful: false, force: true })
      await stopProcessAsync(second.id, { graceful: false, force: true })
    }
  }, 30000)

  it('kills the grandchild when the command runs through a shell', async () => {
    const marker = path.join(storageDir, 'grandchild.pid')
    fs.writeFileSync(
      path.join(storageDir, 'grandchild.cjs'),
      "require('fs').writeFileSync(process.env.MOMAI_TEST_GRANDCHILD, String(process.pid)); setInterval(function () {}, 1000)\n"
    )
    const env = { ...process.env, MOMAI_TEST_GRANDCHILD: marker }

    const started = startBackgroundProcess(`node "${path.join(storageDir, 'grandchild.cjs')}"`, storageDir, {
      env
    })

    let grandchildPid = 0
    try {
      expect(
        await waitFor(() => {
          if (!fs.existsSync(marker)) return false
          grandchildPid = Number(fs.readFileSync(marker, 'utf-8'))
          return grandchildPid > 0
        }, 10000)
      ).toBe(true)

      const stopped = stopProcess(started.id, { graceful: false, force: true })
      expect(stopped.ok).toBe(true)
      expect(await waitFor(() => !alive(grandchildPid), 6000)).toBe(true)
    } finally {
      await killPid(grandchildPid)
      await stopProcessAsync(started.id, { graceful: false, force: true })
    }
  }, 30000)

  it('stops an orphaned tree even after the outer shell exited', async () => {
    const marker = path.join(storageDir, 'orphan-grandchild.pid')
    const orphanScript = path.join(storageDir, 'orphan-parent.cjs')
    fs.writeFileSync(
      orphanScript,
      `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], {
  detached: true,
  stdio: 'ignore',
  windowsHide: true
});
child.unref();
fs.writeFileSync(process.env.MOMAI_TEST_GRANDCHILD, String(child.pid));
setInterval(function () {}, 1000);
`
    )
    const env = { ...process.env, MOMAI_TEST_GRANDCHILD: marker }
    const started = startBackgroundProcess(`node "${orphanScript}"`, storageDir, { env })
    let grandchildPid = 0
    try {
      expect(
        await waitFor(() => {
          if (!fs.existsSync(marker)) return false
          grandchildPid = Number(fs.readFileSync(marker, 'utf-8'))
          return grandchildPid > 0
        }, 10000)
      ).toBe(true)

      // Wait until the watchdog records the grandchild identity in the sidecar.
      const sidecar = path.join(storageDir, 'processes', `${started.id}.pids`)
      expect(
        await waitFor(() => {
          try {
            const parsed = JSON.parse(fs.readFileSync(sidecar, 'utf-8'))
            const pids = Array.isArray(parsed)
              ? parsed
              : Array.isArray(parsed.identities)
                ? parsed.identities.map((item: any) => item.pid)
                : []
            return pids.includes(grandchildPid)
          } catch {
            return false
          }
        }, 10000)
      ).toBe(true)

      // Kill only the outer shell: the tree underneath stays alive as an orphan.
      await killPid(started.pid)
      expect(await waitFor(() => !alive(started.pid), 4000)).toBe(true)
      expect(alive(grandchildPid)).toBe(true)

      const refreshed = getProcess(started.id)
      expect(refreshed?.orphaned === true || refreshed?.status === 'exited').toBe(true)

      const stopped = stopProcess(started.id, { graceful: false, force: true })
      expect(stopped.ok).toBe(true)
      expect(await waitFor(() => !alive(grandchildPid), 6000)).toBe(true)
    } finally {
      await killPid(grandchildPid)
      await killPid(started.pid, true)
      await stopProcessAsync(started.id, { graceful: false, force: true })
    }
  }, 40000)

  it('reaps a command whose shell already died', async () => {
    const marker = path.join(storageDir, 'npm-grandchild.pid')
    fs.writeFileSync(
      path.join(storageDir, 'npm-grandchild.cjs'),
      "require('fs').writeFileSync(process.env.MOMAI_TEST_GRANDCHILD, String(process.pid)); setInterval(function () {}, 1000)\n"
    )
    const env = { ...process.env, MOMAI_TEST_GRANDCHILD: marker }

    const started = startBackgroundProcess(`node "${path.join(storageDir, 'npm-grandchild.cjs')}"`, storageDir, {
      env
    })
    let grandchildPid = 0
    try {
      expect(
        await waitFor(() => {
          if (!fs.existsSync(marker)) return false
          grandchildPid = Number(fs.readFileSync(marker, 'utf-8'))
          return grandchildPid > 0
        }, 10000)
      ).toBe(true)

      const sidecar = path.join(storageDir, 'processes', `${started.id}.pids`)
      await waitFor(() => fs.existsSync(sidecar), 5000)

      // Kill only the shell, never its tree.
      await killPid(started.pid)
      expect(await waitFor(() => !alive(started.pid), 4000)).toBe(true)
      expect(alive(grandchildPid)).toBe(true)

      const fresh = await freshProcessesModule('reap')
      expect(typeof fresh.reapOrphanedProcesses).toBe('function')
      expect(fresh.reapOrphanedProcesses()).toBeGreaterThanOrEqual(1)
      expect(await waitFor(() => !alive(grandchildPid), 6000)).toBe(true)
    } finally {
      await killPid(grandchildPid)
      await killPid(started.pid, true)
    }
  }, 40000)

  it('reaps processes left running by a previous generation on boot', async () => {
    const started = startBackgroundProcess(`node "${runningScript}"`, storageDir, {
      env: process.env,
      threadId: 'thread-orphan'
    })

    const fresh = await freshProcessesModule('generation')
    try {
      expect(typeof fresh.reapOrphanedProcesses).toBe('function')
      expect(fresh.reapOrphanedProcesses()).toBeGreaterThanOrEqual(1)
      expect(fresh.getProcess(started.id)?.status).not.toBe('running')
      expect(await waitFor(() => !alive(started.pid), 6000)).toBe(true)
    } finally {
      await killPid(started.pid, true)
      await stopProcessAsync(started.id, { graceful: false, force: true })
    }
  }, 40000)

  it('reaps a deep command tree even when both the shell and intermediate launcher died', async () => {
    const midMarker = path.join(storageDir, 'deep-mid.pid')
    const leafMarker = path.join(storageDir, 'deep-leaf.pid')
    const leafScript = path.join(storageDir, 'deep-leaf.cjs')
    const midScript = path.join(storageDir, 'deep-mid.cjs')

    fs.writeFileSync(
      leafScript,
      "require('fs').writeFileSync(process.env.MOMAI_TEST_LEAF, String(process.pid)); setInterval(function () {}, 1000)\n"
    )
    fs.writeFileSync(
      midScript,
      `const { spawn } = require('child_process');
require('fs').writeFileSync(process.env.MOMAI_TEST_MID, String(process.pid));
const child = spawn(process.execPath, [${JSON.stringify(leafScript)}], { detached: true, stdio: 'ignore', windowsHide: true });
child.unref();
setInterval(function () {}, 1000);
`
    )

    const env = {
      ...process.env,
      MOMAI_TEST_MID: midMarker,
      MOMAI_TEST_LEAF: leafMarker
    }

    const started = startBackgroundProcess(`node "${midScript}"`, storageDir, { env })
    let midPid = 0
    let leafPid = 0
    try {
      expect(
        await waitFor(() => {
          if (!midPid && fs.existsSync(midMarker)) midPid = Number(fs.readFileSync(midMarker, 'utf-8'))
          if (!leafPid && fs.existsSync(leafMarker)) leafPid = Number(fs.readFileSync(leafMarker, 'utf-8'))
          return midPid > 0 && leafPid > 0
        }, 10000)
      ).toBe(true)

      const pidSidecar = path.join(storageDir, 'processes', `${started.id}.pids`)
      expect(
        await waitFor(() => {
          try {
            const parsed = JSON.parse(fs.readFileSync(pidSidecar, 'utf-8'))
            const pids = Array.isArray(parsed)
              ? parsed
              : Array.isArray(parsed.identities)
                ? parsed.identities.map((item: any) => item.pid)
                : []
            return pids.includes(leafPid)
          } catch {
            return false
          }
        }, 12000)
      ).toBe(true)

      await killPid(started.pid)
      await killPid(midPid)
      expect(await waitFor(() => !alive(started.pid) && !alive(midPid), 5000)).toBe(true)
      expect(alive(leafPid)).toBe(true)

      const fresh = await freshProcessesModule('deep')
      expect(fresh.reapOrphanedProcesses()).toBeGreaterThanOrEqual(1)
      expect(await waitFor(() => !alive(leafPid), 6000)).toBe(true)
    } finally {
      await killPid(leafPid)
      await killPid(midPid)
      await killPid(started.pid, true)
    }
  }, 60000)

  it('kills background shells automatically when the owner process dies abruptly', async () => {
    const ownerStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-owner-death-'))
    const leafMarker = path.join(ownerStorageDir, 'owner-leaf.pid')
    const leafScript = path.join(ownerStorageDir, 'owner-leaf.cjs')
    const ownerScript = path.join(ownerStorageDir, 'owner-host.cjs')
    const processesModulePath = path.resolve(__dirname, '../core/processes.ts')

    fs.writeFileSync(
      leafScript,
      "require('fs').writeFileSync(process.env.MOMAI_OWNER_LEAF, String(process.pid)); setInterval(function () {}, 1000)\n"
    )
    fs.writeFileSync(
      ownerScript,
      `process.env.MOMAI_EXTENSION_STORAGE_DIR = ${JSON.stringify(ownerStorageDir)};
process.env.MOMAI_OWNER_LEAF = ${JSON.stringify(leafMarker)};
const { startBackgroundProcess } = require(${JSON.stringify(processesModulePath)});
startBackgroundProcess('node ' + JSON.stringify(${JSON.stringify(leafScript)}), ${JSON.stringify(ownerStorageDir)}, { env: process.env });
setInterval(function () {}, 1000);
`
    )

    const owner = spawn(process.execPath, [ownerScript], {
      cwd: ownerStorageDir,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    })

    let leafPid = 0
    try {
      expect(
        await waitFor(() => {
          if (!fs.existsSync(leafMarker)) return false
          leafPid = Number(fs.readFileSync(leafMarker, 'utf-8'))
          return leafPid > 0
        }, 10000)
      ).toBe(true)
      expect(alive(leafPid)).toBe(true)

      const watchdogFile = path.join(ownerStorageDir, 'watchdog.pid')
      expect(
        await waitFor(() => {
          try {
            const info = JSON.parse(fs.readFileSync(watchdogFile, 'utf-8'))
            return info && typeof info.pid === 'number' && info.pid > 0
          } catch {
            return false
          }
        }, 10000)
      ).toBe(true)

      // Wait until the daemon has actually written a descendant identity, proving
      // it is running before we kill the owner.
      const ownerLogDir = path.join(ownerStorageDir, 'processes')
      expect(
        await waitFor(() => {
          try {
            for (const name of fs.readdirSync(ownerLogDir)) {
              if (!name.endsWith('.pids')) continue
              const parsed = JSON.parse(fs.readFileSync(path.join(ownerLogDir, name), 'utf-8'))
              const pids = Array.isArray(parsed)
                ? parsed
                : Array.isArray(parsed.identities)
                  ? parsed.identities.map((item: any) => item.pid)
                  : []
              if (pids.includes(leafPid)) return true
            }
          } catch {
            /* keep polling */
          }
          return false
        }, 12000)
      ).toBe(true)

      // Abruptly kill ONLY the owner process (simulating hard kill / crash on quit or reload).
      await killPid(owner.pid!)

      expect(await waitFor(() => !alive(leafPid), 15000)).toBe(true)
    } finally {
      await killPid(owner.pid!, true)
      await killPid(leafPid, true)
      try {
        fs.rmSync(ownerStorageDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }, 45000)

  it('registers foreground commands early so the watchdog can track them', async () => {
    const fgScript = path.join(storageDir, 'foreground-slow.cjs')
    fs.writeFileSync(fgScript, "console.log('fg-start'); setTimeout(function () {}, 2200)\n")

    const promise = runProcess(`node "${fgScript}"`, storageDir, {
      timeoutMs: 15000,
      threadId: 'fg-thread'
    })
    try {
      const found = await waitFor(() => {
        const entries = readStoreEntries(storageDir)
        return entries.some(
          (entry) =>
            entry &&
            entry.foreground === true &&
            typeof entry.command === 'string' &&
            entry.command.includes('foreground-slow.cjs')
        )
      }, 6000)
      expect(found).toBe(true)
      const stored = readStoreEntries(storageDir).find(
        (entry) =>
          entry?.foreground === true &&
          typeof entry.command === 'string' &&
          entry.command.includes('foreground-slow.cjs')
      )
      expect(stored.ownerPid).toBe(process.pid)
      expect(stored.threadId).toBe('fg-thread')
    } finally {
      const result = await promise
      expect(result.exitCode).toBe(0)
    }
    expect(
      await waitFor(
        () =>
          !readStoreEntries(storageDir).some(
            (entry) =>
              entry?.foreground === true &&
              typeof entry.command === 'string' &&
              entry.command.includes('foreground-slow.cjs')
          ),
        5000
      )
    ).toBe(true)
  }, 25000)
})

function boolAlive(pid: number): boolean {
  return alive(pid)
}

afterAll(async () => {
  try {
    for (const entry of listProcesses({ includeEnded: true, includeForeground: true })) {
      await stopProcessAsync(entry.id, { graceful: false, force: true })
    }
  } catch {
    /* ignore */
  }
  clearRegistryForTests()
  try {
    fs.rmSync(storageDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  if (previousStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
  else process.env.MOMAI_EXTENSION_STORAGE_DIR = previousStorageDir
})

describe('process store safety and limits', () => {
  async function withIsolatedStorage<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-process-store-'))
    const previous = process.env.MOMAI_EXTENSION_STORAGE_DIR
    process.env.MOMAI_EXTENSION_STORAGE_DIR = dir
    try {
      return await fn(dir)
    } finally {
      if (previous === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
      else process.env.MOMAI_EXTENSION_STORAGE_DIR = previous
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }

  it('quarantines a corrupt store instead of throwing', async () => {
    await withIsolatedStorage(async (dir) => {
      fs.writeFileSync(path.join(dir, 'processes.json'), '{not valid json', 'utf-8')
      const fresh = await freshProcessesModule('corrupt')
      expect(fresh.listProcesses({ includeEnded: true, includeForeground: true })).toEqual([])
      const names = fs.readdirSync(dir)
      expect(names.some((name) => /^processes\.json\.corrupt-/.test(name))).toBe(true)
      expect(names.some((name) => name.endsWith('.tmp'))).toBe(false)
    })
  })

  it('keeps running entries when limiting ended ones and writes atomically', async () => {
    await withIsolatedStorage(async (dir) => {
      const now = Date.now()
      const fixture: any[] = []
      for (let index = 0; index < 55; index += 1) {
        fixture.push({
          id: `bg_ended_${index}`,
          pid: 900000 + index,
          command: 'old command',
          cwd: dir,
          file: '',
          startedAt: now - 1_000_000 - index * 1000,
          status: 'exited',
          reaped: true,
          endedAt: now - index * 1000
        })
      }
      fixture.push({
        id: 'bg_fixture_running',
        pid: 999999,
        command: 'still running fixture',
        cwd: dir,
        file: '',
        startedAt: now - 50_000,
        status: 'running',
        identity: { pid: 999999, createdAt: now - 50_000, toleranceMs: 2000 }
      })
      fs.writeFileSync(path.join(dir, 'processes.json'), JSON.stringify(fixture), 'utf-8')

      const fresh = await freshProcessesModule('limit')
      const quick = path.join(dir, 'quick.cjs')
      fs.writeFileSync(quick, "console.log('quick')\n")
      const started = fresh.startBackgroundProcess(`node "${quick}"`, dir, { env: process.env })
      try {
        const stored = readStoreEntries(dir)
        expect(stored.some((entry: any) => entry.id === 'bg_fixture_running')).toBe(true)
        const endedCount = stored.filter(
          (entry: any) => entry.id.startsWith('bg_ended_')
        ).length
        expect(endedCount).toBeLessThanOrEqual(40)
        expect(fs.readdirSync(dir).some((name) => name.endsWith('.tmp'))).toBe(false)
        const raw = JSON.parse(fs.readFileSync(path.join(dir, 'processes.json'), 'utf-8'))
        expect(raw.version).toBe(2)
        expect(Array.isArray(raw.entries)).toBe(true)
      } finally {
        await fresh.stopProcessAsync(started.id, { graceful: false, force: true })
      }
    })
  }, 25000)

  it('refuses to kill a live PID whose stored identity does not match', async () => {
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32'
    })
    expect(sleeper.pid).toBeGreaterThan(0)
    try {
      await withIsolatedStorage(async (dir) => {
        const now = Date.now()
        const fixture = [
          {
            id: 'bg_unverified',
            pid: sleeper.pid,
            command: 'sleeper',
            cwd: dir,
            file: path.join(dir, 'missing.log'),
            startedAt: now - 600_000,
            status: 'running',
            identity: {
              pid: sleeper.pid,
              createdAt: now - 600_000,
              toleranceMs: 2000
            }
          }
        ]
        fs.writeFileSync(path.join(dir, 'processes.json'), JSON.stringify(fixture), 'utf-8')
        const fresh = await freshProcessesModule('unverified')
        const result = await fresh.stopProcessAsync('bg_unverified', {
          graceful: false,
          force: true
        })
        expect(result.ok).toBe(false)
        expect(String(result.error)).toContain('encerramento')
        expect(alive(sleeper.pid)).toBe(true)
      })
    } finally {
      await killPid(sleeper.pid!, true)
    }
  }, 25000)

  it('never kills the current process even if the store claims its PID', async () => {
    await withIsolatedStorage(async (dir) => {
      const fixture = [
        {
          id: 'bg_self',
          pid: process.pid,
          command: 'self',
          cwd: dir,
          file: path.join(dir, 'self.log'),
          startedAt: Date.now(),
          status: 'running',
          identity: { pid: process.pid, createdAt: Date.now(), toleranceMs: 6000 }
        }
      ]
      fs.writeFileSync(path.join(dir, 'processes.json'), JSON.stringify(fixture), 'utf-8')
      const fresh = await freshProcessesModule('self')
      const result = await fresh.stopProcessAsync('bg_self', { graceful: false, force: true })
      expect(result.ok).toBe(false)
      expect(String(result.error)).toContain('protegido')
      expect(alive(process.pid)).toBe(true)
    })
  }, 15000)

  it('does not let a stale pid:0 watchdog sentinel block a new watchdog', async () => {
    await withIsolatedStorage(async (dir) => {
      fs.writeFileSync(
        path.join(dir, 'watchdog.pid'),
        JSON.stringify({
          pid: 0,
          ownerPid: process.pid,
          launchId: 'stale-sentinel',
          startedAt: Date.now() - 60_000
        }),
        'utf-8'
      )
      const quick = path.join(dir, 'hold.cjs')
      fs.writeFileSync(quick, "console.log('hold'); setInterval(function () {}, 1000)\n")
      const fresh = await freshProcessesModule('sentinel')
      const started = fresh.startBackgroundProcess(`node "${quick}"`, dir, { env: process.env })
      try {
        expect(
          await waitFor(() => {
            try {
              const info = JSON.parse(fs.readFileSync(path.join(dir, 'watchdog.pid'), 'utf-8'))
              return info && info.launchId !== 'stale-sentinel' && info.pid > 0
            } catch {
              return false
            }
          }, 10000)
        ).toBe(true)
      } finally {
        await fresh.stopProcessAsync(started.id, { graceful: false, force: true })
      }
    })
  }, 30000)

  it('aligned readOutput reads UTF-8 tails, respects limits and clamps invalid values', async () => {
    await withIsolatedStorage(async (dir) => {
      const logFile = path.join(dir, 'utf8.log')
      const content = `${'é'.repeat(500)}-TAIL`
      fs.writeFileSync(logFile, content, 'utf-8')
      const fixture = [
        {
          id: 'bg_utf8',
          pid: 999998,
          command: 'utf8',
          cwd: dir,
          file: logFile,
          startedAt: Date.now(),
          status: 'stopped',
          reaped: true
        }
      ]
      fs.writeFileSync(path.join(dir, 'processes.json'), JSON.stringify(fixture), 'utf-8')
      const fresh = await freshProcessesModule('utf8')
      const sliced = fresh.readOutput('bg_utf8', 61)
      expect(sliced.ok).toBe(true)
      expect(sliced.output).toContain('bytes omitidos no início')
      expect(sliced.output).toContain('-TAIL')
      expect(sliced.output).not.toContain('\uFFFD')

      const invalid = fresh.readOutput('bg_utf8', -10)
      expect(invalid.ok).toBe(true)
      expect(invalid.output).toContain('-TAIL')
      expect(invalid.output).not.toContain('bytes omitidos')
    })
  }, 15000)
})
