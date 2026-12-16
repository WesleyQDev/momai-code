import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const tree = require('../core/process-tree.cjs')
const watchdog = require('../core/process-watchdog.cjs')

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

const cleanupPids: number[] = []
afterEach(async () => {
  for (const pid of cleanupPids.splice(0)) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        })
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
})

describe('process-tree parsing fixtures', () => {
  it('parses Windows process table lines with executable paths containing spaces', () => {
    const raw = [
      '100 4 1700000000000 C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      '101 100 1700000000500 C:\\Windows\\System32\\cmd.exe',
      '102 101',
      'not-a-line',
      '0 0 1 '
    ].join('\r\n')
    const pairs = tree.parseWindowsProcessTable(raw)
    expect(pairs).toHaveLength(2)
    expect(pairs[0]).toMatchObject({
      pid: 100,
      ppid: 4,
      createMs: 1700000000000,
      executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    })
    expect(pairs[1].pid).toBe(101)
    expect(pairs[1].ppid).toBe(100)
  })

  it('parses POSIX ps table lines including elapsed formats and zombies', () => {
    const now = 1_700_000_000_000
    const raw = [
      ' 10  1    05:00 S /bin/bash',
      ' 11 10 1-02:03:04 Z node',
      ' 12 11       12 R+ node',
      'garbage'
    ].join('\n')
    const pairs = tree.parsePosixProcessTable(raw, now)
    expect(pairs).toHaveLength(3)
    expect(pairs[0]).toMatchObject({
      pid: 10,
      ppid: 1,
      createMs: now - 300_000,
      state: 'S',
      executable: '/bin/bash'
    })
    expect(pairs[1]).toMatchObject({ pid: 11, ppid: 10, state: 'Z', executable: 'node' })
    expect(pairs[1].createMs).toBe(now - (86400 + 2 * 3600 + 3 * 60 + 4) * 1000)
    expect(pairs[2].createMs).toBe(now - 12_000)
  })

  it('parses elapsed time formats and /proc stat lines', () => {
    expect(tree.parseElapsedSeconds('00:07')).toBe(7)
    expect(tree.parseElapsedSeconds('01:02:03')).toBe(3723)
    expect(tree.parseElapsedSeconds('2-01:00:00')).toBe(2 * 86400 + 3600)
    expect(tree.parseElapsedSeconds('900')).toBe(900)
    expect(Number.isNaN(tree.parseElapsedSeconds('n/a'))).toBe(true)

    const stat = '1234 (node (worker)) S 1 1234 1234 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 4 0 999 100000 200'
    const parsed = tree.parseProcStatLine(stat, 1234)
    expect(parsed).toMatchObject({
      pid: 1234,
      ppid: 1,
      state: 'S',
      executable: 'node (worker)'
    })
  })
})

describe('collectDescendants', () => {
  it('walks deep trees past the old depth limit and preserves parent order', () => {
    const pairs: Array<{ pid: number; ppid: number }> = []
    for (let index = 0; index < 15; index += 1) {
      pairs.push({ pid: 200 + index, ppid: index === 0 ? 1 : 200 + index - 1 })
    }
    const found = tree.collectDescendants(200, pairs)
    expect(found).toHaveLength(14)
    expect(found[0]).toBe(201)
    expect(found[found.length - 1]).toBe(214)
  })

  it('handles multiple roots and cycles without duplicates', () => {
    const pairs = [
      { pid: 2, ppid: 1 },
      { pid: 3, ppid: 2 },
      { pid: 4, ppid: 3 },
      { pid: 2, ppid: 4 },
      { pid: 5, ppid: 10 }
    ]
    const found = tree.collectDescendants([1, 10], pairs)
    expect(found.sort((a, b) => a - b)).toEqual([2, 3, 4, 5])
    expect(new Set(found).size).toBe(found.length)
  })
})

describe('process identity verification', () => {
  const identity = {
    pid: 500,
    createdAt: 1_700_000_000_000,
    executable: '/usr/bin/node',
    toleranceMs: 2000
  }

  it('matches pid, creation window, executable and rejects zombies', () => {
    const pair = {
      pid: 500,
      ppid: 1,
      createMs: 1_700_000_000_500,
      executable: 'node',
      state: 'S'
    }
    expect(tree.matchIdentity(pair, identity)).toBe(true)
    expect(tree.matchIdentity({ ...pair, createMs: pair.createMs + 5000 }, identity)).toBe(false)
    expect(tree.matchIdentity({ ...pair, executable: 'python' }, identity)).toBe(false)
    expect(tree.matchIdentity({ ...pair, state: 'Z' }, identity)).toBe(false)
    expect(tree.matchIdentity({ ...pair, createMs: undefined }, identity)).toBe(false)
    expect(tree.matchIdentity(pair, { pid: 501, createdAt: identity.createdAt })).toBe(false)
  })

  it('builds a protected set containing the current process and its ancestors', () => {
    const pairs = [
      { pid: process.pid, ppid: 9001 },
      { pid: 9001, ppid: 9002 },
      { pid: 9002, ppid: 1 },
      { pid: 9999, ppid: 1 }
    ]
    const protectedSet = tree.buildProtectedSet(pairs)
    expect(protectedSet.has(process.pid)).toBe(true)
    expect(protectedSet.has(9001)).toBe(true)
    expect(protectedSet.has(9002)).toBe(true)
    expect(protectedSet.has(9999)).toBe(false)
  })
})

