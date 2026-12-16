/**
 * Detached companion watchdog for background shells started by `momai-code`.
 *
 * Uses a double-spawn (trampoline -> daemon) so the daemon's `ParentProcessId`
 * belongs to an already-exited launcher process. That keeps the daemon alive
 * when Windows `taskkill /pid <nodeCorePid> /t /f` tears down the Node Core
 * process tree on hot reload or app quit, allowing it to kill every descendant
 * leaf (e.g. `node tools/dev.mjs` on port 4321) bottom-up as soon as the owner
 * process disappears.
 *
 * While the owner process is alive, the daemon also snapshots the OS process
 * table off the worker thread with backoff and records discovered descendant
 * identities (pid + creation time + executable) into `processes/<id>.pids` so
 * intermediate shell exits (`powershell` -> `npm` -> `cmd` -> `node`) never
 * break the parent-child chain and reused PIDs are never killed.
 */
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  killTreeAsync,
  collectDescendants,
  getProcessSnapshotAsync,
  isAlive,
  matchIdentity,
  identityTolerance,
  createIdentityFromPair
} = require('./process-tree.cjs')

const TICK_MS = 400
const MAX_IDLE_TICKS = 6
const SNAPSHOT_INTERVAL_MS = 1200
const SNAPSHOT_MAX_INTERVAL_MS = 10000
const SNAPSHOT_FIRST_DELAY_MS = 400
const STORE_VERSION = 2
const STORE_LOCK_STALE_MS = 5000

function normalizeIdentity(raw, expectedPid) {
  if (!raw || typeof raw !== 'object') return null
  const pid = Number(raw.pid)
  if (!Number.isFinite(pid) || pid <= 0) return null
  if (Number.isFinite(expectedPid) && expectedPid > 0 && pid !== expectedPid) return null
  const createdAt = Number(raw.createdAt)
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null
  return {
    pid,
    createdAt,
    ...(typeof raw.executable === 'string' && raw.executable ? { executable: raw.executable } : {}),
    toleranceMs:
      Number.isFinite(raw.toleranceMs) && raw.toleranceMs > 0
        ? Number(raw.toleranceMs)
        : identityTolerance()
  }
}

/** Pure helper: accepts both legacy array stores and the versioned envelope. */
function normalizeStoreEntries(raw) {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object' && Array.isArray(raw.entries)) return raw.entries
  return []
}

/** Pure helper: accepts legacy numeric sidecars and the identity sidecar format. */
function parsePidSidecarText(raw) {
  const identities = []
  const pids = []
  const source = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (Array.isArray(source)) {
    for (const value of source) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) pids.push(value)
    }
  } else if (source && typeof source === 'object') {
    if (Array.isArray(source.pids)) {
      for (const value of source.pids) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) pids.push(value)
      }
    }
    if (Array.isArray(source.identities)) {
      for (const item of source.identities) {
        const identity = normalizeIdentity(item)
        if (identity) {
          identities.push(identity)
          if (!pids.includes(identity.pid)) pids.push(identity.pid)
        }
      }
    }
  }
  return { pids, identities }
}

/** Pure helper: launch token validation for the watchdog pid file. */
function infoMatchesLaunchToken(info, launchId, ownerPid) {
  if (!info || typeof info !== 'object') return false
  if (typeof info.launchId !== 'string' || info.launchId !== launchId) return false
  if (Number.isFinite(ownerPid) && info.ownerPid !== ownerPid) return false
  return true
}

/** Pure helper: exponential backoff for process table snapshots. */
function nextSnapshotDelay(snapshots) {
  const count = Number.isFinite(snapshots) && snapshots > 0 ? snapshots : 0
  const delay = SNAPSHOT_INTERVAL_MS * Math.pow(2, Math.max(0, count - 1))
  return Math.min(SNAPSHOT_MAX_INTERVAL_MS, delay)
}

/**
 * Pure helper: should this entry be snapshotted now?
 * The first snapshot waits for the process to exist; a dead root always forces
 * a final snapshot even after the snapshot budget of previous versions.
 */
