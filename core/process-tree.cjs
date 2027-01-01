/**
 * Process tree inspection and termination helpers.
 *
 * Identity is never trusted from a bare PID: every persisted process records
 * `{ pid, createdAt, executable }` and is revalidated against a fresh OS
 * snapshot before a signal is sent. Unknown or mismatched identities fail
 * closed. Killing never touches the current process or any of its ancestors.
 */
const { execFile, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const SNAPSHOT_TTL_MS = 300
const SNAPSHOT_TIMEOUT_MS = 8000
const TASKKILL_TIMEOUT_MS = 5000
const MAX_DESCENDANTS = 20000
const DEFAULT_GRACE_MS = 400
const CONFIRM_WAIT_MS = 500
const KILL_CONCURRENCY = 4

let cachedSnapshot = null
let inflightSnapshot = null
let lastTreeError = null
let diagnosticsSink = null

function setDiagnosticsSink(fn) {
  diagnosticsSink = typeof fn === 'function' ? fn : null
}

function reportTreeError(message) {
  const text = String(message || 'unknown process tree error')
  lastTreeError = { message: text, at: Date.now() }
  if (diagnosticsSink) {
    try {
      diagnosticsSink(text)
    } catch {
      /* diagnostic sink must never break callers */
    }
  }
}

function getLastProcessTreeError() {
  return lastTreeError
}

function resolvePowerShellExecutable() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const candidate = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  try {
    if (fs.existsSync(candidate)) return candidate
  } catch {
    /* fallback below */
  }
  return 'powershell.exe'
}

function resolveTaskkillExecutable() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const candidate = path.join(systemRoot, 'System32', 'taskkill.exe')
  try {
    if (fs.existsSync(candidate)) return candidate
  } catch {
    /* fallback below */
  }
  return 'taskkill.exe'
}

function parseElapsedSeconds(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN
  const text = value.trim()
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text)
  // [[dd-]hh:]mm:ss
  const match = text.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/)
  if (!match) return NaN
  const days = Number(match[1] || 0)
  const hours = Number(match[2] || 0)
  const minutes = Number(match[3] || 0)
  const seconds = Number(match[4] || 0)
  return days * 86400 + hours * 3600 + minutes * 60 + seconds
}

/** Parses `Get-CimInstance Win32_Process` output: `pid ppid createMs [executable]`. */
function parseWindowsProcessTable(raw) {
  const pairs = []
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S*)\s*(.*)$/)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || pid <= 0) continue
    const created = match[3] ? Number(match[3]) : NaN
    const executable = match[4] ? match[4].trim() : ''
    pairs.push({
      pid,
      ppid,
      createMs: Number.isFinite(created) && created > 0 ? created : undefined,
      executable: executable || undefined,
      state: undefined
    })
  }
  return pairs
}

/** Parses `ps -A -o pid=,ppid=,etime=,stat=,comm=` output. */
function parsePosixProcessTable(raw, now = Date.now()) {
  const pairs = []
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || pid <= 0) continue
    const elapsed = parseElapsedSeconds(match[3])
    const state = match[4]
    const executable = match[5] ? match[5].trim() : ''
    pairs.push({
      pid,
      ppid,
      createMs: Number.isFinite(elapsed) ? now - elapsed * 1000 : undefined,
      executable: executable || undefined,
      state
    })
  }
  return pairs
}

function parseProcStatLine(raw, pid) {
  const text = String(raw || '')
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 0 || close <= open) return null
  const executable = text.slice(open + 1, close)
  const rest = text.slice(close + 2).trim().split(/\s+/)
  if (rest.length < 20) return null
  const state = rest[0]
  const ppid = Number(rest[1])
  const startTicks = Number(rest[19])
  if (!Number.isFinite(ppid) || !Number.isFinite(startTicks)) return null
  return { pid, ppid, state, executable, startTicks }
}

let cachedLinuxClockTicks = null

