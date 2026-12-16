const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
import type { MomAiCodeSettings } from './types.ts'
const { buildShellInvocation } = require('./shell.ts')
const {
  killTree,
  killTreeAsync,
  killOne,
  isAlive,
  identityTolerance,
  matchIdentity,
  getProcessSnapshotSync
} = require('./process-tree.cjs')

export type BackgroundStatus = 'running' | 'exited' | 'stopped'

export interface ProcessIdentity {
  pid: number
  createdAt: number
  executable?: string
  toleranceMs?: number
}

export interface BackgroundProcess {
  id: string
  pid: number
  /** Descendant PIDs recorded while running so leaves can be killed after intermediate shells exit. */
  pids?: number[]
  /** Verified identities for recorded descendants (pid + creation time + executable). */
  descendantIdentities?: ProcessIdentity[]
  /** Identity of the root PID (creation time + executable) used to refuse PID reuse. */
  identity?: ProcessIdentity
  /** Host/worker PID that started this process. */
  ownerPid?: number
  /** Approximate wall-clock start of the owning worker process. */
  ownerStartedAt?: number
  /** Worker generation that started this entry. */
  generation?: string
  /** True once `reapOrphanedProcesses` has swept this entry. */
  reaped?: boolean
  command: string
  cwd: string
  threadId?: string
  /** Absolute path of the streaming output file. */
  file: string
  startedAt: number
  status: BackgroundStatus
  exitCode?: number | null
  endedAt?: number
  /** `true` when the command outlived its foreground timeout. */
  promoted?: boolean
  /** Internal foreground tracking entries are hidden from lists. */
  foreground?: boolean
  shellAlive?: boolean
  shellExited?: boolean
  shellExitCode?: number | null
  shellSignal?: string | null
  shellExitedAt?: number
  /** True when any recorded process in the tree was still alive at last check. */
  treeAlive?: boolean
  /** True when the outer shell exited but a descendant tree is still alive. */
  orphaned?: boolean
  lastStopError?: string
  updatedAt?: number
}

const STORE_FILE_NAME = 'processes.json'
const STORE_VERSION = 2
const WATCHDOG_PID_FILE_NAME = 'watchdog.pid'
const LOG_DIR_NAME = 'processes'
const MAX_ENTRIES = 40
const MAX_REAP_ENTRIES = 8
const MAX_REAP_BUDGET_MS = 2000
const MAX_OUTPUT_BYTES = 64 * 1024
const MAX_READ_LIMIT_BYTES = 2 * 1024 * 1024
const MAX_ADOPTED_LOG_BYTES = 4 * 1024 * 1024
const SENTINEL_WINDOW_MS = 8000
const MAX_WATCHDOG_RETRIES = 3
const STORE_LOCK_STALE_MS = 5000
const MAX_LOG_FILES = 200
const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const WATCHDOG_IDENTITY_TOLERANCE_MS = Math.max(5000, identityTolerance())

const GENERATION = crypto.randomUUID()
const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000)

const registry = new Map<string, BackgroundProcess>()
const removedIds = new Set<string>()
const activeChildren = new Map<string, { child: any; writer?: any }>()
let storeLoaded = false
let storeSignature: string | null = null
let watchdogLaunchTimer: ReturnType<typeof setTimeout> | null = null
let watchdogRetryCount = 0
let reapContinuationTimer: ReturnType<typeof setTimeout> | null = null
let lastPruneAt = 0
let lastPersistedIds = new Set<string>()

function resolveStorageBase(): string {
  return (
    process.env.MOMAI_EXTENSION_STORAGE_DIR ||
    (process.env.MOMAI_DATA_DIR
      ? path.join(process.env.MOMAI_DATA_DIR, 'extensions', 'momai-code')
      : path.join(os.tmpdir(), 'momai-code'))
  )
}