function shouldSnapshotEntry(tracked, entry, now, rootAlive) {
  if (!tracked || !entry) return false
  const alive =
    typeof rootAlive === 'boolean'
      ? rootAlive
      : isAlive(Number(entry.pid))
  if (!alive && tracked.finalSnapshotDone !== true) return true
  if (!tracked.snapshots) {
    if (!alive) return true
    const startedAt = Number.isFinite(entry.startedAt) ? entry.startedAt : 0
    return now - startedAt >= SNAPSHOT_FIRST_DELAY_MS
  }
  const interval =
    Number.isFinite(tracked.nextDelayMs) && tracked.nextDelayMs > 0
      ? tracked.nextDelayMs
      : nextSnapshotDelay(tracked.snapshots)
  return now - (Number(tracked.lastSnapshotAt) || 0) >= interval
}

function sleepSync(ms) {
  const wait = Math.max(0, Math.floor(ms))
  if (wait <= 0) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
  } catch {
    const deadline = Date.now() + wait
    while (Date.now() < deadline) {
      /* last resort */
    }
  }
}

function atomicWriteJson(file, value) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  const json = JSON.stringify(value)
  try {
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, json, 'utf-8')
      try {
        fs.fsyncSync(fd)
      } catch {
        /* unsupported */
      }
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.renameSync(tmp, file)
    } catch (error) {
      if (process.platform === 'win32') {
        try {
          fs.unlinkSync(file)
        } catch {
          /* target may not exist */
        }
        fs.renameSync(tmp, file)
      } else {
        throw error
      }
    }
  } catch (error) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* already gone */
    }
    throw error
  }
}

