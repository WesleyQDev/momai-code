import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const checkpoints = require('../core/checkpoints.ts')
const {
  recordCheckpoint,
  getCheckpoints,
  getCheckpointById,
  rollbackCheckpoints,
  MAX_CHECKPOINT_CONTENT_BYTES,
  MAX_STORE_BYTES,
  MAX_CHECKPOINTS_PER_THREAD,
  CHECKPOINT_TTL_MS
} = checkpoints

function runInFreshWorker(script: string, storageDir: string): any {
  const checkpointsPath = path.join(process.cwd(), 'core', 'checkpoints.ts')
  const fullScript = [`const checkpoints = require(${JSON.stringify(checkpointsPath)})`, script].join('\n')
  const output = execFileSync(process.execPath, ['-e', fullScript], {
    env: { ...process.env, MOMAI_EXTENSION_STORAGE_DIR: storageDir },
    encoding: 'utf-8'
  })
  return JSON.parse(output)
}

// The host recycles the background worker on server hot-reload and app
// restart. Checkpoints recorded before the restart must still be revertible
// from a fresh worker process, otherwise "undo changes" silently reverts
// nothing after any restart.
describe('checkpoints persistence across worker restarts', () => {
  let previousStorageDir: string | undefined
  let previousDataDir: string | undefined
  let storageDir: string
  let filesDir: string
  const threadId = `persistence_${Date.now()}`

  beforeEach(() => {
    previousStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
    previousDataDir = process.env.MOMAI_DATA_DIR
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-store-'))
    filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-files-'))
    process.env.MOMAI_EXTENSION_STORAGE_DIR = storageDir
  })

  afterEach(() => {
    if (previousStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
    else process.env.MOMAI_EXTENSION_STORAGE_DIR = previousStorageDir
    if (previousDataDir === undefined) delete process.env.MOMAI_DATA_DIR
    else process.env.MOMAI_DATA_DIR = previousDataDir
    vi.restoreAllMocks()
    try {
      fs.rmSync(storageDir, { recursive: true, force: true })
      fs.rmSync(filesDir, { recursive: true, force: true })
    } catch {}
  })

  it('reverts edits recorded before the worker was recycled', () => {
    const targetFile = path.join(filesDir, 'sample.txt')
    fs.writeFileSync(targetFile, 'before edit', 'utf-8')

    // Worker A records the checkpoint and the edit happens.
    recordCheckpoint(threadId, targetFile, 'before edit', 'msg_1')
    fs.writeFileSync(targetFile, 'after edit', 'utf-8')

    expect(fs.existsSync(path.join(storageDir, 'edit-checkpoints.json'))).toBe(true)

    // Worker B is a brand-new process (the host recycled the worker): only the
    // on-disk store can supply the pending checkpoint it must revert.
    const result = runInFreshWorker(
      `const result = checkpoints.rollbackCheckpoints(${JSON.stringify(threadId)});
       process.stdout.write(JSON.stringify(result))`,
      storageDir
    )

    expect(result.restoredCount).toBe(1)
    expect(result.restoredFiles).toContain(targetFile)
    expect(result.failedCount).toBe(0)
    expect(fs.readFileSync(targetFile, 'utf-8')).toBe('before edit')
  })

  it('replays journal entries appended after the snapshot in a fresh worker', () => {
    const firstFile = path.join(filesDir, 'first.txt')
    const secondFile = path.join(filesDir, 'second.txt')
    fs.writeFileSync(firstFile, 'first-v1', 'utf-8')
    fs.writeFileSync(secondFile, 'second-v1', 'utf-8')

    recordCheckpoint(threadId, firstFile, 'first-v1', 'msg_1')
    recordCheckpoint(threadId, secondFile, 'second-v1', 'msg_2')
    fs.writeFileSync(firstFile, 'first-v2', 'utf-8')
    fs.writeFileSync(secondFile, 'second-v2', 'utf-8')

    expect(fs.existsSync(path.join(storageDir, 'edit-checkpoints.json.journal'))).toBe(true)

    const result = runInFreshWorker(
      `const result = checkpoints.rollbackCheckpoints(${JSON.stringify(threadId)});
       process.stdout.write(JSON.stringify(result))`,
      storageDir
    )
    expect(result.restoredCount).toBe(2)
    expect(result.restoredFiles).toEqual(expect.arrayContaining([firstFile, secondFile]))
    expect(fs.readFileSync(firstFile, 'utf-8')).toBe('first-v1')
    expect(fs.readFileSync(secondFile, 'utf-8')).toBe('second-v1')
  })

  it('generates high-entropy ids and persists thread/project context', () => {
    const targetFile = path.join(filesDir, 'meta.txt')
    fs.writeFileSync(targetFile, 'v1', 'utf-8')
    const first = recordCheckpoint(threadId, targetFile, 'v1', 'msg_meta', {
      projectId: 'p_meta',
      projectPath: filesDir,
      rootPath: filesDir
    })
    const second = recordCheckpoint(threadId, targetFile, 'v1', 'msg_meta', {
      projectId: 'p_meta'
    })
    expect(first?.id).toMatch(/^chk_[0-9a-f-]{36}$/)
    expect(second?.id).toMatch(/^chk_[0-9a-f-]{36}$/)
    expect(first?.id).not.toBe(second?.id)

    const stored = getCheckpointById(first!.id)
    expect(stored).toMatchObject({
      threadId,
      messageId: 'msg_meta',
      projectId: 'p_meta',
      projectPath: filesDir,
      rootPath: filesDir
    })
  })

  it('quarantines a corrupt snapshot instead of failing or overwriting it silently', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storePath = path.join(storageDir, 'edit-checkpoints.json')
    fs.writeFileSync(storePath, '{ this is not valid json', 'utf-8')

    expect(getCheckpoints(threadId)).toEqual([])

    const entries = fs.readdirSync(storageDir)
    expect(entries.some((name) => name.startsWith('edit-checkpoints.json.corrupt-'))).toBe(true)
    expect(fs.existsSync(storePath)).toBe(false)

    const targetFile = path.join(filesDir, 'recovered.txt')
    fs.writeFileSync(targetFile, 'old', 'utf-8')
    const entry = recordCheckpoint(threadId, targetFile, 'old', 'msg_recovered')
    expect(entry).not.toBeNull()
    expect(getCheckpoints(threadId)).toHaveLength(1)
    expect(fs.existsSync(storePath)).toBe(true)
  })

  it('skips malformed checkpoint entries instead of coercing previousContent to null', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storePath = path.join(storageDir, 'edit-checkpoints.json')
    const now = Date.now()
    const valid = {
      id: 'valid_entry',
      threadId,
      timestamp: now,
      filePath: path.join(filesDir, 'valid.txt'),
      previousContent: 'keep me'
    }
    const malformed = [
      null,
      'garbage',
      // Missing previousContent: must NOT become "created file" (null).
      { id: 'missing_prev', threadId, timestamp: now, filePath: '/tmp/x' },
      // Wrong timestamp types.
      { id: 'string_ts', threadId, timestamp: String(now), filePath: '/tmp/x', previousContent: null },
      { id: 'nan_ts', threadId, timestamp: null, filePath: '/tmp/x', previousContent: null },
      // Wrong previousContent type.
      { id: 'number_prev', threadId, timestamp: now, filePath: '/tmp/x', previousContent: 123 },
      { id: 'bool_prev', threadId, timestamp: now, filePath: '/tmp/x', previousContent: false },
      // Missing id/threadId.
      { threadId, timestamp: now, filePath: '/tmp/x', previousContent: null },
      { id: 'no_thread', timestamp: now, filePath: '/tmp/x', previousContent: null }
    ]
    fs.writeFileSync(storePath, JSON.stringify([...malformed, valid]), 'utf-8')

    const loaded = getCheckpoints(threadId)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]).toMatchObject({ id: 'valid_entry', previousContent: 'keep me' })
    expect(getCheckpointById('missing_prev')).toBeNull()
    expect(getCheckpointById('number_prev')).toBeNull()
  })

  it('refuses a single checkpoint whose previousContent exceeds 24 MB', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const targetFile = path.join(filesDir, 'huge.bin')
    const huge = 'a'.repeat(MAX_CHECKPOINT_CONTENT_BYTES + 16)
    const result = recordCheckpoint(threadId, targetFile, huge, 'msg_huge')
    expect(result).toBeNull()
    expect(getCheckpoints(threadId)).toHaveLength(0)
    expect(fs.existsSync(path.join(storageDir, 'edit-checkpoints.json'))).toBe(false)
  })

  it('ignores and quarantines a snapshot larger than the store ceiling without reading it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storePath = path.join(storageDir, 'edit-checkpoints.json')
    fs.writeFileSync(storePath, Buffer.alloc(MAX_STORE_BYTES + 2 * 1024 * 1024, 0x20))
    expect(getCheckpoints(threadId)).toEqual([])
    const entries = fs.readdirSync(storageDir)
    expect(entries.some((name) => name.startsWith('edit-checkpoints.json.corrupt-'))).toBe(true)
  })

  it('applies per-thread quota and TTL while loading a stored snapshot', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storePath = path.join(storageDir, 'edit-checkpoints.json')
    const now = Date.now()
    const entries: any[] = []
    for (let i = 0; i < MAX_CHECKPOINTS_PER_THREAD + 20; i++) {
      entries.push({
        id: `quota_${i}`,
        threadId: 'busy_thread',
        timestamp: now - (MAX_CHECKPOINTS_PER_THREAD + 20 - i) * 1000,
        filePath: path.join(filesDir, `file_${i}.txt`),
        previousContent: null
      })
    }
    entries.push({
      id: 'expired_entry',
      threadId: 'other_thread',
      timestamp: now - CHECKPOINT_TTL_MS - 5000,
      filePath: path.join(filesDir, 'expired.txt'),
      previousContent: null
    })
    fs.writeFileSync(storePath, JSON.stringify(entries), 'utf-8')

    const loaded = getCheckpoints('busy_thread')
    expect(loaded).toHaveLength(MAX_CHECKPOINTS_PER_THREAD)
    // Newest entries kept, oldest evicted.
    expect(loaded.some((cp: any) => cp.id === 'quota_0')).toBe(false)
    expect(loaded.some((cp: any) => cp.id === `quota_${MAX_CHECKPOINTS_PER_THREAD + 19}`)).toBe(true)
    expect(getCheckpoints('other_thread')).toEqual([])
  })

  it('replays valid journal ops and skips invalid journal lines', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storePath = path.join(storageDir, 'edit-checkpoints.json')
    const now = Date.now()
    const snapshotEntry = {
      id: 'snap_1',
      threadId,
      timestamp: now - 1000,
      filePath: path.join(filesDir, 'snap.txt'),
      previousContent: null
    }
    fs.writeFileSync(storePath, JSON.stringify([snapshotEntry]), 'utf-8')
    const journalLine = JSON.stringify({
      op: 'add',
      entry: {
        id: 'journal_1',
        threadId,
        timestamp: now,
        filePath: path.join(filesDir, 'journal.txt'),
        previousContent: null
      }
    })
    fs.writeFileSync(
      path.join(storageDir, 'edit-checkpoints.json.journal'),
      `${journalLine}\n{not-json\n${JSON.stringify({ op: 'remove', id: 'snap_1' })}\n`,
      'utf-8'
    )

    const loaded = getCheckpoints(threadId)
    expect(loaded.map((cp: any) => cp.id)).toEqual(['journal_1'])
  })

  it('keeps rollback working with a valid timestamp filter after reload', () => {
    const targetFile = path.join(filesDir, 'timed.txt')
    fs.writeFileSync(targetFile, 'old', 'utf-8')
    recordCheckpoint(threadId, targetFile, 'old', 'msg_timed')
    fs.writeFileSync(targetFile, 'new', 'utf-8')
    const result = runInFreshWorker(
      `const result = checkpoints.rollbackCheckpoints(${JSON.stringify(threadId)}, { timestamp: new Date(Date.now() - 60000).toISOString() });
       process.stdout.write(JSON.stringify(result))`,
      storageDir
    )
    expect(result.restoredCount).toBe(1)
    expect(fs.readFileSync(targetFile, 'utf-8')).toBe('old')
  })
})