function resolveLogDir(): string {
  const dir = path.join(resolveStorageBase(), LOG_DIR_NAME)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function resolveStorePath(): string {
  return path.join(resolveStorageBase(), STORE_FILE_NAME)
}

function resolveWatchdogPidPath(): string {
  return path.join(resolveStorageBase(), WATCHDOG_PID_FILE_NAME)
}

function resolvePidSidecarPath(id: string): string {
  return path.join(resolveLogDir(), `${id}.pids`)
}

function sleepSync(ms: number): void {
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

function getFileSignature(file: string): string | null {
  try {
    const stat = fs.statSync(file)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return null
  }
}

function acquireStoreLock(lockPath: string): (() => void) | null {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf-8')
      } finally {
        fs.closeSync(fd)
      }
      return () => {
        try {
          fs.unlinkSync(lockPath)
        } catch {
          /* already released */
        }
      }
    } catch (error: any) {
      if (error?.code !== 'EEXIST') return null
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
  return null
}

function atomicWriteJson(file: string, value: unknown): void {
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
        /* fsync unsupported */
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

function quarantineStore(storePath: string): void {
  try {
    if (!fs.existsSync(storePath)) return
    const quarantine = `${storePath}.corrupt-${Date.now()}`
    try {
      fs.renameSync(storePath, quarantine)
    } catch {
      fs.copyFileSync(storePath, quarantine)
      fs.unlinkSync(storePath)
    }
  } catch {
    /* quarantine is diagnostics only */
  }
}

function normalizeIdentity(raw: any, expectedPid?: number): ProcessIdentity | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const pid = Number(raw.pid)
  if (!Number.isFinite(pid) || pid <= 0) return undefined
  if (Number.isFinite(expectedPid) && expectedPid > 0 && pid !== expectedPid) return undefined
  const createdAt = Number(raw.createdAt)
  if (!Number.isFinite(createdAt) || createdAt <= 0) return undefined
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

function normalizeEntry(raw: any): BackgroundProcess | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || !raw.id) return null
  if (typeof raw.pid !== 'number' || !Number.isFinite(raw.pid) || raw.pid < 0) return null
  const status: BackgroundStatus =
    raw.status === 'running' || raw.status === 'stopped' || raw.status === 'exited'
      ? raw.status
      : 'exited'
  const pids = Array.isArray(raw.pids)
    ? raw.pids.filter((n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0)
    : undefined
  const identity = normalizeIdentity(raw.identity, raw.pid)
  const descendantIdentities = Array.isArray(raw.descendantIdentities)
    ? raw.descendantIdentities
        .map((item: any) => normalizeIdentity(item))
        .filter((item: ProcessIdentity | undefined): item is ProcessIdentity => Boolean(item))
    : undefined
  const startedAt = Number(raw.startedAt)
  return {
    id: raw.id,
    pid: raw.pid,
    ...(pids && pids.length > 0 ? { pids } : {}),
    ...(descendantIdentities && descendantIdentities.length > 0 ? { descendantIdentities } : {}),
    ...(identity ? { identity } : {}),
    ...(typeof raw.ownerPid === 'number' && Number.isFinite(raw.ownerPid)
      ? { ownerPid: raw.ownerPid }
      : {}),
    ...(typeof raw.ownerStartedAt === 'number' && Number.isFinite(raw.ownerStartedAt)
      ? { ownerStartedAt: raw.ownerStartedAt }
      : {}),
    ...(typeof raw.generation === 'string' && raw.generation ? { generation: raw.generation } : {}),
    ...(raw.reaped === true ? { reaped: true } : {}),
    command: String(raw.command || ''),
    cwd: String(raw.cwd || ''),
    threadId: typeof raw.threadId === 'string' ? raw.threadId : undefined,
    file: String(raw.file || ''),
    startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : Date.now(),
    status,
    exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : undefined,
    endedAt: typeof raw.endedAt === 'number' ? raw.endedAt : undefined,
    promoted: raw.promoted === true,
    ...(raw.foreground === true ? { foreground: true } : {}),
    ...(typeof raw.shellAlive === 'boolean' ? { shellAlive: raw.shellAlive } : {}),
    ...(typeof raw.shellExited === 'boolean' ? { shellExited: raw.shellExited } : {}),
    ...(typeof raw.shellExitCode === 'number' || raw.shellExitCode === null
      ? { shellExitCode: raw.shellExitCode }
      : {}),
    ...(typeof raw.shellSignal === 'string' || raw.shellSignal === null
      ? { shellSignal: raw.shellSignal }
      : {}),
    ...(typeof raw.shellExitedAt === 'number' ? { shellExitedAt: raw.shellExitedAt } : {}),
    ...(typeof raw.treeAlive === 'boolean' ? { treeAlive: raw.treeAlive } : {}),
    ...(raw.orphaned === true ? { orphaned: true } : {}),
    ...(typeof raw.lastStopError === 'string' ? { lastStopError: raw.lastStopError } : {}),
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : Number.isFinite(startedAt) && startedAt > 0
          ? startedAt
          : Date.now()
  }
}

function parseStoreEntries(raw: any): any[] {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object' && Array.isArray(raw.entries)) return raw.entries
  return []
}

function mergeEntriesFromDisk(diskEntries: any[]): void {
  for (const rawEntry of diskEntries) {
    const entry = normalizeEntry(rawEntry)
    if (!entry) continue
    if (removedIds.has(entry.id)) continue
    const existing = registry.get(entry.id)
    if (!existing || (entry.updatedAt || 0) > (existing.updatedAt || 0)) {
      registry.set(entry.id, entry)
    }
  }
}

function loadFromDisk(): void {
  const storePath = resolveStorePath()
  let rawText: string
  try {
    rawText = fs.readFileSync(storePath, 'utf-8')
  } catch (error: any) {
    storeSignature = null
    storeLoaded = true
    if (error?.code !== 'ENOENT') {
      /* unreadable store behaves like an empty one; never throw from tools */
    }
    return
  }
  const signature = getFileSignature(storePath)
  let parsed: any
  try {
    parsed = JSON.parse(rawText)
  } catch {
    quarantineStore(storePath)
    storeSignature = null
    storeLoaded = true
    return
  }
  mergeEntriesFromDisk(parseStoreEntries(parsed))
  storeSignature = signature
  storeLoaded = true
}

function syncFromDisk(): void {
  if (!storeLoaded) {
    loadFromDisk()
    return
  }
  const signature = getFileSignature(resolveStorePath())
  if (signature !== storeSignature) {
    loadFromDisk()
  }
}

function readPidSidecar(id: string): { pids: number[]; identities: ProcessIdentity[] } {
  try {
    const file = resolvePidSidecarPath(id)
    if (!fs.existsSync(file)) return { pids: [], identities: [] }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    const identities: ProcessIdentity[] = []
    const pids: number[] = []
    if (Array.isArray(parsed)) {
      for (const value of parsed) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) pids.push(value)
      }
    } else if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.pids)) {
        for (const value of parsed.pids) {
          if (typeof value === 'number' && Number.isFinite(value) && value > 0) pids.push(value)
        }
      }
      if (Array.isArray(parsed.identities)) {
        for (const item of parsed.identities) {
          const identity = normalizeIdentity(item)
          if (identity) {
            identities.push(identity)
            if (!pids.includes(identity.pid)) pids.push(identity.pid)
          }
        }
      }
    }
    return { pids, identities }
  } catch {
    return { pids: [], identities: [] }
  }
}

function getRememberedIdentities(entry: BackgroundProcess): ProcessIdentity[] {
  const sidecar = readPidSidecar(entry.id)
  const byPid = new Map<number, ProcessIdentity>()
  const add = (identity: ProcessIdentity | undefined) => {
    if (!identity || identity.pid <= 0 || identity.pid === entry.pid) return
    const existing = byPid.get(identity.pid)
    if (
      !existing ||
      (!Number.isFinite(existing.createdAt) && Number.isFinite(identity.createdAt))
    ) {
      byPid.set(identity.pid, identity)
    }
  }
  if (Array.isArray(entry.descendantIdentities)) {
    for (const identity of entry.descendantIdentities) add(normalizeIdentity(identity))
  }
  for (const identity of sidecar.identities) add(identity)
  const legacyPids = [
    ...(Array.isArray(entry.pids) ? entry.pids : []),
    ...sidecar.pids
  ].filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== entry.pid)
  for (const pid of legacyPids) {
    if (!byPid.has(pid)) byPid.set(pid, { pid, createdAt: Number.NaN })
  }
  const identities = [...byPid.values()]
  if (identities.length > 0) {
    entry.pids = identities.map((identity) => identity.pid)
    entry.descendantIdentities = identities.filter((identity) => Number.isFinite(identity.createdAt))
  }
  return identities
}