function resolveLinuxClockTicks() {
  if (cachedLinuxClockTicks !== null) return cachedLinuxClockTicks
  try {
    const out = String(execFileSync('getconf', ['CLK_TCK'], { timeout: 2000 })).trim()
    const parsed = Number(out)
    if (Number.isFinite(parsed) && parsed > 0) {
      cachedLinuxClockTicks = parsed
      return parsed
    }
  } catch {
    /* fallback below */
  }
  cachedLinuxClockTicks = 100
  return 100
}

function readLinuxProcSnapshot(now = Date.now()) {
  const clockTicks = resolveLinuxClockTicks()
  let bootTimeSec = 0
  try {
    const statRaw = fs.readFileSync('/proc/stat', 'utf-8')
    const match = statRaw.match(/^btime\s+(\d+)/m)
    if (match) bootTimeSec = Number(match[1])
  } catch {
    /* no /proc/stat */
  }
  const pairs = []
  let entries = []
  try {
    entries = fs.readdirSync('/proc')
  } catch {
    return pairs
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    try {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8')
      const parsed = parseProcStatLine(raw, pid)
      if (!parsed) continue
      let executable = parsed.executable
      try {
        const link = fs.readlinkSync(`/proc/${pid}/exe`)
        if (link) executable = link
      } catch {
        /* executable may be unreadable for other users */
      }
      const createMs =
        bootTimeSec > 0
          ? Math.round((bootTimeSec + parsed.startTicks / clockTicks) * 1000)
          : undefined
      pairs.push({
        pid,
        ppid: parsed.ppid,
        createMs,
        executable,
        state: parsed.state
      })
    } catch {
      /* process exited while scanning */
    }
  }
  void now
  return pairs
}

function runSnapshotSync(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : SNAPSHOT_TIMEOUT_MS
  if (process.platform === 'win32') {
    const query =
      'Get-CimInstance Win32_Process | ForEach-Object { $c = \'\'; if ($_.CreationDate) { $c = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; "$($_.ProcessId) $($_.ParentProcessId) $c $($_.ExecutablePath)" }'
    try {
      const raw = execFileSync(
        resolvePowerShellExecutable(),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
        {
          encoding: 'utf-8',
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024
        }
      )
      const pairs = parseWindowsProcessTable(raw)
      if (pairs.length === 0) {
        const message = 'Snapshot do Windows retornou tabela de processos vazia.'
        reportTreeError(message)
        return { ok: false, pairs: [], error: message, at: Date.now() }
      }
      return { ok: true, pairs, error: null, at: Date.now() }
    } catch (error) {
      const message = `Falha ao listar processos (Windows): ${error?.message || error}`
      reportTreeError(message)
      return { ok: false, pairs: [], error: message, at: Date.now() }
    }
  }

  try {
    const raw = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,etime=,stat=,comm='], {
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024
    })
    const now = Date.now()
    const pairs = parsePosixProcessTable(raw, now)
    if (pairs.length === 0) throw new Error('ps retornou tabela de processos vazia')
    return { ok: true, pairs, error: null, at: now }
  } catch (psError) {
    if (process.platform === 'linux') {
      const fallback = readLinuxProcSnapshot(Date.now())
      if (fallback.length > 0) {
        const message = `ps falhou; usando /proc como fallback: ${psError?.message || psError}`
        reportTreeError(message)
        return { ok: true, pairs: fallback, error: message, at: Date.now() }
      }
    }
    const message = `Falha ao listar processos (ps): ${psError?.message || psError}`
    reportTreeError(message)
    return { ok: false, pairs: [], error: message, at: Date.now() }
  }
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