describe('resolveKillTargets fail-closed rules', () => {
  it('blocks protected processes and unverified identities without targeting them', () => {
    const pairs = [
      { pid: process.pid, ppid: 1, createMs: Date.now(), executable: 'node' },
      { pid: 700, ppid: 1, createMs: 1_700_000_000_000, executable: 'node' },
      { pid: 701, ppid: 700, createMs: 1_700_000_000_100, executable: 'node' }
    ]
    const snapshot = { ok: true, pairs, at: Date.now() }

    const protectedResolved = tree.resolveKillTargets(snapshot, process.pid, [], {
      rootIdentity: { pid: process.pid, createdAt: Date.now(), toleranceMs: 10_000 }
    })
    expect(protectedResolved.blocked).toEqual(
      expect.arrayContaining([{ pid: process.pid, reason: 'protected' }])
    )
    expect(protectedResolved.targets).toEqual([])

    const missingResolved = tree.resolveKillTargets(snapshot, 700, [], {})
    expect(missingResolved.blocked).toEqual(
      expect.arrayContaining([{ pid: 700, reason: 'identity_missing' }])
    )
    expect(missingResolved.targets).toEqual([])

    const mismatchResolved = tree.resolveKillTargets(snapshot, 700, [], {
      rootIdentity: { pid: 700, createdAt: 1_600_000_000_000, toleranceMs: 1000 }
    })
    expect(mismatchResolved.blocked).toEqual(
      expect.arrayContaining([{ pid: 700, reason: 'identity_mismatch' }])
    )
    expect(mismatchResolved.targets).toEqual([])
  })

  it('orders verified descendants leaves-first and root last', () => {
    const pairs = [
      { pid: 800, ppid: 1, createMs: 10_000, executable: 'node' },
      { pid: 801, ppid: 800, createMs: 10_100, executable: 'node' },
      { pid: 802, ppid: 801, createMs: 10_200, executable: 'node' }
    ]
    const resolved = tree.resolveKillTargets(
      { ok: true, pairs, at: Date.now() },
      800,
      [],
      { rootIdentity: { pid: 800, createdAt: 10_050, toleranceMs: 2000 } }
    )
    expect(resolved.blocked).toEqual([])
    expect(resolved.targets.map((target: any) => target.pid)).toEqual([802, 801, 800])
  })
})

describe('killTree real processes', () => {
  function spawnSleeper(): { pid: number; createdAt: number } {
    const createdAt = Date.now()
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(function () {}, 1000)'],
      { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' }
    )
    if (!child.pid) throw new Error('failed to spawn sleeper')
    cleanupPids.push(child.pid)
    child.unref()
    return { pid: child.pid, createdAt }
  }

  it('refuses to kill when the stored identity does not match the live PID', async () => {
    const sleeper = spawnSleeper()
    expect(await waitFor(() => alive(sleeper.pid), 3000)).toBe(true)
    try {
      const result = tree.killTree(sleeper.pid, [], undefined, {
        rootIdentity: {
          pid: sleeper.pid,
          createdAt: sleeper.createdAt - 60_000,
          executable: process.execPath,
          toleranceMs: 2000
        },
        graceful: false,
        force: true
      })
      expect(result.ok).toBe(false)
      expect(result.blocked.some((item: any) => item.pid === sleeper.pid)).toBe(true)
      expect(alive(sleeper.pid)).toBe(true)
    } finally {
      await tree.killTreeAsync(sleeper.pid, [], undefined, {
        rootIdentity: {
          pid: sleeper.pid,
          createdAt: sleeper.createdAt,
          executable: process.execPath,
          toleranceMs: 3000
        },
        graceful: false,
        force: true
      })
    }
  })

  it('verifies identity and confirms death through async killTree', async () => {
    const sleeper = spawnSleeper()
    expect(await waitFor(() => alive(sleeper.pid), 3000)).toBe(true)
    const result = await tree.killTreeAsync(sleeper.pid, [], undefined, {
      rootIdentity: {
        pid: sleeper.pid,
        createdAt: sleeper.createdAt,
        executable: process.execPath,
        toleranceMs: 3000
      },
      graceful: true,
      graceMs: 200
    })
    expect(result.ok).toBe(true)
    expect(result.killed).toBeGreaterThanOrEqual(1)
    expect(result.survivedPids).toEqual([])
    expect(await waitFor(() => !alive(sleeper.pid), 2000)).toBe(true)
  })
})