function getRememberedPids(entry: BackgroundProcess): number[] {
  return getRememberedIdentities(entry).map((identity) => identity.pid)
}

function isTargetAlive(
  pid: number,
  identity: ProcessIdentity | undefined,
  snapshot?: { ok: boolean; pairs: Array<any> }
): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  if (snapshot && snapshot.ok) {
    const pair = snapshot.pairs.find((item) => item && item.pid === pid)
    if (!pair) return false
    if (pair.state && /^[ZXzx]/.test(String(pair.state))) return false
    if (identity && Number.isFinite(identity.createdAt)) {
      return matchIdentity(pair, identity)
    }
    return isAlive(pid)
  }
  return isAlive(pid)
}

function isRememberedAlive(
  identity: ProcessIdentity,
  snapshot?: { ok: boolean; pairs: Array<any> }
): boolean {
  return isTargetAlive(identity.pid, identity, snapshot)
}

function isEntryAlive(
  entry: BackgroundProcess,
  snapshot?: { ok: boolean; pairs: Array<any> }
): boolean {
  if (isTargetAlive(entry.pid, entry.identity, snapshot)) return true
  const remembered = getRememberedIdentities(entry)
  return remembered.some((identity) => isRememberedAlive(identity, snapshot))
}

function isOwnerAlive(
  entry: BackgroundProcess,
  snapshot?: { ok: boolean; pairs: Array<any> }
): boolean {
  const ownerPid = entry.ownerPid
  if (!Number.isFinite(ownerPid) || !ownerPid || ownerPid <= 0) return false
  if (ownerPid === process.pid) return true
  if (Number.isFinite(entry.ownerStartedAt)) {
    if (snapshot && snapshot.ok) {
      const pair = snapshot.pairs.find((item) => item && item.pid === ownerPid)
      if (!pair) return false
      if (pair.state && /^[ZXzx]/.test(String(pair.state))) return false
      return matchIdentity(pair, {
        pid: ownerPid,
        createdAt: Number(entry.ownerStartedAt),
        toleranceMs: identityTolerance()
      })
    }
    if (!isAlive(ownerPid)) return false
    return true
  }
  return isAlive(ownerPid)
}

function getEntrySnapshot(
  entries: BackgroundProcess[],
  ttlMs = 300,
  requireRootPresence = true
): { ok: boolean; pairs: Array<any>; error?: string | null; at: number } {
  let snapshot = getProcessSnapshotSync({ ttlMs })
  let stale = entries.some(
    (entry) =>
      (entry.status === 'running' || entry.orphaned === true) &&
      Number.isFinite(entry.startedAt) &&
      entry.startedAt > snapshot.at
  )
  if (!stale && snapshot.ok && requireRootPresence) {
    const now = Date.now()
    stale = entries.some((entry) => {
      if (entry.status !== 'running' && entry.orphaned !== true) return false
      if (!Number.isFinite(entry.startedAt)) return false
      if (now - entry.startedAt > 5000) return false
      return !snapshot.pairs.some((pair) => pair && pair.pid === entry.pid)
    })
  }
  if (stale) snapshot = getProcessSnapshotSync({ force: true, ttlMs: 0 })
  return snapshot
}

function hasActiveRunningEntry(): boolean {
  const active = [...registry.values()].filter((entry) => entry.status === 'running')
  if (active.length === 0) return false
  const snapshot = getEntrySnapshot(active, 400)
  for (const entry of active) {
    if (isEntryAlive(entry, snapshot)) return true
  }
  return false
}

function readWatchdogPidFile(): any {
  try {
    const pidFile = resolveWatchdogPidPath()
    if (!fs.existsSync(pidFile)) return null
    return JSON.parse(fs.readFileSync(pidFile, 'utf-8'))
  } catch {
    return null
  }
}

function writeWatchdogPidFile(info: any): void {
  try {
    atomicWriteJson(resolveWatchdogPidPath(), info)
  } catch {
    /* watchdog is best-effort */
  }
}

function watchdogInfoStillValid(info: any): boolean {
  if (
    !info ||
    typeof info !== 'object' ||
    info.ownerPid !== process.pid ||
    typeof info.launchId !== 'string' ||
    !info.launchId
  ) {
    return false
  }
  if (info.pid === 0) {
    const startedAt = Number(info.startedAt)
    if (!Number.isFinite(startedAt) || startedAt <= 0) return false
    const age = Date.now() - startedAt
    return age >= 0 && age < SENTINEL_WINDOW_MS
  }
  if (typeof info.pid !== 'number' || info.pid <= 0 || info.pid === process.pid) return false
  if (!isAlive(info.pid)) return false
  const startedAt = Number(info.startedAt)
  if (!Number.isFinite(startedAt) || startedAt <= 0) return false
  const snapshot = getProcessSnapshotSync({ ttlMs: 500 })
  if (snapshot.ok) {
    const pair = snapshot.pairs.find((item) => item && item.pid === info.pid)
    if (!pair) return false
    const verified = matchIdentity(pair, {
      pid: info.pid,
      createdAt: startedAt,
      toleranceMs: WATCHDOG_IDENTITY_TOLERANCE_MS
    })
    return verified
  }
  return true
}

function spawnWatchdogNow(): void {
  try {
    if (!hasActiveRunningEntry()) return
    const pidFile = resolveWatchdogPidPath()
    let existingInfo: any = null
    try {
      if (fs.existsSync(pidFile)) existingInfo = JSON.parse(fs.readFileSync(pidFile, 'utf-8'))
    } catch {
      existingInfo = null
    }
    if (watchdogInfoStillValid(existingInfo)) return

    const watchdogScript = [
      path.join(__dirname, 'process-watchdog.cjs'),
      path.join(__dirname, '..', 'core', 'process-watchdog.cjs')
    ].find((candidate) => fs.existsSync(candidate))
    if (!watchdogScript) return

    const launchId = crypto.randomBytes(8).toString('hex')
    fs.mkdirSync(path.dirname(pidFile), { recursive: true })
    writeWatchdogPidFile({
      pid: 0,
      ownerPid: process.pid,
      ownerStartedAt: PROCESS_STARTED_AT,
      launchId,
      startedAt: Date.now()
    })

    const child = spawn(
      process.execPath,
      [watchdogScript, String(process.pid), resolveStorePath(), launchId],
      {
        cwd: os.tmpdir(),
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      }
    )
    const cleanupOwnSentinel = () => {
      try {
        const current = readWatchdogPidFile()
        if (current && current.launchId === launchId) {
          try {
            fs.unlinkSync(pidFile)
          } catch {
            /* already removed */
          }
        }
      } catch {
        /* ignore */
      }
    }
    child.once('error', () => {
      cleanupOwnSentinel()
      if (watchdogRetryCount < MAX_WATCHDOG_RETRIES) {
        watchdogRetryCount += 1
        const retryTimer = setTimeout(() => {
          spawnWatchdogNow()
        }, 250 * watchdogRetryCount)
        if (typeof (retryTimer as any).unref === 'function') (retryTimer as any).unref()
      }
    })
    child.unref()
  } catch {
    // Watchdog is a safety net; never fail process startup if spawning it fails.
  }
}