async function runSnapshotAsync(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : SNAPSHOT_TIMEOUT_MS
  if (process.platform === 'win32') {
    const query =
      'Get-CimInstance Win32_Process | ForEach-Object { $c = \'\'; if ($_.CreationDate) { $c = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; "$($_.ProcessId) $($_.ParentProcessId) $c $($_.ExecutablePath)" }'
    try {
      const raw = await execFileAsync(
        resolvePowerShellExecutable(),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
        {
          encoding: 'utf-8',
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024
        }
      )
      const pairs = parseWindowsProcessTable(raw)
      if (pairs.length === 0) {
        const message = 'Snapshot do Windows retornou tabela de processos vazia.'
        reportTreeError(message)
        return { ok: false, pairs: [], error: message, at: Date.now() }
      }
      return { ok: true, pairs, error: null, at: Date.now() }
    } catch (error) {
      const message = `Falha ao listar processos (Windows): ${error?.message || error}`
      reportTreeError(message)
      return { ok: false, pairs: [], error: message, at: Date.now() }
    }
  }

  try {
    const raw = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=,etime=,stat=,comm='], {
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024
    })
    const now = Date.now()
    const pairs = parsePosixProcessTable(raw, now)
    if (pairs.length === 0) throw new Error('ps retornou tabela de processos vazia')
    return { ok: true, pairs, error: null, at: now }
  } catch (psError) {
    if (process.platform === 'linux') {
      const fallback = readLinuxProcSnapshot(Date.now())
      if (fallback.length > 0) {
        const message = `ps falhou; usando /proc como fallback: ${psError?.message || psError}`
        reportTreeError(message)
        return { ok: true, pairs: fallback, error: message, at: Date.now() }
      }
    }
    const message = `Falha ao listar processos (ps): ${psError?.message || psError}`
    reportTreeError(message)
    return { ok: false, pairs: [], error: message, at: Date.now() }
  }
}

function getProcessSnapshotSync(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : SNAPSHOT_TTL_MS
  const now = Date.now()
  if (
    options.force !== true &&
    cachedSnapshot &&
    ttlMs > 0 &&
    now - cachedSnapshot.at <= ttlMs
  ) {
    return cachedSnapshot
  }
  const snapshot = runSnapshotSync(options)
  cachedSnapshot = snapshot
  return snapshot
}

function getProcessSnapshotAsync(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : SNAPSHOT_TTL_MS
  const now = Date.now()
  if (
    options.force !== true &&
    cachedSnapshot &&
    ttlMs > 0 &&
    now - cachedSnapshot.at <= ttlMs
  ) {
    return Promise.resolve(cachedSnapshot)
  }
  if (options.force !== true && inflightSnapshot) return inflightSnapshot
  const promise = runSnapshotAsync(options)
    .then((snapshot) => {
      cachedSnapshot = snapshot
      return snapshot
    })
    .finally(() => {
      if (inflightSnapshot === promise) inflightSnapshot = null
    })
  inflightSnapshot = promise
  return promise
}

function clearProcessSnapshotCacheForTests() {
  cachedSnapshot = null
  inflightSnapshot = null
  lastTreeError = null
}

/** Legacy synchronous list helper; returns the pair array (possibly empty on failure). */
function listProcessPairs(options) {
  return getProcessSnapshotSync(options && typeof options === 'object' ? options : {}).pairs
}

async function listProcessPairsAsync(options) {
  const snapshot = await getProcessSnapshotAsync(
    options && typeof options === 'object' ? options : {}
  )
  return snapshot.pairs
}

function isLinuxZombie(pid) {
  if (process.platform !== 'linux') return false
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8')
    const parsed = parseProcStatLine(raw, pid)
    if (!parsed) return false
    return parsed.state === 'Z' || parsed.state === 'X' || parsed.state === 'x'
  } catch {
    return false
  }
}

function isAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  if (isLinuxZombie(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
      return !isLinuxZombie(pid)
    }
    return false
  }
}

function pairIsAlive(pair) {
  // Snapshot-authoritative liveness: the process table entry itself is the
  // evidence. Real liveness is confirmed again before/after signals.
  if (!pair || !Number.isFinite(pair.pid) || pair.pid <= 0) return false
  if (pair.state && /^[ZXzx]/.test(String(pair.state))) return false
  return true
}

