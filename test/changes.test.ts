import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const runtime = require('../runtime.ts')
const { CodeStateManager } = require('../core/storage.ts')
const { clearCheckpoints, recordCheckpoint } = require('../core/checkpoints.ts')
const { executeCodeWrite, executeCodeEdit } = require('../tools/files.ts')
const { executeCodeTurnChanges, executeCodeChanges } = require('../tools/changes.ts')

describe('turn change card', () => {
  let root: string
  let stateManager: any
  let threadId: string

  beforeEach(() => {
    root = path.join(os.tmpdir(), `momai_changes_${Date.now()}_${Math.random().toString(36).slice(2)}`)
    fs.mkdirSync(root, { recursive: true })
    stateManager = new CodeStateManager()
    stateManager.getState().projects.push({
      id: 'p_changes',
      name: 'ChangesProject',
      path: root,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
    threadId = `thread_changes_${Date.now()}_${Math.random().toString(36).slice(2)}`
  })

  afterEach(() => {
    clearCheckpoints(threadId)
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {}
  })

  function context(turnStartedAt: number) {
    return { toolName: 'code_turn_changes', args: {}, threadId, turnStartedAt }
  }

  it('summarizes files modified during the turn window', async () => {
    const filePath = path.join(root, 'app.ts')
    fs.writeFileSync(filePath, 'const a = 1\nconst b = 2\n', 'utf-8')

    const turnStartedAt = Date.now()
    const edit = await executeCodeEdit(
      {
        path: filePath,
        target: 'const a = 1',
        replacement: 'const a = 10\nconst c = 3',
        project: 'ChangesProject'
      },
      stateManager,
      { toolName: 'code_edit', args: {}, threadId }
    )
    expect(edit.ok).toBe(true)

    const result = await executeCodeTurnChanges({}, stateManager, context(turnStartedAt))
    const card = result.structuredResponse
    expect(card?.type).toBe('momai-code-changes')
    expect(card?.data?.changedFiles).toBe(1)
    expect(card?.data?.files).toHaveLength(1)
    expect(card?.data?.files[0]).toMatchObject({
      relativePath: 'app.ts',
      name: 'app.ts',
      status: 'modified',
      added: 2,
      removed: 1
    })
    expect(card?.data?.totalAdded).toBe(2)
    expect(card?.data?.totalRemoved).toBe(1)
  })

  it('reports a file created during the turn', async () => {
    const turnStartedAt = Date.now()
    const write = await executeCodeWrite(
      { path: 'new-file.ts', content: 'export const x = 1\n', project: 'ChangesProject' },
      stateManager,
      { toolName: 'code_write', args: {}, threadId }
    )
    expect(write.ok).toBe(true)

    const result = await executeCodeTurnChanges({}, stateManager, context(turnStartedAt))
    const file = result.structuredResponse?.data?.files?.[0]
    expect(file?.status).toBe('created')
    expect(file?.added).toBe(1)
    expect(file?.removed).toBe(0)
  })

  it('does not show edits made before the turn window', async () => {
    const filePath = path.join(root, 'old.ts')
    fs.writeFileSync(filePath, 'alpha\nbeta\n', 'utf-8')

    await executeCodeEdit(
      { path: filePath, target: 'alpha', replacement: 'ALPHA', project: 'ChangesProject' },
      stateManager,
      { toolName: 'code_edit', args: {}, threadId }
    )

    const result = await executeCodeTurnChanges(
      {},
      stateManager,
      context(Date.now() + 60_000)
    )
    expect(result.structuredResponse).toBeUndefined()
  })

  it('builds a unified diff for review from the checkpoint id', async () => {
    const filePath = path.join(root, 'review.ts')
    fs.writeFileSync(filePath, 'const a = 1\nconst b = 2\n', 'utf-8')

    const turnStartedAt = Date.now()
    await executeCodeEdit(
      {
        path: filePath,
        target: 'const a = 1',
        replacement: 'const a = 10\nconst c = 3',
        project: 'ChangesProject'
      },
      stateManager,
      { toolName: 'code_edit', args: {}, threadId }
    )

    const result = await executeCodeTurnChanges({}, stateManager, context(turnStartedAt))
    const checkpointId = result.structuredResponse?.data?.files?.[0]?.checkpointId
    expect(checkpointId).toBeTruthy()

    const diff = await executeCodeChanges({ action: 'diff', checkpointId }, stateManager)
    expect(diff.ok).toBe(true)
    expect(diff.tooLarge).toBe(false)
    expect(diff.diff).toContain('@@')
    expect(diff.diff).toContain('-const a = 1')
    expect(diff.diff).toContain('+const a = 10')
    expect(diff.diff).toContain('+const c = 3')
    expect(diff.added).toBe(2)
    expect(diff.removed).toBe(1)
  })

  it('wires the host turn window through the worker runtime', async () => {
    const filePath = path.join(root, 'hook.ts')
    fs.writeFileSync(filePath, 'current\n', 'utf-8')
    const turnStartedAt = Date.now() - 5
    recordCheckpoint(threadId, filePath, 'before\n')

    const result = await runtime.execute({
      toolName: 'code_turn_changes',
      args: {},
      threadId,
      context: { turnStartedAt },
      momai: { log: () => {} }
    })

    expect(result.structuredResponse?.type).toBe('momai-code-changes')
    expect(result.structuredResponse?.data?.files?.[0]).toMatchObject({
      name: 'hook.ts',
      status: 'modified',
      added: 1,
      removed: 1
    })
  })

  it('rejects an unknown checkpoint id', async () => {
    const diff = await executeCodeChanges(
      { action: 'diff', checkpointId: 'chk_missing' },
      stateManager
    )
    expect(diff.ok).toBe(false)
    expect(diff.error).toBeTruthy()
  })
})