function readJsonFile(file) {
  try {
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

function writeWatchdogPidFileAtomic(file, info) {
  try {
    atomicWriteJson(file, info)
  } catch {
    /* best-effort */
  }
}

async function runWatchdogMain() {
  const ownerPid = Number(process.argv[2])
  const storePath = String(process.argv[3] || '')
  const launchId = String(process.argv[4] || '')
  const isDaemon = process.argv[5] === '--daemon'

  if (!Number.isFinite(ownerPid) || ownerPid <= 0 || !storePath || !launchId) {
    process.exit(0)
  }

  const storeDir = path.dirname(storePath)
  const logDir = path.join(storeDir, 'processes')
  const watchdogPidFile = path.join(storeDir, 'watchdog.pid')
  const lockPath = `${storePath}.lock`

  function readWatchdogInfo() {
    return readJsonFile(watchdogPidFile)
  }

  function matchesLaunchToken() {
    return infoMatchesLaunchToken(readWatchdogInfo(), launchId, ownerPid)
  }

  function claimWatchdogPidFile() {
    try {
      const current = readWatchdogInfo()
      if (!infoMatchesLaunchToken(current, launchId, ownerPid)) return false
      const claimed = {
        pid: process.pid,
        ownerPid,
        ownerStartedAt: Number.isFinite(current.ownerStartedAt) ? current.ownerStartedAt : undefined,
        launchId,
        startedAt: Date.now()
      }
      atomicWriteJson(watchdogPidFile, claimed)
      const verified = readWatchdogInfo()
      return Boolean(
        verified &&
          verified.pid === process.pid &&
          verified.launchId === launchId &&
          verified.ownerPid === ownerPid
      )
    } catch {
      return false
    }
  }

  function isStillActiveWatchdog() {
    const info = readWatchdogInfo()
    if (!info || !infoMatchesLaunchToken(info, launchId, ownerPid)) return false
    return info.pid === process.pid
  }

  function cleanupWatchdogPidFile() {
    try {
      const info = readWatchdogInfo()
      if (
        info &&
        info.launchId === launchId &&
        info.ownerPid === ownerPid &&
        (info.pid === process.pid || info.pid === 0)
      ) {
        fs.unlinkSync(watchdogPidFile)
      }
    } catch {
      /* ignore */
    }
  }

  if (!isDaemon) {
    if (!matchesLaunchToken()) {
      process.exit(0)
    }
    try {
      const child = spawn(
        process.execPath,
        [__filename, String(ownerPid), storePath, launchId, '--daemon'],
        {
          cwd: os.tmpdir(),
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        }
      )
      if (child.pid && matchesLaunchToken()) {
        const current = readWatchdogInfo()
        writeWatchdogPidFileAtomic(watchdogPidFile, {
          pid: child.pid,
          ownerPid,
          ownerStartedAt: Number.isFinite(current?.ownerStartedAt) ? current.ownerStartedAt : undefined,
          launchId,
          startedAt: Date.now()
        })
      }
      child.on('error', () => {})
      child.unref()
    } catch {
      /* best-effort companion */
    }
    process.exit(0)
  }

  /** @type {Map<string, {rootPid:number, rootIdentity:any, identities:Map<number, any>, snapshots:number, lastSnapshotAt:number, nextDelayMs:number, finalSnapshotDone:boolean}>} */
  const rememberedByEntry = new Map()
  let idleTicks = 0

  function pidFilePath(id) {
    return path.join(logDir, `${id}.pids`)
  }

  function readPidFile(id) {
    try {
      const file = pidFilePath(id)
      if (!fs.existsSync(file)) return { pids: [], identities: [] }
      return parsePidSidecarText(fs.readFileSync(file, 'utf-8'))
    } catch {
      return { pids: [], identities: [] }
    }
  }

  function writePidFile(id, identities) {
    try {
      const list = [...identities.values()]
      writePidFileAtomic(id, list)
    } catch {
      /* ignore */
    }
  }

  function writePidFileAtomic(id, identities) {
    try {
      fs.mkdirSync(logDir, { recursive: true })
      atomicWriteJson(pidFilePath(id), {
        version: 2,
        pids: identities.map((identity) => identity.pid),
        identities
      })
    } catch {
      /* ignore */
    }
  }

  function readStoreEntries() {
    return normalizeStoreEntries(readJsonFile(storePath))
  }

  function readStoreRaw() {
    try {
      if (!fs.existsSync(storePath)) return null
      return JSON.parse(fs.readFileSync(storePath, 'utf-8'))
    } catch {
      return null
    }
  }

  function writeStoreUpdates(updates) {
    if (!updates || updates.size === 0) return
    let release = null
    try {
      fs.mkdirSync(storeDir, { recursive: true })
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try {
          const fd = fs.openSync(lockPath, 'wx')
          try {
            fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf-8')
          } finally {
            fs.closeSync(fd)
          }
          release = () => {
            try {
              fs.unlinkSync(lockPath)
            } catch {
              /* already released */
            }
          }
          break
        } catch (error) {
          if (error?.code !== 'EEXIST') break
          try {
            const stat = fs.statSync(lockPath)
            if (Date.now() - stat.mtimeMs > STORE_LOCK_STALE_MS) {
              fs.unlinkSync(lockPath)
              continue
            }
          } catch {
            continue
          }
          sleepSync(10)
        }
      }

      const latest = readStoreEntries()
      const merged = new Map()
      for (const entry of latest) {
        if (entry && typeof entry.id === 'string') merged.set(entry.id, entry)
      }
      for (const [id, update] of updates.entries()) {
        const existing = merged.get(id)
        if (!existing || (Number(update.updatedAt) || 0) >= (Number(existing.updatedAt) || 0)) {
          merged.set(id, update)
        }
      }
      const entries = [...merged.values()]
      atomicWriteJson(storePath, {
        version: STORE_VERSION,
        revision: crypto.randomUUID(),
        updatedAt: Date.now(),
        entries
      })
    } catch {
      /* ignore */
    } finally {
      if (release) release()
    }
  }

  function normalizeEntryIdentity(entry, pid) {
    return normalizeIdentity(entry?.identity, pid)
  }

  function getOrCreateTracked(entry) {
    let tracked = rememberedByEntry.get(entry.id)
    if (!tracked) {
      tracked = {
        rootPid: entry.pid,
        rootIdentity: normalizeEntryIdentity(entry, entry.pid),
        identities: new Map(),
        snapshots: 0,
        lastSnapshotAt: 0,
        nextDelayMs: SNAPSHOT_INTERVAL_MS,
        finalSnapshotDone: false
      }
      rememberedByEntry.set(entry.id, tracked)
    }
    if (!tracked.rootIdentity) {
      tracked.rootIdentity = normalizeEntryIdentity(entry, entry.pid)
    }
    const addIdentity = (identity) => {
      if (!identity || identity.pid <= 0 || identity.pid === entry.pid) return
      if (!tracked.identities.has(identity.pid)) tracked.identities.set(identity.pid, identity)
    }
    if (Array.isArray(entry.descendantIdentities)) {
      for (const item of entry.descendantIdentities) {
        addIdentity(normalizeIdentity(item))
      }
    }
    for (const identity of readPidFile(entry.id).identities) addIdentity(identity)
    return tracked
  }

  function identityAlive(identity, pairs) {
    if (!identity) return false
    if (Array.isArray(pairs)) {
      const pair = pairs.find((item) => item && item.pid === identity.pid)
      if (!pair) return false
      return matchIdentity(pair, identity)
    }
    return isAlive(identity.pid)
  }

  function rootAliveVerified(entry, tracked, pairs) {
    if (tracked?.rootIdentity && Array.isArray(pairs)) {
      const pair = pairs.find((item) => item && item.pid === entry.pid)
      if (!pair) return false
      return matchIdentity(pair, tracked.rootIdentity)
    }
    return isAlive(entry.pid)
  }

  function recordEntryDescendants(entry, pairs, now) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.pid !== 'number') return false
    const tracked = getOrCreateTracked(entry)
    const beforeSize = tracked.identities.size
    const rootAliveNow = rootAliveVerified(entry, tracked, pairs)

    if (Array.isArray(pairs)) {
      const roots = [entry.pid, ...tracked.identities.keys()]
      const descendants = collectDescendants(roots, pairs)
      const pairByPid = new Map()
      for (const pair of pairs) {
        if (pair && Number.isFinite(pair.pid)) pairByPid.set(pair.pid, pair)
      }
      for (const pid of descendants) {
        if (pid === entry.pid || tracked.identities.has(pid)) continue
        const pair = pairByPid.get(pid)
        const identity = createIdentityFromPair(pair)
        if (identity) tracked.identities.set(identity.pid, identity)
      }
      tracked.snapshots += 1
      tracked.lastSnapshotAt = now
      tracked.nextDelayMs = nextSnapshotDelay(tracked.snapshots)
      if (!rootAliveNow) tracked.finalSnapshotDone = true
    }

    if (tracked.identities.size !== beforeSize) {
      writePidFile(entry.id, tracked.identities)
    }

    if (rootAliveNow) return true
    for (const identity of tracked.identities.values()) {
      if (identityAlive(identity, pairs)) return true
    }
    return false
  }

  function collectEntryIdentities(entry, tracked) {
    const byPid = new Map()
    const add = (identity) => {
      if (!identity || identity.pid <= 0 || identity.pid === entry.pid) return
      if (!byPid.has(identity.pid)) byPid.set(identity.pid, identity)
    }
    for (const item of Array.isArray(entry.descendantIdentities) ? entry.descendantIdentities : []) {
      add(normalizeIdentity(item))
    }
    for (const identity of readPidFile(entry.id).identities) add(identity)
    if (tracked) {
      for (const identity of tracked.identities.values()) add(identity)
    }
    return [...byPid.values()]
  }

  function entryIsOwnedByThisWatchdog(entry) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.pid !== 'number') return false
    if (entry.ownerPid === undefined) return true
    return entry.ownerPid === ownerPid
  }

  async function killAllTrackedOnOwnerDeath() {
    const updates = new Map()
    const snapshot = await getProcessSnapshotAsync({ force: true, ttlMs: 0, timeoutMs: 8000 })
    const pairs = snapshot && snapshot.ok ? snapshot.pairs : null
    const handledIds = new Set()

    const processEntry = async (entry) => {
      if (!entry || typeof entry.id !== 'string' || typeof entry.pid !== 'number') return
      handledIds.add(entry.id)
      if (entry.status === 'stopped' && entry.reaped === true) return
      if (!entryIsOwnedByThisWatchdog(entry)) return
      if (!pairs) {
        // Cannot verify identity without an OS snapshot: fail closed.
        return
      }
      const tracked = rememberedByEntry.get(entry.id)
      const remembered = collectEntryIdentities(entry, tracked)
      const result = await killTreeAsync(entry.pid, remembered, pairs, {
        rootIdentity: normalizeEntryIdentity(entry, entry.pid),
        graceful: false,
        force: true,
        confirmMs: 400
      })
      if (result.ok) {
        const updated = {
          ...entry,
          status: result.killed > 0 ? 'stopped' : entry.status === 'running' ? 'exited' : entry.status,
          endedAt: entry.endedAt || Date.now(),
          reaped: true,
          orphaned: false,
          treeAlive: false,
          shellAlive: false,
          updatedAt: Date.now()
        }
        delete updated.lastStopError
        updates.set(entry.id, updated)
      } else {
        updates.set(entry.id, {
          ...entry,
          lastStopError: `Watchdog não confirmou o encerramento (vivos: ${(result.survivedPids || []).join(',') || 'n/d'})`,
          updatedAt: Date.now()
        })
      }
    }

    const entries = readStoreEntries()
    for (const entry of entries) await processEntry(entry)

    for (const [id, tracked] of rememberedByEntry.entries()) {
      if (handledIds.has(id)) continue
      if (!pairs) continue
      if (!tracked.rootIdentity) continue
      const remembered = [...tracked.identities.values()]
      await killTreeAsync(tracked.rootPid, remembered, pairs, {
        rootIdentity: tracked.rootIdentity,
        graceful: false,
        force: true,
        confirmMs: 400
      })
    }

    writeStoreUpdates(updates)
  }

  async function tick() {
    if (!isStillActiveWatchdog()) return true
    if (!isAlive(ownerPid)) {
      await killAllTrackedOnOwnerDeath()
      cleanupWatchdogPidFile()
      return true
    }

    const entries = readStoreEntries()
    const candidates = entries.filter(
      (entry) =>
        entry &&
        typeof entry.id === 'string' &&
        typeof entry.pid === 'number' &&
        entry.status !== 'stopped' &&
        entry.reaped !== true &&
        entryIsOwnedByThisWatchdog(entry)
    )

    if (candidates.length === 0) {
      idleTicks += 1
      if (idleTicks >= MAX_IDLE_TICKS) {
        cleanupWatchdogPidFile()
        return true
      }
      return false
    }

    const now = Date.now()
    let wantSnapshot = false
    for (const entry of candidates) {
      const tracked = getOrCreateTracked(entry)
      const alive = isAlive(entry.pid)
      if (shouldSnapshotEntry(tracked, entry, now, alive)) {
        wantSnapshot = true
        break
      }
    }
    let pairs
    if (wantSnapshot) {
      const snapshot = await getProcessSnapshotAsync({ force: true, ttlMs: 0, timeoutMs: 8000 })
      if (snapshot && snapshot.ok) pairs = snapshot.pairs
    }

    let anyAlive = false
    for (const entry of candidates) {
      const tracked = getOrCreateTracked(entry)
      const alive = isAlive(entry.pid)
      const usePairs =
        pairs && shouldSnapshotEntry(tracked, entry, now, alive) ? pairs : undefined
      if (recordEntryDescendants(entry, usePairs, now)) anyAlive = true
    }

    if (anyAlive) {
      idleTicks = 0
    } else {
      idleTicks += 1
      if (idleTicks >= MAX_IDLE_TICKS) {
        cleanupWatchdogPidFile()
        return true
      }
    }
    return false
  }

  if (!claimWatchdogPidFile()) {
    process.exit(0)
  }

  const loop = async () => {
    let shouldExit = false
    try {
      shouldExit = await tick()
    } catch {
      /* keep the companion alive; next tick retries */
    }
    if (shouldExit) {
      process.exit(0)
    }
    setTimeout(loop, TICK_MS)
  }
  setTimeout(loop, 300)
}

module.exports = {
  TICK_MS,
  MAX_IDLE_TICKS,
  SNAPSHOT_INTERVAL_MS,
  SNAPSHOT_MAX_INTERVAL_MS,
  SNAPSHOT_FIRST_DELAY_MS,
  normalizeStoreEntries,
  parsePidSidecarText,
  infoMatchesLaunchToken,
  nextSnapshotDelay,
  shouldSnapshotEntry,
  normalizeIdentity
}

if (require.main === module) {
  runWatchdogMain()
}