function buildProtectedSet(pairs) {
  const protectedPids = new Set([0, 1, process.pid])
  if (Number.isFinite(process.ppid) && process.ppid > 0) protectedPids.add(process.ppid)
  if (Array.isArray(pairs) && pairs.length > 0) {
    const parentByPid = new Map()
    for (const pair of pairs) {
      if (pair && Number.isFinite(pair.pid)) parentByPid.set(pair.pid, pair.ppid)
    }
    let current = process.pid
    const visited = new Set()
    while (Number.isFinite(current) && current > 0 && !visited.has(current)) {
      visited.add(current)
      protectedPids.add(current)
      const parent = parentByPid.get(current)
      if (!Number.isFinite(parent)) break
      current = parent
    }
  }
  return protectedPids
}

/**
 * Every descendant of `rootOrRoots`, parents before their children. No fixed
 * depth limit: a visited set prevents cycles and a generous node cap prevents
 * a pathological process table from stalling shutdown.
 */
function collectDescendants(rootOrRoots, preloadedPairs) {
  const roots = (Array.isArray(rootOrRoots) ? rootOrRoots : [rootOrRoots]).filter(
    (value) => Number.isFinite(value) && value > 0
  )
  if (roots.length === 0) return []

  const pairs = Array.isArray(preloadedPairs) ? preloadedPairs : listProcessPairs()
  const children = new Map()
  for (const pair of pairs) {
    if (!pair || !Number.isFinite(pair.pid) || !Number.isFinite(pair.ppid)) continue
    if (!children.has(pair.ppid)) children.set(pair.ppid, [])
    children.get(pair.ppid).push(pair.pid)
  }

  const found = []
  const seen = new Set(roots)
  let frontier = [...roots]
  while (frontier.length > 0 && found.length < MAX_DESCENDANTS) {
    const next = []
    for (const pid of frontier) {
      for (const child of children.get(pid) || []) {
        if (seen.has(child)) continue
        seen.add(child)
        found.push(child)
        next.push(child)
        if (found.length >= MAX_DESCENDANTS) {
          reportTreeError(`Limite de ${MAX_DESCENDANTS} descendentes atingido ao mapear árvore.`)
          return found
        }
      }
    }
    frontier = next
  }
  return found
}

function identityTolerance(platform = process.platform) {
  return platform === 'win32' ? 2000 : 3500
}

function normalizeExecutable(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const cleaned = value.trim().replace(/^["']|["']$/g, '')
  return path.basename(cleaned).toLowerCase()
}

function createIdentityFromPair(pair) {
  if (!pair || !Number.isFinite(pair.pid) || pair.pid <= 0) return null
  return {
    pid: pair.pid,
    createdAt: Number.isFinite(pair.createMs) ? pair.createMs : Date.now(),
    ...(pair.executable ? { executable: pair.executable } : {}),
    toleranceMs: identityTolerance()
  }
}

function matchIdentity(pair, identity) {
  if (!pair || !identity) return false
  if (!Number.isFinite(pair.pid) || pair.pid !== identity.pid) return false
  if (pair.state && /^[ZXzx]/.test(String(pair.state))) return false
  if (!Number.isFinite(identity.createdAt)) return false
  if (!Number.isFinite(pair.createMs)) return false
  const tolerance =
    Number.isFinite(identity.toleranceMs) && identity.toleranceMs > 0
      ? identity.toleranceMs
      : identityTolerance()
  if (Math.abs(pair.createMs - identity.createdAt) > tolerance) return false
  if (identity.executable && pair.executable) {
    const expected = normalizeExecutable(identity.executable)
    const actual = normalizeExecutable(pair.executable)
    if (expected && actual && expected !== actual) {
      const truncatedMatch =
        (expected.length <= 15 && actual.startsWith(expected.slice(0, 15))) ||
        (actual.length <= 15 && expected.startsWith(actual.slice(0, 15)))
      if (!truncatedMatch) return false
    }
  }
  return true
}

function sleepSync(ms) {
  const wait = Math.max(0, Math.floor(ms))
  if (wait <= 0) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
  } catch {
    const deadline = Date.now() + wait
    while (Date.now() < deadline) {
      /* last resort busy wait */
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.floor(ms))))
}

