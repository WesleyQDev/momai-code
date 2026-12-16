const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { resolveExtensionStorageDir } = require('./storage.ts')
const { normalizePath, validatePerimeter } = require('./perimeter.ts')
import type {
  FileCheckpoint,
  CheckpointMetadata,
  RollbackOptions,
  RollbackResult,
  RollbackErrorInfo,
  MomAiCodeStorageState
} from './types.ts'

const STORE_FILE_NAME = 'edit-checkpoints.json'
const JOURNAL_SUFFIX = '.journal'
const MAX_STORE_BYTES = 24 * 1024 * 1024
const MAX_CHECKPOINT_CONTENT_BYTES = 24 * 1024 * 1024
const MAX_STORE_LOAD_BYTES = MAX_STORE_BYTES + 1024 * 1024
const MAX_CHECKPOINTS = 500
const MAX_CHECKPOINTS_TOTAL = MAX_CHECKPOINTS
const MAX_CHECKPOINTS_PER_THREAD = 100
const CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_JOURNAL_BYTES = 1024 * 1024
const LOCK_RETRY_MS = 10
const LOCK_TIMEOUT_MS = 2000
const LOCK_STALE_MS = 15000

const checkpoints: FileCheckpoint[] = []
let loadedStorePath: string | null = null
let lastDiskSignature: string | null = null
let needsCompaction = false

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codedError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code?: string }
  err.code = code
  return err
}

function resolveStorePath(): string {
  return path.join(resolveExtensionStorageDir(), STORE_FILE_NAME)
}