describe('watchdog pure helpers with fixtures', () => {
  it('reads legacy and versioned store shapes', () => {
    const entries = [{ id: 'bg_1', pid: 10, status: 'running' }]
    expect(watchdog.normalizeStoreEntries(entries)).toEqual(entries)
    expect(
      watchdog.normalizeStoreEntries({ version: 2, revision: 'r', entries })
    ).toEqual(entries)
    expect(watchdog.normalizeStoreEntries(null)).toEqual([])
    expect(watchdog.normalizeStoreEntries({ entries: 'nope' })).toEqual([])
  })

  it('parses legacy numeric and identity pid sidecars', () => {
    expect(watchdog.parsePidSidecarText('[11, 12, 0, "x"]')).toEqual({
      pids: [11, 12],
      identities: []
    })
    const fixture = JSON.stringify({
      version: 2,
      pids: [20, 21],
      identities: [
        { pid: 20, createdAt: 1000, executable: 'node', toleranceMs: 2000 },
        { pid: 0, createdAt: 1000 },
        { pid: 21, createdAt: 'bad' }
      ]
    })
    const parsed = watchdog.parsePidSidecarText(fixture)
    expect(parsed.pids).toEqual([20, 21])
    expect(parsed.identities).toEqual([
      { pid: 20, createdAt: 1000, executable: 'node', toleranceMs: 2000 }
    ])
  })

  it('validates launch token, owner and pid', () => {
    const info = { pid: 42, ownerPid: 7, launchId: 'abc' }
    expect(watchdog.infoMatchesLaunchToken(info, 'abc', 7)).toBe(true)
    expect(watchdog.infoMatchesLaunchToken(info, 'other', 7)).toBe(false)
    expect(watchdog.infoMatchesLaunchToken(info, 'abc', 8)).toBe(false)
    expect(watchdog.infoMatchesLaunchToken(null, 'abc', 7)).toBe(false)
  })

  it('backs snapshot delays off up to the cap', () => {
    expect(watchdog.nextSnapshotDelay(1)).toBe(1200)
    expect(watchdog.nextSnapshotDelay(2)).toBe(2400)
    expect(watchdog.nextSnapshotDelay(3)).toBe(4800)
    expect(watchdog.nextSnapshotDelay(4)).toBe(9600)
    expect(watchdog.nextSnapshotDelay(10)).toBe(10000)
  })

  it('forces a final snapshot when the root dies and otherwise follows backoff', () => {
    const entry = { pid: 50, startedAt: 1000 }
    const tracked = {
      snapshots: 0,
      lastSnapshotAt: 0,
      nextDelayMs: 1200,
      finalSnapshotDone: false
    }
    expect(watchdog.shouldSnapshotEntry(tracked, entry, 1100, true)).toBe(false)
    expect(watchdog.shouldSnapshotEntry(tracked, entry, 1500, true)).toBe(true)
    expect(watchdog.shouldSnapshotEntry(tracked, entry, 1000, false)).toBe(true)

    Object.assign(tracked, { snapshots: 3, lastSnapshotAt: 10_000, nextDelayMs: 4800 })
    expect(watchdog.shouldSnapshotEntry(tracked, entry, 12_000, true)).toBe(false)
    expect(watchdog.shouldSnapshotEntry(tracked, entry, 14_800, true)).toBe(true)
    // A dead root asks for a final snapshot even inside the backoff window.
    expect(watchdog.shouldSnapshotEntry(tracked, entry, 10_500, false)).toBe(true)
    tracked.finalSnapshotDone = true
    expect(watchdog.shouldSnapshotEntry(tracked, entry, 10_500, false)).toBe(false)
  })
})

describe('watchdog fixtures on disk', () => {
  it('writes and rereads an identity sidecar fixture atomically', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-watchdog-fixture-'))
    try {
      const file = path.join(dir, 'bg_1.pids')
      fs.writeFileSync(
        file,
        JSON.stringify({
          version: 2,
          pids: [101],
          identities: [{ pid: 101, createdAt: 123456, executable: 'node', toleranceMs: 2000 }]
        }),
        'utf-8'
      )
      const parsed = watchdog.parsePidSidecarText(fs.readFileSync(file, 'utf-8'))
      expect(parsed.identities[0].pid).toBe(101)
      expect(fs.readdirSync(dir).some((name) => name.endsWith('.tmp'))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