function ensureWatchdogRunning(): void {
  if (watchdogLaunchTimer) return
  watchdogLaunchTimer = setTimeout(() => {
    watchdogLaunchTimer = null
    spawnWatchdogNow()
  }, 150)
  if (typeof (watchdogLaunchTimer as any).unref === 'function') {
    ;(watchdogLaunchTimer as any).unref()
  }
}

function stopWatchdogIfIdle(force = false): void {
  try {
    if (!force && hasActiveRunningEntry()) return
    if (watchdogLaunchTimer) {
      clearTimeout(watchdogLaunchTimer)
      watchdogLaunchTimer = null
    }
    const pidFile = resolveWatchdogPidPath()
    if (!fs.existsSync(pidFile)) return
    let info: any = null
    try {
      info = JSON.parse(fs.readFileSync(pidFile, 'utf-8'))
    } catch {
      info = null
    }
    if (!info || typeof info !== 'object') return
    if (info.ownerPid !== process.pid) return
    try {
      fs.unlinkSync(pidFile)
    } catch {
      /* already removed */
    }
    if (typeof info.pid === 'number' && info.pid > 0 && info.pid !== process.pid) {
      const startedAt = Number(info.startedAt)
      const identity =
        Number.isFinite(startedAt) && startedAt > 0
          ? {
              pid: info.pid,
              createdAt: startedAt,
              toleranceMs: WATCHDOG_IDENTITY_TOLERANCE_MS
            }
          : undefined
      if (identity) {
        killOne(info.pid, { identity, force: true })
      }
    }
    watchdogRetryCount = 0
  } catch {
    /* best-effort cleanup */
  }
}

function deleteEntryFiles(id: string): void {
  const logDir = resolveLogDir()
  for (const suffix of ['.log', '.log.1', '.pids']) {
    try {
      fs.unlinkSync(path.join(logDir, `${id}${suffix}`))
    } catch {
      /* already gone */
    }
  }
}

function pruneLogDir(keepIds: Set<string>): void {
  const now = Date.now()
  if (now - lastPruneAt < 60000) return
  lastPruneAt = now
  try {
    const logDir = resolveLogDir()
    const names = fs.readdirSync(logDir)
    const files = names
      .map((name) => {
        try {
          const full = path.join(logDir, name)
          const stat = fs.statSync(full)
          if (!stat.isFile()) return null
          return { name, full, mtimeMs: stat.mtimeMs }
        } catch {
          return null
        }
      })
      .filter((item): item is { name: string; full: string; mtimeMs: number } => Boolean(item))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    const stale = new Set<string>()
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index]
      const baseId = file.name.replace(/\.(log|log\.1|pids)$/i, '')
      const keep = keepIds.has(baseId)
      if (!keep && now - file.mtimeMs > LOG_RETENTION_MS) stale.add(file.full)
      if (!keep && index >= MAX_LOG_FILES) stale.add(file.full)
    }
    for (const file of stale) {
      try {
        fs.unlinkSync(file)
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* retention is best-effort */
  }
}

function limitStoreEntries(entries: BackgroundProcess[]): BackgroundProcess[] {
  const active: BackgroundProcess[] = []
  const ended: BackgroundProcess[] = []
  for (const entry of entries) {
    if (entry.status === 'running' || (entry.status !== 'stopped' && entry.reaped !== true)) {
      active.push(entry)
    } else {
      ended.push(entry)
    }
  }
  active.sort((a, b) => b.startedAt - a.startedAt)
  ended.sort((a, b) => b.startedAt - a.startedAt)
  return [...active, ...ended.slice(0, MAX_ENTRIES)]
}

function save(): void {
  try {
    const storePath = resolveStorePath()
    fs.mkdirSync(path.dirname(storePath), { recursive: true })
    const lockPath = `${storePath}.lock`
    const release = acquireStoreLock(lockPath)
    try {
      let diskEntries: any[] = []
      try {
        if (fs.existsSync(storePath)) {
          diskEntries = parseStoreEntries(JSON.parse(fs.readFileSync(storePath, 'utf-8')))
        }
      } catch {
        /* keep writing our in-memory view */
      }
      const merged = new Map<string, BackgroundProcess>()
      for (const [id, entry] of registry.entries()) merged.set(id, entry)
      for (const rawEntry of diskEntries) {
        const diskEntry = normalizeEntry(rawEntry)
        if (!diskEntry) continue
        if (removedIds.has(diskEntry.id)) continue
        const local = merged.get(diskEntry.id)
        if (!local || (diskEntry.updatedAt || 0) > (local.updatedAt || 0)) {
          merged.set(diskEntry.id, diskEntry)
        }
      }
      const entries = limitStoreEntries([...merged.values()])
      const envelope = {
        version: STORE_VERSION,
        revision: crypto.randomUUID(),
        updatedAt: Date.now(),
        entries
      }
      atomicWriteJson(storePath, envelope)
      storeSignature = getFileSignature(storePath)
      const keptIds = new Set(entries.map((entry) => entry.id))
      for (const id of lastPersistedIds) {
        if (!keptIds.has(id)) deleteEntryFiles(id)
      }
      lastPersistedIds = keptIds
      removedIds.clear()
      pruneLogDir(keptIds)
    } finally {
      if (release) release()
    }
  } catch {
    // The registry is best-effort: losing it must never break the tool call.
  }
}