function taskkillArgs(pid, options = {}) {
  const args = ['/PID', String(pid)]
  if (options.tree === true) args.push('/T')
  if (options.force === true) args.push('/F')
  return args
}

function sendSignalSync(pid, signal, options = {}) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  if (process.platform === 'win32') {
    const force = options.force === true || signal === 'SIGKILL'
    try {
      execFileSync(resolveTaskkillExecutable(), taskkillArgs(pid, { force, tree: options.tree }), {
        stdio: 'ignore',
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS
      })
      return true
    } catch {
      return false
    }
  }
  const nodeSignal = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM'
  if (options.group === true) {
    try {
      process.kill(-pid, nodeSignal)
      return true
    } catch (error) {
      if (error && error.code === 'ESRCH') {
        /* fall through to direct pid */
      }
    }
  }
  try {
    process.kill(pid, nodeSignal)
    return true
  } catch {
    return false
  }
}

function sendSignalAsync(pid, signal, options = {}) {
  if (!Number.isFinite(pid) || pid <= 0) return Promise.resolve(false)
  if (process.platform === 'win32') {
    const force = options.force === true || signal === 'SIGKILL'
    return new Promise((resolve) => {
      execFile(
        resolveTaskkillExecutable(),
        taskkillArgs(pid, { force, tree: options.tree }),
        { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
        (error) => resolve(!error)
      )
    })
  }
  const nodeSignal = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM'
  if (options.group === true) {
    try {
      process.kill(-pid, nodeSignal)
      return Promise.resolve(true)
    } catch (error) {
      if (!(error && error.code === 'ESRCH')) {
        /* fall through to direct pid as well */
      }
    }
  }
  try {
    process.kill(pid, nodeSignal)
    return Promise.resolve(true)
  } catch {
    return Promise.resolve(false)
  }
}

function normalizeRemembered(remembered) {
  if (!Array.isArray(remembered)) return []
  const identities = []
  for (const item of remembered) {
    if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
      identities.push({ pid: item })
    } else if (item && typeof item === 'object' && Number.isFinite(item.pid) && item.pid > 0) {
      identities.push({
        pid: item.pid,
        ...(Number.isFinite(item.createdAt) ? { createdAt: item.createdAt } : {}),
        ...(typeof item.executable === 'string' && item.executable
          ? { executable: item.executable }
          : {}),
        ...(Number.isFinite(item.toleranceMs) ? { toleranceMs: item.toleranceMs } : {})
      })
    }
  }
  return identities
}

function dedupeIdentities(identities) {
  const byPid = new Map()
  for (const identity of identities) {
    if (!identity || !Number.isFinite(identity.pid) || identity.pid <= 0) continue
    const existing = byPid.get(identity.pid)
    if (!existing || (!Number.isFinite(existing.createdAt) && Number.isFinite(identity.createdAt))) {
      byPid.set(identity.pid, identity)
    }
  }
  return [...byPid.values()]
}

