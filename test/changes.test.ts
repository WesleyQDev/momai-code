import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const isolatedStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-changes-store-'))
const previousStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
process.env.MOMAI_EXTENSION_STORAGE_DIR = isolatedStorageDir
afterAll(() => {
  if (previousStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
  else process.env.MOMAI_EXTENSION_STORAGE_DIR = previousStorageDir
  try {
    fs.rmSync(isolatedStorageDir, { recursive: true, force: true })
  } catch {}
})

const require = createRequire(import.meta.url)
const runtime = require('../runtime.ts')
const { CodeStateManager } = require('../core/storage.ts')
const { clearCheckpoints, recordCheckpoint, getCheckpoints } = require('../core/checkpoints.ts')
const { executeCodeWrite, executeCodeEdit } = require('../tools/files.ts')
const { executeCodeTurnChanges, executeCodeChanges } = require('../tools/changes.ts')
const {
  splitLines,
  countChangedLines,
  buildUnifiedDiff,
  MAX_DIFF_CHARS,
  MAX_DIFF_LINE_CHARS
} = require('../core/diff.ts')
const {
  isIgnoredDirName,
  isSensitiveFileName,
  decodeUtf8Strict,
  hasLoneSurrogate
} = require('../core/ignore.ts')

describe('turn change card', () => {
  let root: string
  let stateManager: any
  let threadId: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-changes-'))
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

  function changesContext() {
    return { toolName: 'code_changes', args: {}, threadId }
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

    const diff = await executeCodeChanges(
      { action: 'diff', checkpointId },
      stateManager,
      changesContext()
    )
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
      stateManager,
      changesContext()
    )
    expect(diff.ok).toBe(false)
    expect(diff.error).toBeTruthy()
  })

  it('requires conversation context and rejects checkpoints from another thread', async () => {
    const filePath = path.join(root, 'thread.ts')
    fs.writeFileSync(filePath, 'after\n', 'utf-8')
    recordCheckpoint(threadId, filePath, 'before\n')
    const checkpoint = getCheckpoints(threadId).find((entry: any) => entry.filePath === filePath)
    expect(checkpoint).toBeTruthy()

    const noContext = await executeCodeChanges(
      { action: 'diff', checkpointId: checkpoint.id },
      stateManager
    )
    expect(noContext.ok).toBe(false)
    expect(String(noContext.error)).toContain('Contexto')

    const wrongThread = await executeCodeChanges(
      { action: 'diff', checkpointId: checkpoint.id },
      stateManager,
      { toolName: 'code_changes', args: {}, threadId: 'other_thread' }
    )
    expect(wrongThread.ok).toBe(false)
    expect(String(wrongThread.error)).toContain('não pertence')
  })

  it('reports ignored, binary and unreadable files in the turn card', async () => {
    stateManager.getState().activeProjects[threadId] = 'p_changes'
    const turnStartedAt = Date.now()

    const normalPath = path.join(root, 'normal.ts')
    fs.writeFileSync(normalPath, 'before\n', 'utf-8')
    await executeCodeEdit(
      { path: normalPath, target: 'before', replacement: 'after', project: 'ChangesProject' },
      stateManager,
      { toolName: 'code_edit', args: {}, threadId }
    )

    const binaryPath = path.join(root, 'binary.dat')
    fs.writeFileSync(binaryPath, Buffer.from([0x00, 0x01, 0x02]))
    recordCheckpoint(threadId, binaryPath, 'old text')

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-changes-outside-'))
    try {
      const outsidePath = path.join(outsideDir, 'outside.ts')
      fs.writeFileSync(outsidePath, 'outside\n', 'utf-8')
      recordCheckpoint(threadId, outsidePath, 'old outside\n')

      const result = await executeCodeTurnChanges({}, stateManager, context(turnStartedAt))
      const data = result.structuredResponse?.data
      expect(data?.files.map((file: any) => file.name)).toEqual(['normal.ts'])
      expect(data?.ignoredCount).toBe(1)
      expect(data?.binaryCount).toBe(1)
      expect(data?.unreadableCount).toBe(0)
      expect(data?.truncatedCount).toBe(0)
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('marks binary and oversized files as unreviewable in the diff route', async () => {
    const binaryPath = path.join(root, 'binary-diff.dat')
    fs.writeFileSync(binaryPath, Buffer.from([0x00, 0x01, 0x02]))
    recordCheckpoint(threadId, binaryPath, 'text before')
    const binaryCheckpoint = getCheckpoints(threadId).find(
      (entry: any) => entry.filePath === binaryPath
    )
    const binaryDiff = await executeCodeChanges(
      { action: 'diff', checkpointId: binaryCheckpoint.id },
      stateManager,
      changesContext()
    )
    expect(binaryDiff.ok).toBe(false)
    expect(binaryDiff.unreviewable).toBe(true)
    expect(binaryDiff.binary).toBe(true)

    const bigPath = path.join(root, 'big-diff.txt')
    fs.writeFileSync(bigPath, 'start')
    fs.truncateSync(bigPath, 4 * 1024 * 1024 + 1)
    recordCheckpoint(threadId, bigPath, 'text before')
    const bigCheckpoint = getCheckpoints(threadId).find((entry: any) => entry.filePath === bigPath)
    const bigDiff = await executeCodeChanges(
      { action: 'diff', checkpointId: bigCheckpoint.id },
      stateManager,
      changesContext()
    )
    expect(bigDiff.ok).toBe(false)
    expect(bigDiff.unreviewable).toBe(true)
  })
})

describe('core diff and ignore helpers', () => {
  it('keeps CRLF and final newline differences explicit', () => {
    const crlf = countChangedLines('a\r\nb\r\n', 'a\nb\n')
    expect(crlf.added).toBe(2)
    expect(crlf.removed).toBe(2)

    const finalNewline = buildUnifiedDiff('a\n', 'a')
    expect(finalNewline.added).toBe(1)
    expect(finalNewline.removed).toBe(1)
    expect(finalNewline.diff).toContain('\\ No newline at end of file')

    const empty = buildUnifiedDiff('', '')
    expect(empty).toMatchObject({ diff: '', added: 0, removed: 0, tooLarge: false, truncated: false })
  })

  it('marks large fallback counts as approximate and refuses huge diffs', () => {
    const lines = 1500
    const before = Array.from({ length: lines }, (_, i) => `old-${i}\n`).join('')
    const after = Array.from({ length: lines }, (_, i) => `new-${i}\n`).join('')
    const counts = countChangedLines(before, after)
    expect(counts.approximate).toBe(true)

    const diff = buildUnifiedDiff(before, after)
    expect(diff.tooLarge).toBe(true)
    expect(diff.diff).toBe('')
    expect(diff.approximate).toBe(true)
  })

  it('truncates long lines and respects the total diff cap', () => {
    const longLine = 'x'.repeat(5000)
    const longDiff = buildUnifiedDiff('start\n', `start\n${longLine}\n`)
    expect(longDiff.truncated).toBe(true)
    expect(longDiff.diff).toContain('[linha truncada]')
    for (const line of longDiff.diff.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(MAX_DIFF_LINE_CHARS + 30)
    }

    const before = Array.from({ length: 100 }, (_, i) => `old-${i}-${'a'.repeat(1500)}\n`).join('')
    const after = Array.from({ length: 100 }, (_, i) => `new-${i}-${'b'.repeat(1500)}\n`).join('')
    const capped = buildUnifiedDiff(before, after)
    expect(capped.tooLarge).toBe(false)
    expect(capped.truncated).toBe(true)
    expect(capped.diff.length).toBeLessThanOrEqual(MAX_DIFF_CHARS)
  })

  it('splits lines with terminators and validates ignore/encoding helpers', () => {
    expect(splitLines('a\nb\n')).toEqual(['a\n', 'b\n'])
    expect(splitLines('')).toEqual([])

    expect(isIgnoredDirName('node_modules')).toBe(true)
    if (process.platform === 'win32') {
      expect(isIgnoredDirName('Node_Modules')).toBe(true)
    }
    expect(isSensitiveFileName('.env')).toBe(true)
    expect(isSensitiveFileName('.env.local')).toBe(true)
    expect(isSensitiveFileName('id_rsa')).toBe(true)
    expect(isSensitiveFileName('secrets.json')).toBe(true)
    expect(isSensitiveFileName('src/index.ts')).toBe(false)

    const bom = decodeUtf8Strict(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('ok')]))
    expect(bom).toMatchObject({ ok: true, text: 'ok', hasBom: true })
    expect(decodeUtf8Strict(Buffer.from([0x00, 0x01])).reason).toBe('binary')
    expect(decodeUtf8Strict(Buffer.from([0xe9])).reason).toBe('invalid_utf8')
    expect(hasLoneSurrogate('ok')).toBe(false)
    expect(hasLoneSurrogate('x\uD800y')).toBe(true)
  })
})