function refreshStatus(
  entry: BackgroundProcess,
  snapshot?: { ok: boolean; pairs: Array<any> }
): BackgroundProcess {
  if (entry.status === 'stopped' && entry.reaped) {
    entry.shellAlive = false
    entry.treeAlive = false
    entry.orphaned = false
    return entry
  }
  const snap = snapshot || getEntrySnapshot([entry], 300)
  const shellAlive = isTargetAlive(entry.pid, entry.identity, snap)
  const remembered = getRememberedIdentities(entry)
  const treeAlive = remembered.some((identity) => isRememberedAlive(identity, snap))
  let changed = false
  if (shellAlive !== entry.shellAlive) {
    entry.shellAlive = shellAlive
    changed = true
  }
  if (!shellAlive && (entry.status === 'running' || entry.status === 'exited' || entry.orphaned)) {
    if (!entry.shellExited) {
      entry.shellExited = true
      entry.shellExitedAt = entry.shellExitedAt || Date.now()
      changed = true
    }
  }
  if (entry.status === 'running' || entry.status === 'exited') {
    const effectiveTreeAlive = treeAlive || (shellAlive && entry.status === 'running')
    if (entry.treeAlive !== effectiveTreeAlive) {
      entry.treeAlive = effectiveTreeAlive
      changed = true
    }
    if (!shellAlive && treeAlive) {
      if (!entry.orphaned) {
        entry.orphaned = true
        entry.status = 'running'
        changed = true
      }
    } else if (!shellAlive && !treeAlive) {
      entry.orphaned = false
      if (entry.status === 'running') {
        entry.status = 'exited'
        entry.endedAt = entry.endedAt || Date.now()
        changed = true
      }
    } else if (shellAlive) {
      if (entry.orphaned) {
        entry.orphaned = false
        changed = true
      }
    }
  }
  if (changed) {
    entry.updatedAt = Date.now()
    save()
  }
  return entry
}

function createLogFile(id: string): string {
  const file = path.join(resolveLogDir(), `${id}.log`)
  fs.writeFileSync(file, '', 'utf-8')
  return file
}