function resolveKillTargets(snapshot, rootPid, remembered, options = {}) {
  const pairs = snapshot && snapshot.ok ? snapshot.pairs : null
  if (!pairs) {
    return {
      ok: false,
      snapshotError: snapshot?.error || 'snapshot indisponível',
      targets: [],
      blocked: []
    }
  }

  const protectedPids = buildProtectedSet(pairs)
  const pairByPid = new Map()
  for (const pair of pairs) {
    if (pair && Number.isFinite(pair.pid)) pairByPid.set(pair.pid, pair)
  }

  const rootIdentity =
    options.rootIdentity && typeof options.rootIdentity === 'object'
      ? {
          pid: Number.isFinite(options.rootIdentity.pid) ? options.rootIdentity.pid : rootPid,
          ...(Number.isFinite(options.rootIdentity.createdAt)
            ? { createdAt: options.rootIdentity.createdAt }
            : {}),
          ...(typeof options.rootIdentity.executable === 'string' && options.rootIdentity.executable
            ? { executable: options.rootIdentity.executable }
            : {}),
          ...(Number.isFinite(options.rootIdentity.toleranceMs)
            ? { toleranceMs: options.rootIdentity.toleranceMs }
            : {})
        }
      : Number.isFinite(rootPid) && rootPid > 0
        ? { pid: rootPid }
        : null

  const rememberedIdentities = dedupeIdentities([
    ...normalizeRemembered(remembered),
    ...normalizeRemembered(options.identities)
  ])

  const blocked = []
  const verifiedPairs = new Map()
  const verifyAndAdd = (identity) => {
    if (!identity || !Number.isFinite(identity.pid) || identity.pid <= 0) return
    const pid = identity.pid
    if (protectedPids.has(pid)) {
      blocked.push({ pid, reason: 'protected' })
      return
    }
    const pair = pairByPid.get(pid)
    if (!pair || !pairIsAlive(pair)) return // already dead
    if (!Number.isFinite(identity.createdAt)) {
      if (options.allowUnverified === true) {
        verifiedPairs.set(pid, { pair, identity: createIdentityFromPair(pair) || identity, isRoot: pid === rootPid })
      } else {
        blocked.push({ pid, reason: 'identity_missing' })
      }
      return
    }
    if (!matchIdentity(pair, identity)) {
      blocked.push({ pid, reason: 'identity_mismatch' })
      return
    }
    verifiedPairs.set(pid, { pair, identity, isRoot: pid === rootPid })
  }

  if (rootIdentity) verifyAndAdd(rootIdentity)
  for (const identity of rememberedIdentities) {
    if (rootIdentity && identity.pid === rootIdentity.pid) continue
    verifyAndAdd(identity)
  }

  // Descendants are only derived from identities proven against this snapshot.
  const verifiedRootPids = [...verifiedPairs.values()]
    .filter((entry) => entry.pair && pairIsAlive(entry.pair))
    .map((entry) => entry.pair.pid)
  const descendants = collectDescendants(verifiedRootPids, pairs)
  const orderedPids = []
  for (const pid of descendants.slice().reverse()) orderedPids.push(pid)
  for (const identity of rememberedIdentities.slice().reverse()) {
    if (verifiedPairs.has(identity.pid) && !orderedPids.includes(identity.pid)) {
      orderedPids.push(identity.pid)
    }
  }
  if (rootIdentity && verifiedPairs.has(rootIdentity.pid) && !orderedPids.includes(rootIdentity.pid)) {
    orderedPids.push(rootIdentity.pid)
  }
  for (const entry of verifiedPairs.values()) {
    if (!orderedPids.includes(entry.pair.pid)) orderedPids.push(entry.pair.pid)
  }

  const targets = []
  for (const pid of orderedPids) {
    if (protectedPids.has(pid)) {
      if (!blocked.some((item) => item.pid === pid)) blocked.push({ pid, reason: 'protected' })
      continue
    }
    const pair = pairByPid.get(pid)
    if (!pair || !pairIsAlive(pair)) continue
    const known = verifiedPairs.get(pid)
    const identity =
      known?.identity ||
      createIdentityFromPair(pair) || { pid, createdAt: Date.now(), toleranceMs: identityTolerance() }
    targets.push({
      pid,
      pair,
      identity,
      isRoot: pid === (rootIdentity ? rootIdentity.pid : rootPid),
      aliveBefore: true,
      verified: true,
      gracefulAttempted: false,
      killed: false,
      survived: false,
      error: null
    })
  }

  return { ok: true, snapshotError: null, targets, blocked }
}

function finalizeKillResult(resolved, options = {}) {
  const targets = resolved.targets
  const killedPids = []
  const survivedPids = []
  for (const target of targets) {
    const aliveNow = isAlive(target.pid)
    target.killed = !aliveNow
    target.survived = aliveNow
    if (aliveNow) survivedPids.push(target.pid)
    else killedPids.push(target.pid)
  }
  const blocked = resolved.blocked || []
  return {
    ok: resolved.ok !== false && survivedPids.length === 0 && blocked.length === 0,
    snapshotError: resolved.snapshotError || null,
    killed: killedPids.length,
    killedPids,
    survivedPids,
    blocked,
    targets,
    graceful: options.graceful === true
  }
}