function statOrNull(filePath: string): { mtimeMs: number; size: number } | null {
  try {
    const st = fs.statSync(filePath)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

function readDiskSignature(storePath: string): string {
  const snap = statOrNull(storePath)
  const journal = statOrNull(storePath + JOURNAL_SUFFIX)
  const snapPart = snap ? `${snap.mtimeMs}:${snap.size}` : '-'
  const journalPart = journal ? `${journal.mtimeMs}:${journal.size}` : '-'
  return `${snapPart}|${journalPart}`
}

function sleepSync(ms: number): void {
  try {
    const buffer = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(buffer, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      /* bounded busy wait fallback */
    }
  }
}

function acquireLock(lockPath: string): () => void {
  const dir = path.dirname(lockPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, `${process.pid}:${Date.now()}`, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      return () => {
        try {
          fs.unlinkSync(lockPath)
        } catch {
          /* lock already gone */
        }
      }
    } catch (err) {
      const code = isRecord(err) ? err.code : undefined
      if (code !== 'EEXIST') throw err
      try {
        const st = fs.statSync(lockPath)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try {
            fs.unlinkSync(lockPath)
          } catch {
            /* another process took it */
          }
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        throw codedError('checkpoint_store_busy', 'Timeout aguardando lock do armazenamento de checkpoints.')
      }
      sleepSync(LOCK_RETRY_MS)
    }
  }
}

function withStoreLock<T>(fn: () => T): T {
  const storePath = resolveStorePath()
  const release = acquireLock(`${storePath}.lock`)
  try {
    return fn()
  } finally {
    release()
  }
}

function quarantineFile(filePath: string, label: string): void {
  try {
    if (!fs.existsSync(filePath)) return
    const destination = `${filePath}.corrupt-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    try {
      fs.renameSync(filePath, destination)
    } catch {
      fs.copyFileSync(filePath, destination)
      try {
        fs.unlinkSync(filePath)
      } catch {
        /* leave source in place if it cannot be removed */
      }
    }
    console.warn(`[momai-code] ${label} corrompido foi isolado em ${destination}.`)
  } catch (err) {
    console.warn(
      `[momai-code] Falha ao isolar ${label} corrompido: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

function optionalField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function validateCheckpoint(raw: unknown): FileCheckpoint | null {
  if (!isRecord(raw)) return null
  const id = optionalField(raw.id)
  const threadId = optionalField(raw.threadId)
  if (!id || !threadId) return null
  if (typeof raw.filePath !== 'string' || !raw.filePath.trim()) return null
  if (typeof raw.timestamp !== 'number' || !Number.isFinite(raw.timestamp) || raw.timestamp < 0) {
    return null
  }
  if (!Object.prototype.hasOwnProperty.call(raw, 'previousContent')) return null
  if (raw.previousContent !== null && typeof raw.previousContent !== 'string') return null
  if (typeof raw.previousContent === 'string') {
    if (Buffer.byteLength(raw.previousContent, 'utf8') > MAX_CHECKPOINT_CONTENT_BYTES) {
      return null
    }
  }
  const entry: FileCheckpoint = {
    id,
    threadId,
    timestamp: raw.timestamp,
    filePath: raw.filePath,
    previousContent: raw.previousContent as string | null
  }
  const messageId = optionalField(raw.messageId)
  if (messageId) entry.messageId = messageId
  const projectId = optionalField(raw.projectId)
  if (projectId) entry.projectId = projectId
  const projectPath = optionalField(raw.projectPath)
  if (projectPath) entry.projectPath = projectPath
  const rootPath = optionalField(raw.rootPath)
  if (rootPath) entry.rootPath = rootPath
  return entry
}

function readSnapshot(storePath: string): { entries: FileCheckpoint[]; corrupt: boolean; skipped: number } {
  if (!fs.existsSync(storePath)) return { entries: [], corrupt: false, skipped: 0 }
  let stat: { size: number }
  try {
    stat = fs.statSync(storePath)
  } catch {
    return { entries: [], corrupt: false, skipped: 0 }
  }
  if (stat.size > MAX_STORE_LOAD_BYTES) {
    console.warn(`[momai-code] loja de checkpoints excede o teto (${stat.size} bytes); ignorando.`)
    quarantineFile(storePath, 'snapshot de checkpoints')
    return { entries: [], corrupt: true, skipped: 0 }
  }
  let parsed: unknown
  try {
    const text = fs.readFileSync(storePath, 'utf8')
    parsed = JSON.parse(text)
  } catch {
    quarantineFile(storePath, 'snapshot de checkpoints')
    return { entries: [], corrupt: true, skipped: 0 }
  }
  if (!Array.isArray(parsed)) {
    quarantineFile(storePath, 'snapshot de checkpoints')
    return { entries: [], corrupt: true, skipped: 0 }
  }
  const entries: FileCheckpoint[] = []
  let skipped = 0
  const seen = new Set<string>()
  for (const item of parsed) {
    const entry = validateCheckpoint(item)
    if (!entry || seen.has(entry.id)) {
      skipped++
      continue
    }
    seen.add(entry.id)
    entries.push(entry)
  }
  return { entries, corrupt: false, skipped }
}

function applyJournal(storePath: string, target: FileCheckpoint[]): { skipped: number } {
  const journalPath = storePath + JOURNAL_SUFFIX
  if (!fs.existsSync(journalPath)) return { skipped: 0 }
  let skipped = 0
  try {
    const stat = fs.statSync(journalPath)
    if (stat.size > MAX_STORE_LOAD_BYTES) {
      console.warn(`[momai-code] journal de checkpoints excede o teto (${stat.size} bytes); ignorando.`)
      quarantineFile(journalPath, 'journal de checkpoints')
      return { skipped: 0 }
    }
    const text = fs.readFileSync(journalPath, 'utf8')
    const lines = text.split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let op: unknown
      try {
        op = JSON.parse(trimmed)
      } catch {
        skipped++
        continue
      }
      if (!isRecord(op) || typeof op.op !== 'string') {
        skipped++
        continue
      }
      if (op.op === 'add') {
        const entry = validateCheckpoint(op.entry)
        if (!entry) {
          skipped++
          continue
        }
        if (!target.some((existing) => existing.id === entry.id)) {
          target.push(entry)
        }
      } else if (op.op === 'remove') {
        const id = optionalField(op.id)
        if (!id) {
          skipped++
          continue
        }
        for (let i = target.length - 1; i >= 0; i--) {
          if (target[i].id === id) target.splice(i, 1)
        }
      } else if (op.op === 'clear') {
        const threadId = op.threadId
        if (threadId === undefined || threadId === null) {
          target.length = 0
        } else if (typeof threadId === 'string' && threadId.trim()) {
          for (let i = target.length - 1; i >= 0; i--) {
            if (target[i].threadId === threadId.trim()) target.splice(i, 1)
          }
        } else {
          skipped++
        }
      } else {
        skipped++
      }
    }
  } catch (err) {
    console.warn(
      `[momai-code] Falha ao ler journal de checkpoints: ${err instanceof Error ? err.message : String(err)}`
    )
  }
  return { skipped }
}

function pruneCheckpointsLocked(now: number): string[] {
  const removeIndexes = new Set<number>()
  // Expire old entries.
  for (let i = 0; i < checkpoints.length; i++) {
    const cp = checkpoints[i]
    if (!Number.isFinite(cp.timestamp) || cp.timestamp < now - CHECKPOINT_TTL_MS) {
      removeIndexes.add(i)
    }
  }
  // Per-thread quota: keep the newest entries of each thread.
  const perThreadCount = new Map<string, number>()
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    if (removeIndexes.has(i)) continue
    const cp = checkpoints[i]
    const count = (perThreadCount.get(cp.threadId) || 0) + 1
    if (count > MAX_CHECKPOINTS_PER_THREAD) {
      removeIndexes.add(i)
    } else {
      perThreadCount.set(cp.threadId, count)
    }
  }
  // Global cap: evict the oldest remaining entries.
  let remaining = checkpoints.length - removeIndexes.size
  while (remaining > MAX_CHECKPOINTS_TOTAL) {
    let oldestIndex = -1
    let oldestTimestamp = Infinity
    for (let i = 0; i < checkpoints.length; i++) {
      if (removeIndexes.has(i)) continue
      if (checkpoints[i].timestamp < oldestTimestamp) {
        oldestTimestamp = checkpoints[i].timestamp
        oldestIndex = i
      }
    }
    if (oldestIndex < 0) break
    removeIndexes.add(oldestIndex)
    remaining--
  }
  if (removeIndexes.size === 0) return []
  const removedIds: string[] = []
  const kept: FileCheckpoint[] = []
  for (let i = 0; i < checkpoints.length; i++) {
    if (removeIndexes.has(i)) removedIds.push(checkpoints[i].id)
    else kept.push(checkpoints[i])
  }
  checkpoints.length = 0
  checkpoints.push(...kept)
  return removedIds
}

function loadStoreFromDisk(storePath: string): void {
  checkpoints.length = 0
  const snapshot = readSnapshot(storePath)
  if (snapshot.corrupt) {
    quarantineFile(storePath + JOURNAL_SUFFIX, 'journal de checkpoints')
  } else {
    checkpoints.push(...snapshot.entries)
    const journal = applyJournal(storePath, checkpoints)
    if (snapshot.skipped > 0 || journal.skipped > 0) {
      console.warn(
        `[momai-code] ${snapshot.skipped + journal.skipped} checkpoint(s) inválido(s) ignorado(s) na leitura.`
      )
    }
  }
  const pruned = pruneCheckpointsLocked(Date.now())
  needsCompaction = pruned.length > 0
  if (pruned.length > 0) {
    console.warn(`[momai-code] ${pruned.length} checkpoint(s) expirado(s)/excedente(s) removido(s).`)
  }
  lastDiskSignature = readDiskSignature(storePath)
}

function ensureLoaded(): void {
  const storePath = resolveStorePath()
  if (loadedStorePath === storePath) return
  loadedStorePath = storePath
  needsCompaction = false
  lastDiskSignature = null
  loadStoreFromDisk(storePath)
}

function syncFromDiskIfChangedLocked(): void {
  ensureLoaded()
  const storePath = resolveStorePath()
  if (storePath !== loadedStorePath) {
    ensureLoaded()
    return
  }
  const signature = readDiskSignature(storePath)
  if (lastDiskSignature !== null && signature !== lastDiskSignature) {
    loadStoreFromDisk(storePath)
  }
}

function writeSnapshotLocked(storePath: string): void {
  let payload = JSON.stringify(checkpoints)
  while (Buffer.byteLength(payload, 'utf8') > MAX_STORE_BYTES && checkpoints.length > 0) {
    const removeCount = Math.max(1, Math.ceil(checkpoints.length * 0.1))
    let remainingRemove = removeCount
    while (remainingRemove > 0 && checkpoints.length > 0) {
      let oldestIndex = 0
      for (let i = 1; i < checkpoints.length; i++) {
        if (checkpoints[i].timestamp < checkpoints[oldestIndex].timestamp) oldestIndex = i
      }
      checkpoints.splice(oldestIndex, 1)
      remainingRemove--
    }
    payload = JSON.stringify(checkpoints)
  }
  const dir = path.dirname(storePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (fs.existsSync(storePath)) {
    try {
      fs.copyFileSync(storePath, `${storePath}.bak`)
    } catch {
      /* backup is best-effort */
    }
  }
  const tmpPath = `${storePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  const fd = fs.openSync(tmpPath, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, payload, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmpPath, storePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* tmp may not exist */
    }
    throw err
  }
  try {
    const dfd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(dfd)
    } finally {
      fs.closeSync(dfd)
    }
  } catch {
    /* directory fsync is not supported on every platform */
  }
  try {
    fs.unlinkSync(storePath + JOURNAL_SUFFIX)
  } catch {
    /* no journal to remove */
  }
  lastDiskSignature = readDiskSignature(storePath)
  needsCompaction = false
}

function appendJournalLocked(storePath: string, ops: Array<Record<string, unknown>>): void {
  if (!fs.existsSync(storePath)) {
    writeSnapshotLocked(storePath)
    return
  }
  const journalPath = storePath + JOURNAL_SUFFIX
  fs.mkdirSync(path.dirname(journalPath), { recursive: true, mode: 0o700 })
  const lines = ops.map((op) => JSON.stringify(op)).join('\n') + '\n'
  const fd = fs.openSync(journalPath, 'a', 0o600)
  try {
    try {
      fs.writeFileSync(fd, lines, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch (err) {
    throw err
  }
  lastDiskSignature = readDiskSignature(storePath)
  const journalStat = statOrNull(journalPath)
  if (journalStat && journalStat.size > MAX_JOURNAL_BYTES) {
    writeSnapshotLocked(storePath)
  }
}

function recordCheckpoint(
  threadId: string,
  filePath: string,
  previousContent: string | null,
  messageId?: string,
  metadata?: CheckpointMetadata
): FileCheckpoint | null {
  ensureLoaded()
  if (typeof filePath !== 'string' || !filePath.trim()) {
    console.warn('[momai-code] checkpoint recusado: filePath inválido.')
    return null
  }
  if (previousContent !== null && typeof previousContent !== 'string') {
    console.warn('[momai-code] checkpoint recusado: previousContent inválido.')
    return null
  }
  if (
    typeof previousContent === 'string' &&
    Buffer.byteLength(previousContent, 'utf8') > MAX_CHECKPOINT_CONTENT_BYTES
  ) {
    console.warn('[momai-code] checkpoint recusado: conteúdo anterior excede o teto de 24 MB.')
    return null
  }
  let normalizedMessageId: string | undefined
  if (messageId !== undefined && messageId !== null) {
    if (typeof messageId !== 'string') {
      console.warn('[momai-code] checkpoint recusado: messageId inválido.')
      return null
    }
    normalizedMessageId = messageId.trim() || undefined
  }
  const tid = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : 'default'
  const entry: FileCheckpoint = {
    id: `chk_${crypto.randomUUID()}`,
    threadId: tid,
    ...(normalizedMessageId ? { messageId: normalizedMessageId } : {}),
    timestamp: Date.now(),
    filePath,
    previousContent
  }
  if (metadata && typeof metadata === 'object') {
    const projectId = optionalField(metadata.projectId)
    if (projectId) entry.projectId = projectId
    const projectPath = optionalField(metadata.projectPath)
    if (projectPath) entry.projectPath = projectPath
    const rootPath = optionalField(metadata.rootPath)
    if (rootPath) entry.rootPath = rootPath
  }

  try {
    withStoreLock(() => {
      syncFromDiskIfChangedLocked()
      checkpoints.push(entry)
      const removedIds = pruneCheckpointsLocked(Date.now())
      const storePath = resolveStorePath()
      if (needsCompaction || !fs.existsSync(storePath)) {
        writeSnapshotLocked(storePath)
      } else {
        const ops: Array<Record<string, unknown>> = removedIds.map((id) => ({
          op: 'remove',
          id
        }))
        ops.push({ op: 'add', entry })
        appendJournalLocked(storePath, ops)
      }
    })
  } catch (err) {
    console.warn(
      `[momai-code] Falha ao persistir checkpoint: ${err instanceof Error ? err.message : String(err)}`
    )
    if (!checkpoints.some((cp) => cp.id === entry.id)) {
      checkpoints.push(entry)
      pruneCheckpointsLocked(Date.now())
    }
  }
  return { ...entry }
}

function syncForRead(): void {
  ensureLoaded()
  try {
    syncFromDiskIfChangedLocked()
    if (pruneCheckpointsLocked(Date.now()).length > 0) {
      needsCompaction = true
    }
  } catch (err) {
    console.warn(
      `[momai-code] Falha ao sincronizar leitura de checkpoints: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

function getCheckpoints(threadId?: string): FileCheckpoint[] {
  syncForRead()
  const source = threadId ? checkpoints.filter((cp) => cp.threadId === threadId) : checkpoints
  return source.map((cp) => ({ ...cp }))
}

function getCheckpointById(id: string): FileCheckpoint | null {
  syncForRead()
  if (!id) return null
  const found = checkpoints.find((checkpoint) => checkpoint.id === id)
  return found ? { ...found } : null
}

function clearCheckpoints(threadId?: string): void {
  ensureLoaded()
  const applyClear = () => {
    if (!threadId) {
      checkpoints.length = 0
      return
    }
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      if (checkpoints[i].threadId === threadId) checkpoints.splice(i, 1)
    }
  }
  try {
    withStoreLock(() => {
      syncFromDiskIfChangedLocked()
      applyClear()
      writeSnapshotLocked(resolveStorePath())
    })
  } catch (err) {
    console.warn(
      `[momai-code] Falha ao persistir limpeza de checkpoints: ${err instanceof Error ? err.message : String(err)}`
    )
    applyClear()
  }
}

function pathsEqual(a: string, b: string): boolean {
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

function parseTimestampCutoff(timestamp: unknown): number | null {
  if (timestamp === undefined || timestamp === null) return null
  let parsed: number
  if (typeof timestamp === 'number') {
    parsed = timestamp
  } else if (typeof timestamp === 'string') {
    const trimmed = timestamp.trim()
    if (!trimmed) throw codedError('invalid_rollback_timestamp', 'Timestamp de reversão vazio ou inválido.')
    parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed)
  } else {
    throw codedError('invalid_rollback_timestamp', 'Timestamp de reversão deve ser string ISO ou número em ms.')
  }
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw codedError('invalid_rollback_timestamp', 'Timestamp de reversão inválido; nenhuma alteração foi revertida.')
  }
  return parsed
}

function normalizeMessageId(messageId: unknown): string | undefined {
  if (messageId === undefined || messageId === null) return undefined
  if (typeof messageId !== 'string' || !messageId.trim()) {
    throw codedError('invalid_rollback_message_id', 'messageId de reversão inválido.')
  }
  return messageId.trim()
}

interface CheckpointTargetValidation {
  ok: boolean
  path: string
  error?: string
}

function validateCheckpointTarget(
  cp: FileCheckpoint,
  state: MomAiCodeStorageState | undefined,
  threadId: string
): CheckpointTargetValidation {
  if (!state) return { ok: true, path: cp.filePath }
  try {
    const perimeter = validatePerimeter(cp.filePath, state, undefined, threadId)
    const canonical = perimeter.canonicalPath
    const lexical = normalizePath(cp.filePath)
    if (!pathsEqual(canonical, lexical)) {
      return {
        ok: false,
        path: canonical,
        error: `Destino '${cp.filePath}' resolve para '${canonical}' (symlink/atalho não permitido).`
      }
    }
    try {
      const lstat = fs.lstatSync(cp.filePath)
      if (lstat.isSymbolicLink()) {
        return {
          ok: false,
          path: canonical,
          error: `Destino '${cp.filePath}' é um symlink; reversão recusada.`
        }
      }
    } catch (err) {
      const code = isRecord(err) ? err.code : undefined
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return {
          ok: false,
          path: canonical,
          error: `Não foi possível inspecionar '${cp.filePath}': ${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
    return { ok: true, path: canonical }
  } catch (err) {
    return { ok: false, path: cp.filePath, error: err instanceof Error ? err.message : String(err) }
  }
}

function assertNoSymlinkDest(filePath: string): void {
  try {
    const lstat = fs.lstatSync(filePath)
    if (lstat.isSymbolicLink()) {
      throw new Error(`Destino '${filePath}' é um symlink; reversão recusada.`)
    }
  } catch (err) {
    const code = isRecord(err) ? err.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return
    if (err instanceof Error && err.message.includes('symlink')) throw err
    throw err
  }
}

function restoreCheckpointFile(cp: FileCheckpoint): boolean {
  assertNoSymlinkDest(cp.filePath)
  if (cp.previousContent === null) {
    let exists = true
    try {
      fs.lstatSync(cp.filePath)
    } catch (err) {
      const code = isRecord(err) ? err.code : undefined
      if (code === 'ENOENT') exists = false
      else throw err
    }
    if (!exists) return false
    fs.unlinkSync(cp.filePath)
    return true
  }
  const parent = path.dirname(cp.filePath)
  fs.mkdirSync(parent, { recursive: true })
  const tmpPath = `${cp.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.rollback.tmp`
  try {
    fs.writeFileSync(tmpPath, cp.previousContent, 'utf8')
    fs.renameSync(tmpPath, cp.filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* temp may not exist */
    }
    throw err
  }
  return true
}

function rollbackCheckpoints(threadId: string, options?: RollbackOptions): RollbackResult {
  if (options !== undefined && options !== null && typeof options !== 'object') {
    throw codedError('invalid_rollback_options', 'Opções de reversão inválidas.')
  }
  const opts: RollbackOptions = options || {}
  const cutoffTimestamp = parseTimestampCutoff(opts.timestamp)
  const targetMessageId = normalizeMessageId(opts.messageId)
  const state = opts.state
  if (state !== undefined && !isRecord(state)) {
    throw codedError('invalid_rollback_state', 'Estado de armazenamento inválido para validar a reversão.')
  }
  const tid = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : 'default'
  ensureLoaded()

  return withStoreLock(() => {
    syncFromDiskIfChangedLocked()
    const prunedBefore = pruneCheckpointsLocked(Date.now())
    if (prunedBefore.length > 0) needsCompaction = true

    const selected: FileCheckpoint[] = []
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      const cp = checkpoints[i]
      if (cp.threadId !== tid) continue
      if (targetMessageId !== undefined && cp.messageId !== targetMessageId) continue
      if (cutoffTimestamp !== null && cp.timestamp < cutoffTimestamp) continue
      selected.push(cp)
    }

    const restoredSet = new Set<string>()
    const failedSet = new Set<string>()
    const errors: RollbackErrorInfo[] = []
    const removedIds: string[] = []

    for (const cp of selected) {
      if (failedSet.has(cp.filePath)) continue
      const target = validateCheckpointTarget(cp, state, tid)
      if (!target.ok) {
        failedSet.add(cp.filePath)
        errors.push({ filePath: cp.filePath, error: target.error || 'Destino inválido.' })
        continue
      }
      try {
        const changed = restoreCheckpointFile(cp)
        if (changed) restoredSet.add(cp.filePath)
        removedIds.push(cp.id)
      } catch (err) {
        failedSet.add(cp.filePath)
        errors.push({
          filePath: cp.filePath,
          error: err instanceof Error ? err.message : String(err)
        })
        console.warn(
          `[momai-code] Falha ao reverter checkpoint em ${cp.filePath}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    if (removedIds.length > 0) {
      const removedLookup = new Set(removedIds)
      for (let i = checkpoints.length - 1; i >= 0; i--) {
        if (removedLookup.has(checkpoints[i].id)) checkpoints.splice(i, 1)
      }
    }

    try {
      const storePath = resolveStorePath()
      if (needsCompaction) {
        writeSnapshotLocked(storePath)
      } else if (removedIds.length > 0) {
        if (!fs.existsSync(storePath)) {
          writeSnapshotLocked(storePath)
        } else {
          appendJournalLocked(
            storePath,
            removedIds.map((id) => ({ op: 'remove', id }))
          )
        }
      }
    } catch (err) {
      console.warn(
        `[momai-code] Falha ao persistir estado após reversão: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    const restoredFiles = Array.from(restoredSet)
    const failedFiles = Array.from(failedSet)
    return {
      restoredCount: restoredFiles.length,
      restoredFiles,
      failedCount: failedFiles.length,
      failedFiles,
      errors
    }
  })
}

module.exports = {
  STORE_FILE_NAME,
  MAX_CHECKPOINTS,
  MAX_CHECKPOINTS_TOTAL,
  MAX_CHECKPOINTS_PER_THREAD,
  MAX_STORE_BYTES,
  MAX_CHECKPOINT_CONTENT_BYTES,
  CHECKPOINT_TTL_MS,
  resolveStorePath,
  recordCheckpoint,
  getCheckpoints,
  getCheckpointById,
  clearCheckpoints,
  rollbackCheckpoints
}