function newProcessId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(12).toString('hex')}`
}

function register(
  partial: Omit<BackgroundProcess, 'status' | 'startedAt'> &
    Partial<Pick<BackgroundProcess, 'startedAt'>>
): BackgroundProcess {
  syncFromDisk()
  const now = Date.now()
  const entry: BackgroundProcess = {
    ...partial,
    ownerPid: partial.ownerPid ?? process.pid,
    ownerStartedAt: partial.ownerStartedAt ?? PROCESS_STARTED_AT,
    generation: partial.generation ?? GENERATION,
    startedAt: partial.startedAt ?? now,
    status: 'running',
    shellAlive: true,
    shellExited: false,
    treeAlive: true,
    orphaned: false,
    updatedAt: now
  }
  registry.set(entry.id, entry)
  removedIds.delete(entry.id)
  save()
  ensureWatchdogRunning()
  return entry
}

function markEnded(
  id: string,
  exitCode: number | null,
  signal: string | null = null,
  error?: any
): void {
  const entry = registry.get(id)
  if (!entry) return
  const snapshot = getEntrySnapshot([entry], 400, false)
  const remembered = getRememberedIdentities(entry)
  const treeAlive = remembered.some((identity) => isRememberedAlive(identity, snapshot))
  entry.shellExited = true
  entry.shellExitCode = exitCode
  entry.shellSignal = signal
  entry.shellExitedAt = Date.now()
  entry.shellAlive = false
  if (entry.status !== 'stopped' || !entry.reaped) {
    if (entry.status !== 'stopped') {
      if (treeAlive) {
        entry.status = 'running'
        entry.orphaned = true
        entry.treeAlive = true
      } else {
        entry.status = 'exited'
        entry.exitCode = exitCode
        entry.endedAt = entry.endedAt || Date.now()
        entry.orphaned = false
        entry.treeAlive = false
        if (error) entry.lastStopError = String(error?.message || error)
      }
    }
  }
  entry.updatedAt = Date.now()
  save()
  if (!treeAlive && entry.status !== 'running') stopWatchdogIfIdle()
}

export interface StartedProcess {
  id: string
  pid: number
  file: string
  shell: string
}

/**
 * Starts a command detached from the tool call and returns immediately. The
 * child writes straight to a log file, so nothing has to stay attached to the
 * pipes and the chat is never blocked waiting for it.
 */
function startBackgroundProcess(
  command: string,
  cwd: string,
  options?: {
    shellPreference?: MomAiCodeSettings['shell']
    threadId?: string
    env?: NodeJS.ProcessEnv
  }
): StartedProcess {
  const { executable, args, name } = buildShellInvocation(command, options?.shellPreference)
  const id = newProcessId('bg')
  const file = createLogFile(id)
  const startedAt = Date.now()

  const out = fs.openSync(file, 'a')
  let child: any
  try {
    child = spawn(executable, args, {
      cwd,
      // On Windows `detached` makes the shell exit instantly with no output, so
      // the process group trick is only used where it actually helps (POSIX).
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', out, out],
      env: options?.env || process.env
    })
  } finally {
    fs.closeSync(out)
  }

  const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : 0
  const identity: ProcessIdentity | undefined =
    pid > 0
      ? {
          pid,
          createdAt: startedAt,
          executable,
          toleranceMs: identityTolerance()
        }
      : undefined

  child.once('exit', (code: number | null, signal: string | null) =>
    markEnded(id, code, signal)
  )
  child.once('error', (err: any) => markEnded(id, null, null, err))
  child.unref()

  register({
    id,
    pid,
    ...(identity ? { identity } : {}),
    command,
    cwd,
    threadId: options?.threadId,
    file,
    startedAt
  })

  return { id, pid, file, shell: name }
}

function createCappedLogWriter(file: string, maxBytes: number) {
  let fd: number | null = fs.openSync(file, 'a')
  let bytes = fs.statSync(file).size
  const close = () => {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
      fd = null
    }
  }
  const rotate = () => {
    close()
    try {
      const old = `${file}.1`
      try {
        fs.unlinkSync(old)
      } catch {
        /* no previous rotation */
      }
      try {
        fs.renameSync(file, old)
      } catch {
        /* fall back to truncating below */
      }
      fd = fs.openSync(file, 'a')
      bytes = 0
    } catch {
      try {
        fd = fs.openSync(file, 'w')
        bytes = 0
      } catch {
        fd = null
      }
    }
  }
  const writeBuffer = (buf: Buffer) => {
    if (fd === null || buf.length === 0) return
    let offset = 0
    while (offset < buf.length && fd !== null) {
      try {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset)
        if (written <= 0) break
        offset += written
        bytes += written
      } catch {
        close()
        break
      }
    }
  }
  return {
    write(chunk: any) {
      if (fd === null) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf-8')
      if (buf.length === 0) return
      if (bytes + buf.length > maxBytes) {
        if (bytes > 0) rotate()
        if (buf.length > maxBytes) {
          writeBuffer(buf.subarray(buf.length - maxBytes))
          return
        }
        if (fd === null) return
      }
      writeBuffer(buf)
    },
    end() {
      close()
    },
    destroy() {
      close()
    }
  }
}

/**
 * Keeps a foreground command alive when it outlives its timeout instead of
 * killing it. Whatever was already captured is flushed to the log, and the
 * remaining output keeps streaming there.
 */
function adoptRunningProcess(input: {
  child: any
  command: string
  cwd: string
  threadId?: string
  collected?: string
  startedAt?: number
  executable?: string
}): StartedProcess {
  const { child, command, cwd, threadId, collected, startedAt, executable } = input
  const id = newProcessId('bg')
  const file = createLogFile(id)
  const writer = createCappedLogWriter(file, MAX_ADOPTED_LOG_BYTES)

  if (collected) writer.write(collected)
  const attach = (stream: any) => {
    if (!stream || typeof stream.on !== 'function') return
    stream.on('data', (chunk: Buffer) => writer.write(chunk))
    stream.on('error', () => {})
  }
  attach(child?.stdout)
  attach(child?.stderr)

  let closed = false
  const finishWriter = () => {
    if (closed) return
    closed = true
    writer.end()
    activeChildren.delete(id)
  }

  if (child && typeof child.once === 'function') {
    child.once('exit', (code: number | null, signal: string | null) =>
      markEnded(id, code, signal)
    )
    child.once('error', (err: any) => {
      finishWriter()
      markEnded(id, null, null, err)
    })
    child.once('close', () => {
      finishWriter()
      const entry = registry.get(id)
      if (entry && entry.status === 'running' && !entry.shellExited) {
        markEnded(id, null, null)
      }
    })
  }

  activeChildren.set(id, { child, writer })

  const pid = typeof child?.pid === 'number' && child.pid > 0 ? child.pid : 0
  const resolvedStartedAt = typeof startedAt === 'number' && startedAt > 0 ? startedAt : Date.now()
  const identity: ProcessIdentity | undefined =
    pid > 0
      ? {
          pid,
          createdAt: resolvedStartedAt,
          ...(executable ? { executable } : {}),
          toleranceMs: identityTolerance()
        }
      : undefined

  register({
    id,
    pid,
    ...(identity ? { identity } : {}),
    command,
    cwd,
    threadId,
    file,
    startedAt: resolvedStartedAt,
    promoted: true
  })
  return { id, pid, file, shell: '' }
}

/**
 * Registers a foreground process before it can be promoted, so a worker crash
 * mid-command still leaves the watchdog a tracked tree to clean up.
 */
function registerForegroundProcess(input: {
  pid: number
  command: string
  cwd: string
  threadId?: string
  identity?: ProcessIdentity
  startedAt?: number
  executable?: string
}): string {
  syncFromDisk()
  const id = newProcessId('fg')
  const now = Date.now()
  const startedAt =
    typeof input.startedAt === 'number' && input.startedAt > 0 ? input.startedAt : now
  const identity: ProcessIdentity | undefined =
    input.identity && Number.isFinite(input.identity.pid) && input.identity.pid > 0
      ? normalizeIdentity(input.identity, input.pid)
      : Number.isFinite(input.pid) && input.pid > 0
        ? {
            pid: input.pid,
            createdAt: startedAt,
            ...(input.executable ? { executable: input.executable } : {}),
            toleranceMs: identityTolerance()
          }
        : undefined
  const entry: BackgroundProcess = {
    id,
    pid: input.pid,
    ...(identity ? { identity } : {}),
    command: input.command,
    cwd: input.cwd,
    threadId: input.threadId,
    file: '',
    startedAt,
    status: 'running',
    foreground: true,
    ownerPid: process.pid,
    ownerStartedAt: PROCESS_STARTED_AT,
    generation: GENERATION,
    shellAlive: true,
    shellExited: false,
    treeAlive: true,
    orphaned: false,
    updatedAt: now
  }
  registry.set(id, entry)
  save()
  ensureWatchdogRunning()
  return id
}

function unregisterForegroundProcess(id: string): void {
  const entry = registry.get(id)
  if (!entry) return
  registry.delete(id)
  removedIds.add(id)
  save()
  stopWatchdogIfIdle()
}

function listProcesses(options?: {
  includeEnded?: boolean
  threadId?: string
  includeForeground?: boolean
}): BackgroundProcess[] {
  syncFromDisk()
  const entries = [...registry.values()]
  const needsSnapshot = entries.some(
    (entry) =>
      entry.status === 'running' ||
      (entry.status === 'exited' && !entry.reaped) ||
      entry.orphaned === true
  )
  const snapshot = needsSnapshot ? getEntrySnapshot(entries, 400) : undefined
  const all = entries.map((entry) => refreshStatus(entry, snapshot))
  const visibleEntries = options?.includeForeground
    ? all
    : all.filter((entry) => entry.foreground !== true)
  // A thread only ever sees its own shells: entries without a thread stay
  // visible to unfiltered callers (shutdown sweep, stop by id) but never leak
  // into another conversation.
  const scoped =
    typeof options?.threadId === 'string' && options.threadId
      ? visibleEntries.filter((entry) => entry.threadId === options.threadId)
      : visibleEntries
  const visible = options?.includeEnded
    ? scoped
    : scoped.filter((entry) => entry.status === 'running' || entry.orphaned === true)
  return visible.sort((a, b) => b.startedAt - a.startedAt)
}

function threadMatches(
  entry: BackgroundProcess,
  options?: { threadId?: string } | string
): boolean {
  const threadId =
    typeof options === 'string'
      ? options
      : options && typeof options.threadId === 'string'
        ? options.threadId
        : undefined
  if (!threadId) return true
  return entry.threadId === threadId
}

function getProcess(
  id: string,
  options?: { threadId?: string } | string
): BackgroundProcess | null {
  syncFromDisk()
  const entry = registry.get(id)
  if (!entry) return null
  if (!threadMatches(entry, options)) return null
  return refreshStatus(entry)
}

function getProcessAdmin(id: string): BackgroundProcess | null {
  syncFromDisk()
  const entry = registry.get(id)
  if (!entry) return null
  return refreshStatus(entry)
}

function destroyActiveChild(id: string): void {
  const active = activeChildren.get(id)
  if (!active) return
  activeChildren.delete(id)
  try {
    active.child?.stdout?.destroy()
  } catch {
    /* ignore */
  }
  try {
    active.child?.stderr?.destroy()
  } catch {
    /* ignore */
  }
  try {
    active.writer?.destroy()
  } catch {
    /* ignore */
  }
}

function describeBlockedReason(reason: string): string {
  if (reason === 'protected') return 'protegido'
  if (reason === 'identity_missing') return 'identidade ausente'
  if (reason === 'identity_mismatch') return 'identidade divergente'
  return reason
}

function buildStopError(entry: BackgroundProcess, result: any): string {
  const blocked = Array.isArray(result?.blocked) && result.blocked.length > 0
    ? result.blocked
        .map((item: any) => `${item.pid}:${describeBlockedReason(String(item.reason || ''))}`)
        .join(', ')
    : ''
  const survived = Array.isArray(result?.survivedPids) && result.survivedPids.length > 0
    ? result.survivedPids.join(', ')
    : ''
  const details = [
    result?.snapshotError ? `snapshot: ${result.snapshotError}` : '',
    blocked ? `bloqueados: ${blocked}` : '',
    survived ? `vivos: ${survived}` : ''
  ]
    .filter(Boolean)
    .join('; ')
  return `Não foi possível confirmar o encerramento do processo ${entry.id}${details ? ` (${details})` : ''}.`
}

type StopResult = { ok: boolean; process?: BackgroundProcess; error?: string }

function finishStop(entry: BackgroundProcess): StopResult {
  entry.status = 'stopped'
  entry.endedAt = entry.endedAt || Date.now()
  entry.reaped = true
  entry.orphaned = false
  entry.treeAlive = false
  entry.shellAlive = false
  entry.lastStopError = undefined
  entry.updatedAt = Date.now()
  destroyActiveChild(entry.id)
  save()
  stopWatchdogIfIdle()
  return { ok: true, process: entry }
}

function canAttemptStop(entry: BackgroundProcess): string | null {
  if (entry.status === 'stopped' && entry.reaped) {
    return `Processo ${entry.id} já está encerrado.`
  }
  if (entry.status === 'exited' && entry.reaped) {
    return `Processo ${entry.id} já está finalizado.`
  }
  return null
}

function stopProcess(
  id: string,
  options?: { threadId?: string; graceful?: boolean; graceMs?: number; force?: boolean }
): StopResult {
  const entry = getProcess(id, { threadId: options?.threadId })
  if (!entry) return { ok: false, error: `Processo ${id} não encontrado.` }
  const blockedReason = canAttemptStop(entry)
  if (blockedReason) return { ok: false, error: blockedReason }

  const remembered = getRememberedIdentities(entry)
  const result = killTree(entry.pid, remembered, undefined, {
    rootIdentity: entry.identity,
    graceful: options?.graceful !== false,
    graceMs: options?.graceMs,
    force: options?.force === true
  })
  if (!result.ok) {
    entry.lastStopError = buildStopError(entry, result)
    entry.updatedAt = Date.now()
    save()
    return { ok: false, error: entry.lastStopError, process: entry }
  }
  return finishStop(entry)
}

async function stopProcessAsync(
  id: string,
  options?: { threadId?: string; graceful?: boolean; graceMs?: number; force?: boolean }
): Promise<StopResult> {
  const entry = getProcess(id, { threadId: options?.threadId })
  if (!entry) return { ok: false, error: `Processo ${id} não encontrado.` }
  const blockedReason = canAttemptStop(entry)
  if (blockedReason) return { ok: false, error: blockedReason }

  const remembered = getRememberedIdentities(entry)
  const result = await killTreeAsync(entry.pid, remembered, undefined, {
    rootIdentity: entry.identity,
    graceful: options?.graceful !== false,
    graceMs: options?.graceMs,
    force: options?.force === true
  })
  if (!result.ok) {
    entry.lastStopError = buildStopError(entry, result)
    entry.updatedAt = Date.now()
    save()
    return { ok: false, error: entry.lastStopError, process: entry }
  }
  return finishStop(entry)
}

/**
 * Kills every process this extension started. Called when the worker shuts down
 * (app quit, extension reload) so a dev server never outlives the app that
 * started it.
 */
function stopAllProcesses(): number {
  syncFromDisk()
  const snapshot = getProcessSnapshotSync({ force: true, ttlMs: 0 })
  const pairs = snapshot.ok ? snapshot.pairs : undefined
  const running = [...registry.values()].filter(
    (entry) => entry.status !== 'stopped' && (!entry.reaped || isEntryAlive(entry, snapshot))
  )
  try {
    const { killActiveForegroundProcesses } = require('./process-runner.ts')
    killActiveForegroundProcesses(pairs)
  } catch {
    /* foreground cleanup is best-effort */
  }

  let stopped = 0
  for (const entry of running) {
    const remembered = getRememberedIdentities(entry)
    const result = killTree(entry.pid, remembered, pairs, {
      rootIdentity: entry.identity,
      graceful: true,
      graceMs: 200,
      force: false
    })
    if (result.ok) {
      entry.status = 'stopped'
      entry.endedAt = entry.endedAt || Date.now()
      entry.reaped = true
      entry.orphaned = false
      entry.treeAlive = false
      entry.shellAlive = false
      entry.updatedAt = Date.now()
      destroyActiveChild(entry.id)
      stopped += 1
    } else {
      entry.lastStopError = buildStopError(entry, result)
      entry.updatedAt = Date.now()
    }
  }
  if (stopped > 0 || running.length > 0) save()
  stopWatchdogIfIdle(true)
  return stopped
}

function scheduleReapContinuation(): void {
  if (reapContinuationTimer) return
  reapContinuationTimer = setTimeout(() => {
    reapContinuationTimer = null
    try {
      reapOrphanedProcesses()
    } catch {
      /* best-effort */
    }
  }, 250)
  if (typeof (reapContinuationTimer as any).unref === 'function') {
    ;(reapContinuationTimer as any).unref()
  }
}

/**
 * Reaps processes left running by a previous worker generation.
 *
 * Every un-reaped entry is swept, including ones already marked exited: a shell
 * such as `powershell -Command "npm run dev"` returns while the script keeps
 * serving, so the recorded pid is dead and the real process only shows up
 * through its descendants or remembered pids.
 *
 * Entries owned by another live worker are never touched. Work runs in batches
 * with a time budget; remaining entries stay pending and are resumed shortly.
 */
function reapOrphanedProcesses(): number {
  syncFromDisk()
  const snapshot = getProcessSnapshotSync({ force: true, ttlMs: 0 })
  if (!snapshot.ok) return 0
  const pairs = snapshot.pairs

  const candidates = [...registry.values()]
    .filter((entry) => entry.status !== 'stopped' && entry.reaped !== true)
    .filter((entry) => {
      if (entry.ownerPid === process.pid && entry.generation === GENERATION) return false
      if (entry.ownerPid && entry.ownerPid !== process.pid) {
        if (isOwnerAlive(entry, snapshot)) return false
      }
      return true
    })
    .sort((a, b) => a.startedAt - b.startedAt)

  if (candidates.length === 0) return 0

  const deadline = Date.now() + MAX_REAP_BUDGET_MS
  let stopped = 0
  let dirty = false
  let index = 0

  while (index < candidates.length && Date.now() < deadline) {
    const batch = candidates.slice(index, index + MAX_REAP_ENTRIES)
    index += batch.length
    for (const entry of batch) {
      if (entry.status === 'stopped' || entry.reaped) continue
      const remembered = getRememberedIdentities(entry)
      const result = killTree(entry.pid, remembered, pairs, {
        rootIdentity: entry.identity,
        graceful: false,
        force: true,
        confirmMs: 300
      })
      if (!result.ok) {
        entry.lastStopError = buildStopError(entry, result)
        entry.updatedAt = Date.now()
        dirty = true
        continue
      }
      if (result.killed > 0) {
        entry.status = 'stopped'
      } else if (entry.status === 'running' || entry.orphaned === true) {
        entry.status = 'exited'
      }
      entry.endedAt = entry.endedAt || Date.now()
      entry.reaped = true
      entry.orphaned = false
      entry.treeAlive = false
      entry.shellAlive = false
      entry.lastStopError = undefined
      entry.updatedAt = Date.now()
      destroyActiveChild(entry.id)
      stopped += 1
      dirty = true
    }
  }

  if (index < candidates.length) scheduleReapContinuation()
  if (dirty) save()
  stopWatchdogIfIdle()
  return stopped
}

function clampReadBytes(maxBytes: number | undefined): number {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return MAX_OUTPUT_BYTES
  }
  return Math.min(MAX_READ_LIMIT_BYTES, Math.max(1, Math.floor(maxBytes)))
}

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  let index = buf.length - 1
  while (index >= 0 && (buf[index] & 0xc0) === 0x80) index -= 1
  if (index < 0) return buf.subarray(0, 0)
  const lead = buf[index]
  let expected = 1
  if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else if (lead < 0x80) expected = 1
  else return buf.subarray(0, index)
  if (index + expected > buf.length) return buf.subarray(0, index)
  return buf
}

function readOutput(
  id: string,
  maxBytes?: number,
  options?: { threadId?: string } | string
): { ok: boolean; output?: string; error?: string } {
  const entry = getProcess(id, options)
  if (!entry) return { ok: false, error: `Processo ${id} não encontrado.` }
  const limit = clampReadBytes(maxBytes)
  let fd: number | null = null
  try {
    const size = fs.statSync(entry.file).size
    if (size <= 0) return { ok: true, output: '' }
    let start = Math.max(0, size - limit)
    fd = fs.openSync(entry.file, 'r')
    const buf = Buffer.alloc(Math.min(limit, size - start))
    let filled = 0
    while (filled < buf.length) {
      const read = fs.readSync(fd, buf, filled, buf.length - filled, start + filled)
      if (read <= 0) break
      filled += read
    }
    let slice: Buffer = buf.subarray(0, filled)
    let skipped = 0
    if (start > 0) {
      while (skipped < slice.length && skipped < 3 && (slice[skipped] & 0xc0) === 0x80) {
        skipped += 1
      }
      slice = slice.subarray(skipped)
    }
    const omitted = start + skipped
    // Drop an incomplete trailing sequence if the writer was mid-character.
    slice = trimIncompleteUtf8Tail(slice)
    const text = slice.toString('utf-8')
    const prefix =
      omitted > 0 ? `[... ${omitted} bytes omitidos no início ...]\n` : ''
    return { ok: true, output: prefix + text }
  } catch (error: any) {
    return { ok: false, error: `Não foi possível ler a saída: ${error?.message || error}` }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* already closed */
      }
    }
  }
}

/** Test seam: clears the in-memory registry without touching the disk store. */
function clearRegistryForTests(): void {
  stopWatchdogIfIdle(true)
  if (reapContinuationTimer) {
    clearTimeout(reapContinuationTimer)
    reapContinuationTimer = null
  }
  registry.clear()
  removedIds.clear()
  activeChildren.clear()
  storeLoaded = true
  storeSignature = getFileSignature(resolveStorePath())
  lastPersistedIds = new Set()
}

module.exports = {
  startBackgroundProcess,
  adoptRunningProcess,
  registerForegroundProcess,
  unregisterForegroundProcess,
  listProcesses,
  getProcess,
  getProcessAdmin,
  stopProcess,
  stopProcessAsync,
  stopAllProcesses,
  reapOrphanedProcesses,
  readOutput,
  clearRegistryForTests
}