function applyKillSync(resolved, options = {}) {
  const targets = resolved.targets
  if (!targets || targets.length === 0) return finalizeKillResult(resolved, options)

  const forceImmediate = options.force === true
  const graceful = options.graceful === true && !forceImmediate
  const graceMs = Number.isFinite(options.graceMs)
    ? Math.max(0, options.graceMs)
    : DEFAULT_GRACE_MS

  if (graceful) {
    for (const target of targets) {
      target.gracefulAttempted = true
      sendSignalSync(target.pid, 'SIGTERM', {
        force: false,
        group: process.platform !== 'win32' && target.isRoot,
        tree: process.platform === 'win32' && target.isRoot
      })
    }
    const graceDeadline = Date.now() + graceMs
    while (Date.now() < graceDeadline) {
      if (targets.every((target) => !isAlive(target.pid))) break
      sleepSync(40)
    }
  }

  const remaining = targets.filter((target) => isAlive(target.pid))
  for (const target of remaining) {
    sendSignalSync(target.pid, 'SIGKILL', {
      force: true,
      group: process.platform !== 'win32' && target.isRoot,
      tree: process.platform === 'win32' && target.isRoot
    })
  }

  const confirmDeadline = Date.now() + (Number.isFinite(options.confirmMs) ? options.confirmMs : CONFIRM_WAIT_MS)
  while (Date.now() < confirmDeadline) {
    if (targets.every((target) => !isAlive(target.pid))) break
    sleepSync(40)
  }

  return finalizeKillResult(resolved, options)
}

async function applyKillAsync(resolved, options = {}) {
  const targets = resolved.targets
  if (!targets || targets.length === 0) return finalizeKillResult(resolved, options)

  const forceImmediate = options.force === true
  const graceful = options.graceful === true && !forceImmediate
  const graceMs = Number.isFinite(options.graceMs)
    ? Math.max(0, options.graceMs)
    : DEFAULT_GRACE_MS

  const runPool = async (items, limit, fn) => {
    for (let index = 0; index < items.length; index += limit) {
      const batch = items.slice(index, index + limit)
      await Promise.all(batch.map((item) => fn(item)))
    }
  }

  if (graceful) {
    await runPool(targets, KILL_CONCURRENCY, async (target) => {
      target.gracefulAttempted = true
      await sendSignalAsync(target.pid, 'SIGTERM', {
        force: false,
        group: process.platform !== 'win32' && target.isRoot,
        tree: process.platform === 'win32' && target.isRoot
      })
    })
    const graceDeadline = Date.now() + graceMs
    while (Date.now() < graceDeadline) {
      if (targets.every((target) => !isAlive(target.pid))) break
      await delay(40)
    }
  }

  const remaining = targets.filter((target) => isAlive(target.pid))
  await runPool(remaining, KILL_CONCURRENCY, async (target) => {
    await sendSignalAsync(target.pid, 'SIGKILL', {
      force: true,
      group: process.platform !== 'win32' && target.isRoot,
      tree: process.platform === 'win32' && target.isRoot
    })
  })

  const confirmDeadline =
    Date.now() + (Number.isFinite(options.confirmMs) ? options.confirmMs : CONFIRM_WAIT_MS)
  while (Date.now() < confirmDeadline) {
    if (targets.every((target) => !isAlive(target.pid))) break
    await delay(40)
  }

  return finalizeKillResult(resolved, options)
}

function snapshotForKillSync(rootPid, remembered, preloadedPairs, options = {}) {
  if (Array.isArray(preloadedPairs)) {
    return { ok: true, pairs: preloadedPairs, error: null, at: Date.now() }
  }
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : SNAPSHOT_TTL_MS
  let snapshot = getProcessSnapshotSync({ ttlMs })
  if (!snapshot.ok) return snapshot
  const tracked = [rootPid, ...normalizeRemembered(remembered).map((item) => item.pid)].filter(
    (pid) => Number.isFinite(pid) && pid > 0
  )
  if (tracked.some((pid) => !snapshot.pairs.some((pair) => pair.pid === pid))) {
    snapshot = getProcessSnapshotSync({ force: true })
  }
  return snapshot
}

