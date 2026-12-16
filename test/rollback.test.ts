import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const runtime = require('../runtime.ts')
const { CodeStateManager } = require('../core/storage.ts')
const { executeCodeRollback } = require('../tools/rollback.ts')
const {
  recordCheckpoint,
  getCheckpoints,
  clearCheckpoints,
  rollbackCheckpoints
} = require('../core/checkpoints.ts')

async function wait(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('momai-code checkpoints & rollback', () => {
  let tempDir: string
  let storageDir: string
  let previousStorageDir: string | undefined
  let previousDataDir: string | undefined
  const threadId = 'test_thread_rollback'

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-rollback-test-'))
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-rollback-store-'))
    previousStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
    previousDataDir = process.env.MOMAI_DATA_DIR
    process.env.MOMAI_EXTENSION_STORAGE_DIR = storageDir
    clearCheckpoints(threadId)
  })

  afterEach(() => {
    clearCheckpoints(threadId)
    if (previousStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
    else process.env.MOMAI_EXTENSION_STORAGE_DIR = previousStorageDir
    if (previousDataDir === undefined) delete process.env.MOMAI_DATA_DIR
    else process.env.MOMAI_DATA_DIR = previousDataDir
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
      fs.rmSync(storageDir, { recursive: true, force: true })
    } catch {}
  })

  it('records checkpoint and reverts an edited file', () => {
    const testFile = path.join(tempDir, 'sample.txt')
    fs.writeFileSync(testFile, 'initial content', 'utf-8')

    recordCheckpoint(threadId, testFile, 'initial content', 'msg_1')
    fs.writeFileSync(testFile, 'modified content', 'utf-8')

    const result = rollbackCheckpoints(threadId)
    expect(result.restoredCount).toBe(1)
    expect(result.restoredFiles).toContain(testFile)
    expect(result.failedCount).toBe(0)
    expect(fs.readFileSync(testFile, 'utf-8')).toBe('initial content')
  })

  it('records checkpoint and removes a newly created file on rollback', () => {
    const newFile = path.join(tempDir, 'created.txt')
    recordCheckpoint(threadId, newFile, null, 'msg_2')
    fs.writeFileSync(newFile, 'newly created content', 'utf-8')

    expect(fs.existsSync(newFile)).toBe(true)
    const result = rollbackCheckpoints(threadId)
    expect(result.restoredCount).toBe(1)
    expect(result.restoredFiles).toContain(newFile)
    expect(fs.existsSync(newFile)).toBe(false)
  })

  it('rolls back only the requested message when two messages edited files', () => {
    const firstFile = path.join(tempDir, 'first.txt')
    const secondFile = path.join(tempDir, 'second.txt')
    fs.writeFileSync(firstFile, 'first v1', 'utf-8')
    fs.writeFileSync(secondFile, 'second v1', 'utf-8')

    recordCheckpoint(threadId, firstFile, 'first v1', 'msg_1')
    fs.writeFileSync(firstFile, 'first v2', 'utf-8')
    recordCheckpoint(threadId, secondFile, 'second v1', 'msg_2')
    fs.writeFileSync(secondFile, 'second v2', 'utf-8')

    const result = rollbackCheckpoints(threadId, { messageId: 'msg_2' })
    expect(result.restoredCount).toBe(1)
    expect(result.restoredFiles).toEqual([secondFile])
    expect(fs.readFileSync(secondFile, 'utf-8')).toBe('second v1')
    // The other message remains untouched and pending.
    expect(fs.readFileSync(firstFile, 'utf-8')).toBe('first v2')
    expect(getCheckpoints(threadId)).toHaveLength(1)

    const second = rollbackCheckpoints(threadId, { messageId: 'msg_1' })
    expect(second.restoredFiles).toEqual([firstFile])
    expect(fs.readFileSync(firstFile, 'utf-8')).toBe('first v1')
    expect(getCheckpoints(threadId)).toHaveLength(0)
  })

  it('fails closed for an unknown messageId instead of rolling back every message', () => {
    const firstFile = path.join(tempDir, 'first.txt')
    const secondFile = path.join(tempDir, 'second.txt')
    fs.writeFileSync(firstFile, 'a1', 'utf-8')
    fs.writeFileSync(secondFile, 'b1', 'utf-8')
    recordCheckpoint(threadId, firstFile, 'a1', 'msg_1')
    fs.writeFileSync(firstFile, 'a2', 'utf-8')
    recordCheckpoint(threadId, secondFile, 'b1', 'msg_2')
    fs.writeFileSync(secondFile, 'b2', 'utf-8')

    const result = rollbackCheckpoints(threadId, { messageId: 'msg_unknown' })
    expect(result.restoredCount).toBe(0)
    expect(result.failedCount).toBe(0)
    expect(fs.readFileSync(firstFile, 'utf-8')).toBe('a2')
    expect(fs.readFileSync(secondFile, 'utf-8')).toBe('b2')
    expect(getCheckpoints(threadId)).toHaveLength(2)
  })

  it('fails closed for invalid timestamps without touching files or checkpoints', async () => {
    const testFile = path.join(tempDir, 'timeline.txt')
    fs.writeFileSync(testFile, 'before', 'utf-8')
    recordCheckpoint(threadId, testFile, 'before', 'msg_1')
    fs.writeFileSync(testFile, 'after', 'utf-8')

    const invalidValues: unknown[] = ['not-a-date', '', '   ', NaN, Infinity, -5, 0, {}, true]
    for (const timestamp of invalidValues) {
      expect(() =>
        rollbackCheckpoints(threadId, { timestamp: timestamp as any })
      ).toThrowError(expect.objectContaining({ code: 'invalid_rollback_timestamp' }))
    }
    expect(fs.readFileSync(testFile, 'utf-8')).toBe('after')
    expect(getCheckpoints(threadId)).toHaveLength(1)

    const toolResult = await executeCodeRollback(
      { timestamp: 'not-a-date' },
      new CodeStateManager(),
      { toolName: 'code_rollback', args: {}, threadId }
    )
    expect(toolResult.ok).toBe(false)
    expect(toolResult.code).toBe('invalid_rollback_timestamp')
    expect(toolResult.restoredCount).toBe(0)
    expect(fs.readFileSync(testFile, 'utf-8')).toBe('after')
    expect(getCheckpoints(threadId)).toHaveLength(1)
  })

  it('rolls back only checkpoints at or after a valid timestamp cutoff', async () => {
    const earlyFile = path.join(tempDir, 'early.txt')
    const lateFile = path.join(tempDir, 'late.txt')
    fs.writeFileSync(earlyFile, 'e1', 'utf-8')
    fs.writeFileSync(lateFile, 'l1', 'utf-8')

    recordCheckpoint(threadId, earlyFile, 'e1', 'msg_early')
    fs.writeFileSync(earlyFile, 'e2', 'utf-8')
    await wait(20)
    const cutoff = Date.now()
    await wait(20)
    recordCheckpoint(threadId, lateFile, 'l1', 'msg_late')
    fs.writeFileSync(lateFile, 'l2', 'utf-8')

    const result = rollbackCheckpoints(threadId, { timestamp: new Date(cutoff).toISOString() })
    expect(result.restoredFiles).toEqual([lateFile])
    expect(fs.readFileSync(lateFile, 'utf-8')).toBe('l1')
    expect(fs.readFileSync(earlyFile, 'utf-8')).toBe('e2')
    expect(getCheckpoints(threadId)).toHaveLength(1)
  })

  it('rejects a threadId that diverges from the trusted context', async () => {
    const testFile = path.join(tempDir, 'doc.txt')
    fs.writeFileSync(testFile, 'one', 'utf-8')
    recordCheckpoint(threadId, testFile, 'one', 'msg_1')
    fs.writeFileSync(testFile, 'two', 'utf-8')

    const stateManager = new CodeStateManager()
    const res = await executeCodeRollback(
      { threadId: 'other_thread', messageId: 'msg_1' },
      stateManager,
      { toolName: 'code_rollback', args: {}, threadId }
    )
    expect(res.ok).toBe(false)
    expect(res.code).toBe('thread_mismatch')
    expect(fs.readFileSync(testFile, 'utf-8')).toBe('two')
    expect(getCheckpoints(threadId)).toHaveLength(1)
  })

  it('revalidates the canonical perimeter before restoring', async () => {
    const projectDir = path.join(tempDir, 'project')
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-outside-'))
    fs.mkdirSync(projectDir, { recursive: true })
    const stateManager = new CodeStateManager()
    const state = stateManager.getState()
    state.projects.push({
      id: 'p_rb',
      name: 'RollbackProject',
      path: projectDir,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
    state.activeProjects[threadId] = 'p_rb'
    await stateManager.save(state)

    const outsideFile = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(outsideFile, 'outside-old', 'utf-8')
    recordCheckpoint(threadId, outsideFile, 'outside-old', 'msg_out')
    fs.writeFileSync(outsideFile, 'outside-new', 'utf-8')

    const res = await executeCodeRollback(
      { messageId: 'msg_out' },
      stateManager,
      { toolName: 'code_rollback', args: {}, threadId }
    )
    expect(res.ok).toBe(false)
    expect(res.failedFiles).toContain(outsideFile)
    expect(fs.readFileSync(outsideFile, 'utf-8')).toBe('outside-new')
    expect(getCheckpoints(threadId)).toHaveLength(1)
    fs.rmSync(outsideDir, { recursive: true, force: true })
  })

  it('refuses to restore through a symlink planted at the destination', async () => {
    const projectDir = path.join(tempDir, 'project-links')
    fs.mkdirSync(projectDir, { recursive: true })
    const stateManager = new CodeStateManager()
    const state = stateManager.getState()
    state.projects.push({
      id: 'p_link',
      name: 'LinkProject',
      path: projectDir,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
    state.activeProjects[threadId] = 'p_link'
    await stateManager.save(state)

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-link-outside-'))
    const outsideTarget = path.join(outsideDir, 'target.txt')
    fs.writeFileSync(outsideTarget, 'target-old', 'utf-8')
    const linkPath = path.join(projectDir, 'link.txt')
    try {
      fs.symlinkSync(outsideTarget, linkPath, 'file')
    } catch {
      fs.rmSync(outsideDir, { recursive: true, force: true })
      return // symlink creation requires extra privileges on some Windows setups
    }
    try {
      recordCheckpoint(threadId, linkPath, 'target-old', 'msg_link')
      fs.writeFileSync(outsideTarget, 'target-new', 'utf-8')
      const res = await executeCodeRollback(
        { messageId: 'msg_link' },
        stateManager,
        { toolName: 'code_rollback', args: {}, threadId }
      )
      expect(res.ok).toBe(false)
      expect(res.failedFiles).toContain(linkPath)
      expect(fs.readFileSync(outsideTarget, 'utf-8')).toBe('target-new')
      expect(getCheckpoints(threadId)).toHaveLength(1)
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('keeps failed checkpoints, restores the others and succeeds on retry', () => {
    const goodFile = path.join(tempDir, 'good.txt')
    const blockedFile = path.join(tempDir, 'blocked.txt')
    fs.writeFileSync(goodFile, 'good-v1', 'utf-8')
    fs.writeFileSync(blockedFile, 'blocked-v1', 'utf-8')
    recordCheckpoint(threadId, goodFile, 'good-v1', 'msg_good')
    recordCheckpoint(threadId, blockedFile, 'blocked-v1', 'msg_blocked')
    fs.writeFileSync(goodFile, 'good-v2', 'utf-8')

    // Force a deterministic restore failure: a directory occupies the target path.
    fs.unlinkSync(blockedFile)
    fs.mkdirSync(blockedFile)

    const first = rollbackCheckpoints(threadId)
    expect(first.restoredFiles).toEqual([goodFile])
    expect(first.restoredCount).toBe(1)
    expect(first.failedFiles).toEqual([blockedFile])
    expect(first.failedCount).toBe(1)
    expect(first.errors[0]?.filePath).toBe(blockedFile)
    expect(fs.readFileSync(goodFile, 'utf-8')).toBe('good-v1')
    expect(getCheckpoints(threadId).map((cp: any) => cp.filePath)).toEqual([blockedFile])

    // Unblock the destination and retry: the retained checkpoint still works.
    fs.rmdirSync(blockedFile)
    fs.writeFileSync(blockedFile, 'blocked-v2', 'utf-8')
    const retry = rollbackCheckpoints(threadId)
    expect(retry.restoredCount).toBe(1)
    expect(retry.failedCount).toBe(0)
    expect(retry.restoredFiles).toEqual([blockedFile])
    expect(fs.readFileSync(blockedFile, 'utf-8')).toBe('blocked-v1')
    expect(getCheckpoints(threadId)).toHaveLength(0)
  })

  it('recreates a missing parent folder when restoring an edited file', () => {
    const nestedFile = path.join(tempDir, 'nested', 'deeper', 'file.txt')
    recordCheckpoint(threadId, nestedFile, 'restored content', 'msg_nested')
    // Simulate the folder disappearing before rollback.
    fs.rmSync(path.join(tempDir, 'nested'), { recursive: true, force: true })

    const result = rollbackCheckpoints(threadId)
    expect(result.restoredCount).toBe(1)
    expect(result.restoredFiles).toContain(nestedFile)
    expect(fs.readFileSync(nestedFile, 'utf-8')).toBe('restored content')
  })

  it('executes code_rollback via runtime.execute', async () => {
    const projectDir = path.join(tempDir, 'runtime-project')
    fs.mkdirSync(projectDir, { recursive: true })
    const addRes = await runtime.execute('code_settings', {
      action: 'add_project',
      path: projectDir,
      name: `RollbackRuntime_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    })
    expect(addRes.ok).toBe(true)

    const testFile = path.join(projectDir, 'doc.txt')
    fs.writeFileSync(testFile, 'version 1', 'utf-8')
    recordCheckpoint(threadId, testFile, 'version 1', 'msg_3')
    fs.writeFileSync(testFile, 'version 2', 'utf-8')

    const response = await runtime.execute('code_rollback', {
      threadId,
      messageId: 'msg_3'
    })

    expect(response.ok).toBe(true)
    expect(response.restoredCount).toBe(1)
    expect(response.restoredFiles).toContain(testFile)
    expect(fs.readFileSync(testFile, 'utf-8')).toBe('version 1')
  })
})