async function snapshotForKillAsync(rootPid, remembered, preloadedPairs, options = {}) {
  if (Array.isArray(preloadedPairs)) {
    return { ok: true, pairs: preloadedPairs, error: null, at: Date.now() }
  }
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : SNAPSHOT_TTL_MS
  let snapshot = await getProcessSnapshotAsync({ ttlMs })
  if (!snapshot.ok) return snapshot
  const tracked = [rootPid, ...normalizeRemembered(remembered).map((item) => item.pid)].filter(
    (pid) => Number.isFinite(pid) && pid > 0
  )
  if (tracked.some((pid) => !snapshot.pairs.some((pair) => pair.pid === pid))) {
    snapshot = await getProcessSnapshotAsync({ force: true })
  }
  return snapshot
}

/**
 * Structured synchronous tree kill.
 *
 * @param {number} root
 * @param {Array<number|{pid:number,createdAt?:number,executable?:string,toleranceMs?:number}>} remembered
 * @param {Array<{pid:number,ppid:number}>} [preloadedPairs]
 * @param {{rootIdentity?:object,identities?:any[],graceful?:boolean,graceMs?:number,force?:boolean,ttlMs?:number,confirmMs?:number,allowUnverified?:boolean}} [options]
 */
function killTree(root, remembered, preloadedPairs, options = {}) {
  const snapshot = snapshotForKillSync(root, remembered, preloadedPairs, options)
  const resolved = resolveKillTargets(snapshot, root, remembered, options)
  return applyKillSync(resolved, options)
}

async function killTreeAsync(root, remembered, preloadedPairs, options = {}) {
  const snapshot = await snapshotForKillAsync(root, remembered, preloadedPairs, options)
  const resolved = resolveKillTargets(snapshot, root, remembered, options)
  return applyKillAsync(resolved, options)
}

function killOne(pid, options = {}) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  if (!isAlive(pid)) return false
  if (options && options.identity) {
    const snapshot = getProcessSnapshotSync({ force: true, ttlMs: 0 })
    const resolved = resolveKillTargets(snapshot, pid, [], {
      rootIdentity: options.identity,
      graceful: options.graceful,
      graceMs: options.graceMs,
      force: options.force
    })
    const result = applyKillSync(resolved, options)
    return result.killed > 0 && result.ok
  }
  return sendSignalSync(pid, 'SIGKILL', { force: true, tree: options?.tree !== false })
}

async function killOneAsync(pid, options = {}) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  if (!isAlive(pid)) return false
  if (options && options.identity) {
    const snapshot = await getProcessSnapshotAsync({ force: true, ttlMs: 0 })
    const resolved = resolveKillTargets(snapshot, pid, [], {
      rootIdentity: options.identity,
      graceful: options.graceful,
      graceMs: options.graceMs,
      force: options.force
    })
    const result = await applyKillAsync(resolved, options)
    return result.killed > 0 && result.ok
  }
  return sendSignalAsync(pid, 'SIGKILL', { force: true, tree: options?.tree !== false })
}

module.exports = {
  killTree,
  killTreeAsync,
  killOne,
  killOneAsync,
  collectDescendants,
  listProcessPairs,
  listProcessPairsAsync,
  isAlive,
  parseWindowsProcessTable,
  parsePosixProcessTable,
  parseElapsedSeconds,
  parseProcStatLine,
  getProcessSnapshotSync,
  getProcessSnapshotAsync,
  clearProcessSnapshotCacheForTests,
  setDiagnosticsSink,
  getLastProcessTreeError,
  identityTolerance,
  matchIdentity,
  createIdentityFromPair,
  buildProtectedSet,
  resolveKillTargets
}
