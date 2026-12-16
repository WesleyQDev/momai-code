import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const isolatedStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-file-store-'))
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
const { CodeStateManager } = require('../core/storage.ts')
const {
  executeCodeWrite,
  executeCodeRead,
  executeCodeEdit,
  executeCodeList
} = require('../tools/files.ts')
const {
  executeCodeProjects,
  executeCodeProjectUse
} = require('../tools/projects.ts')
const {
  clearCheckpoints,
  getCheckpoints
} = require('../core/checkpoints.ts')

describe('File and Project Tools', () => {
  let tempTestDir: string
  let stateManager: any

  beforeEach(() => {
    tempTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-file-tools-'))

    stateManager = new CodeStateManager()
    const state = stateManager.getState()
    state.projects.push({
      id: 'p_test',
      name: 'TestProject',
      path: tempTestDir,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
  })

  afterEach(() => {
    try {
      fs.rmSync(tempTestDir, { recursive: true, force: true })
    } catch {}
  })

  it('writes and reads files with line numbering', async () => {
    const filePath = 'example.txt'
    const content = 'Line 1: Alpha\nLine 2: Beta\nLine 3: Gamma'

    // Write file
    const writeRes = await executeCodeWrite(
      { path: filePath, content, project: 'TestProject' },
      stateManager
    )
    expect(writeRes.ok).toBe(true)

    // Read file
    const readRes = await executeCodeRead(
      { path: filePath, project: 'TestProject', offset: 2, limit: 2 },
      stateManager
    )
    expect(readRes.ok).toBe(true)
    const parsed = JSON.parse(readRes.instruction)
    expect(parsed.totalLines).toBe(3)
    expect(parsed.returnedLines).toBe(2)
    expect(parsed.content).toContain('2 | Line 2: Beta')
    expect(parsed.content).toContain('3 | Line 3: Gamma')
  })

  it('accepts numeric strings for offset and limit', async () => {
    const filePath = 'numeric.txt'
    await executeCodeWrite(
      { path: filePath, content: 'a\nb\nc\nd', project: 'TestProject' },
      stateManager
    )
    const readRes = await executeCodeRead(
      { path: filePath, project: 'TestProject', offset: '2', limit: '2' },
      stateManager
    )
    expect(readRes.ok).toBe(true)
    const parsed = JSON.parse(readRes.instruction)
    expect(parsed.offset).toBe(2)
    expect(parsed.totalLines).toBe(4)
    expect(parsed.content).toContain('2 | b')
    expect(parsed.content).toContain('3 | c')
    expect(parsed.content).not.toContain('1 | a')
  })

  it('edits file with exact string match', async () => {
    const filePath = 'code.ts'
    const initialCode = 'const val = 10\nconsole.log(val)'

    await executeCodeWrite(
      { path: filePath, content: initialCode, project: 'TestProject' },
      stateManager
    )

    const editRes = await executeCodeEdit(
      {
        path: filePath,
        target: 'const val = 10',
        replacement: 'const val = 42',
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(true)

    const fullPath = path.join(tempTestDir, filePath)
    const updated = fs.readFileSync(fullPath, 'utf-8')
    expect(updated).toBe('const val = 42\nconsole.log(val)')
  })

  it('reports changed-line counts as step badges after an edit', async () => {
    const filePath = 'badges.ts'
    await executeCodeWrite(
      { path: filePath, content: 'alpha\nbeta\ngamma', project: 'TestProject' },
      stateManager
    )

    const editRes = await executeCodeEdit(
      {
        path: filePath,
        target: 'beta',
        replacement: 'BETA\nBETA2',
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(true)
    expect(editRes.step?.badges).toEqual([
      { text: '+2', tone: 'success' },
      { text: '-1', tone: 'danger' }
    ])
  })

  it('scales changed-line counts by occurrence for replaceAll', async () => {
    const filePath = 'replace-all.txt'
    await executeCodeWrite(
      { path: filePath, content: 'foo one\nfoo two', project: 'TestProject' },
      stateManager
    )

    const editRes = await executeCodeEdit(
      {
        path: filePath,
        target: 'foo',
        replacement: 'bar',
        replaceAll: true,
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(true)
    expect(editRes.step?.badges).toEqual([
      { text: '+2', tone: 'success' },
      { text: '-2', tone: 'danger' }
    ])
  })

  it('refuses edit if target is not unique and replaceAll is false', async () => {
    const filePath = 'multi.txt'
    const initial = 'foo bar foo baz'

    await executeCodeWrite(
      { path: filePath, content: initial, project: 'TestProject' },
      stateManager
    )

    const editRes = await executeCodeEdit(
      {
        path: filePath,
        target: 'foo',
        replacement: 'qux',
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(false)
    expect(editRes.error).toContain('encontrado 2 vezes')
  })

  it('does not treat the string "false" as replaceAll true', async () => {
    const filePath = 'strict-bool.txt'
    await executeCodeWrite(
      { path: filePath, content: 'foo foo', project: 'TestProject' },
      stateManager
    )
    const editRes = await executeCodeEdit(
      {
        path: filePath,
        target: 'foo',
        replacement: 'bar',
        replaceAll: 'false',
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(false)
    expect(String(editRes.error)).toContain('encontrado 2 vezes')
  })

  it('switches active project per threadId and reflects in code_projects', async () => {
    const threadId = 'thread_42'

    // Switch to TestProject
    const useRes = await executeCodeProjectUse(
      { project: 'TestProject' },
      stateManager,
      { toolName: 'code_project_use', args: {}, threadId }
    )
    expect(useRes.ok).toBe(true)

    // Check code_projects
    const listRes = await executeCodeProjects(
      {},
      stateManager,
      { toolName: 'code_projects', args: {}, threadId }
    )
    expect(listRes.ok).toBe(true)
    const data = JSON.parse(listRes.instruction)
    expect(data.activeProject).toBe('TestProject')
  })

  it('reads stream slices efficiently with accurate line count', async () => {
    const filePath = 'lines.txt'
    const totalLines = 1000
    const content = Array.from({ length: totalLines }, (_, i) => `Line ${i + 1}`).join('\n')

    await executeCodeWrite(
      { path: filePath, content, project: 'TestProject' },
      stateManager
    )

    const readRes = await executeCodeRead(
      { path: filePath, project: 'TestProject', offset: 50, limit: 400 },
      stateManager
    )
    expect(readRes.ok).toBe(true)
    const parsed = JSON.parse(readRes.instruction)
    expect(parsed.totalLines).toBe(1000)
    expect(parsed.returnedLines).toBe(400)
    expect(parsed.hasMore).toBe(true)
    expect(parsed.nextOffset).toBe(450)
    expect(parsed.content).toContain('50 | Line 50')
    expect(parsed.content).toContain('449 | Line 449')
    expect(parsed.content).not.toContain('450 | Line 450')
    expect(parsed.hint).toBeUndefined()
  })

  it('counts trailing newline lines correctly without an extra phantom line', async () => {
    const filePath = 'trailing.txt'
    fs.writeFileSync(path.join(tempTestDir, filePath), 'a\nb\n', 'utf-8')
    const readRes = await executeCodeRead(
      { path: filePath, project: 'TestProject' },
      stateManager
    )
    expect(readRes.ok).toBe(true)
    const parsed = JSON.parse(readRes.instruction)
    expect(parsed.totalLines).toBe(2)
    expect(parsed.returnedLines).toBe(2)
    expect(parsed.hasMore).toBe(false)
  })

  it('widens tiny read windows to the minimum to save model rounds', async () => {
    const filePath = 'wide.txt'
    const content = Array.from({ length: 1000 }, (_, i) => `Line ${i + 1}`).join('\n')
    await executeCodeWrite({ path: filePath, content, project: 'TestProject' }, stateManager)

    const readRes = await executeCodeRead(
      { path: filePath, project: 'TestProject', offset: 100, limit: 20 },
      stateManager
    )
    const parsed = JSON.parse(readRes.instruction)
    expect(parsed.limit).toBe(300)
    expect(parsed.returnedLines).toBe(300)
    expect(parsed.content).toContain('100 | Line 100')
    expect(parsed.content).toContain('399 | Line 399')
    expect(parsed.nextOffset).toBe(400)
    expect(parsed.hint).toContain('20')
  })

  it('stops a widened read at the end of a short file', async () => {
    const filePath = 'short.txt'
    const content = Array.from({ length: 150 }, (_, i) => `Line ${i + 1}`).join('\n')
    await executeCodeWrite({ path: filePath, content, project: 'TestProject' }, stateManager)

    const readRes = await executeCodeRead(
      { path: filePath, project: 'TestProject', offset: 50, limit: 10 },
      stateManager
    )
    const parsed = JSON.parse(readRes.instruction)
    expect(parsed.returnedLines).toBe(101)
    expect(parsed.hasMore).toBe(false)
    expect(parsed.content).toContain('150 | Line 150')
  })

  it('edits file with multiple atomic chunks and CRLF tolerance', async () => {
    const filePath = 'crlf.ts'
    const initialCode = 'function a() {\r\n  return 1\r\n}\r\nfunction b() {\r\n  return 2\r\n}'

    await executeCodeWrite(
      { path: filePath, content: initialCode, project: 'TestProject' },
      stateManager
    )

    // Send chunks with LF only (typical LLM output) against CRLF file
    const editRes = await executeCodeEdit(
      {
        path: filePath,
        chunks: [
          { target: 'return 1', replacement: 'return 10' },
          { target: 'return 2', replacement: 'return 20' }
        ],
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(true)
    const parsed = JSON.parse(editRes.instruction)
    expect(parsed.chunksApplied).toBe(2)
    expect(parsed.replacementsCount).toBe(2)

    const fullPath = path.join(tempTestDir, filePath)
    const updated = fs.readFileSync(fullPath, 'utf-8')
    expect(updated).toBe('function a() {\r\n  return 10\r\n}\r\nfunction b() {\r\n  return 20\r\n}')
  })

  it('preserves the predominant newline style instead of forcing CRLF', async () => {
    const filePath = 'mixed.ts'
    const initialCode = 'one\ntwo\nthree\r\nfour'
    await executeCodeWrite(
      { path: filePath, content: initialCode, project: 'TestProject' },
      stateManager
    )
    const editRes = await executeCodeEdit(
      {
        path: filePath,
        target: 'two',
        replacement: 'TWO',
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(true)
    const updated = fs.readFileSync(path.join(tempTestDir, filePath), 'utf-8')
    expect(updated).not.toContain('\r\n')
    expect(updated).toBe('one\nTWO\nthree\nfour')
  })

  it('aborts all chunks atomically if any chunk target is missing', async () => {
    const filePath = 'atomic.ts'
    const initialCode = 'const x = 1\nconst y = 2'

    await executeCodeWrite(
      { path: filePath, content: initialCode, project: 'TestProject' },
      stateManager
    )

    const editRes = await executeCodeEdit(
      {
        path: filePath,
        chunks: [
          { target: 'const x = 1', replacement: 'const x = 99' },
          { target: 'const NON_EXISTENT = 3', replacement: 'const z = 3' }
        ],
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(false)
    expect(editRes.error).toContain('não foi encontrado')

    // Original file must NOT have been partially modified
    const fullPath = path.join(tempTestDir, filePath)
    const afterFailedEdit = fs.readFileSync(fullPath, 'utf-8')
    expect(afterFailedEdit).toBe(initialCode)
  })

  it('refuses a chunk without replacement instead of deleting silently', async () => {
    const filePath = 'chunks.txt'
    await executeCodeWrite(
      { path: filePath, content: 'alpha\nbeta\ngamma', project: 'TestProject' },
      stateManager
    )
    const editRes = await executeCodeEdit(
      {
        path: filePath,
        chunks: [
          { target: 'alpha', replacement: 'ALPHA' },
          { target: 'beta' }
        ],
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(false)
    expect(String(editRes.error)).toContain('bloco 2')
    expect(String(editRes.error)).toContain('replacement')
    expect(fs.readFileSync(path.join(tempTestDir, filePath), 'utf-8')).toBe(
      'alpha\nbeta\ngamma'
    )
  })

  it('allows explicit empty replacement in a chunk', async () => {
    const filePath = 'delete-chunk.txt'
    await executeCodeWrite(
      { path: filePath, content: 'alpha\nbeta\ngamma', project: 'TestProject' },
      stateManager
    )
    const editRes = await executeCodeEdit(
      {
        path: filePath,
        chunks: [{ target: 'beta\n', replacement: '' }],
        project: 'TestProject'
      },
      stateManager
    )
    expect(editRes.ok).toBe(true)
    expect(fs.readFileSync(path.join(tempTestDir, filePath), 'utf-8')).toBe('alpha\ngamma')
  })

  it('rejects editing or writing over a directory with a friendly error', async () => {
    fs.mkdirSync(path.join(tempTestDir, 'folder'), { recursive: true })
    const writeRes = await executeCodeWrite(
      { path: 'folder', content: 'x', project: 'TestProject' },
      stateManager
    )
    expect(writeRes.ok).toBe(false)
    expect(String(writeRes.error)).toContain('diretório')

    const editRes = await executeCodeEdit(
      { path: 'folder', target: 'x', replacement: 'y', project: 'TestProject' },
      stateManager
    )
    expect(editRes.ok).toBe(false)
    expect(String(editRes.error)).toContain('diretório')
  })

  it('refuses a symlink that points outside the project', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-outside-'))
    try {
      const secret = path.join(outsideDir, 'secret.txt')
      fs.writeFileSync(secret, 'segredo', 'utf-8')
      const linkPath = path.join(tempTestDir, 'link.txt')
      fs.symlinkSync(secret, linkPath, 'file')

      await expect(
        executeCodeRead({ path: 'link.txt', project: 'TestProject' }, stateManager)
      ).rejects.toThrow('Acesso negado')

      const listRes = await executeCodeList(
        { path: '.', depth: 1, project: 'TestProject' },
        stateManager
      )
      expect(listRes.ok).toBe(true)
      const data = JSON.parse(listRes.instruction)
      const linkEntry = data.entries.find((entry: any) => entry.name === 'link.txt')
      expect(linkEntry?.type).toBe('symlink')
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('blocks reading sensitive credential files', async () => {
    fs.writeFileSync(path.join(tempTestDir, '.env'), 'API_KEY=secret', 'utf-8')
    fs.writeFileSync(path.join(tempTestDir, 'id_rsa'), 'PRIVATE KEY', 'utf-8')
    for (const file of ['.env', 'id_rsa']) {
      const res = await executeCodeRead({ path: file, project: 'TestProject' }, stateManager)
      expect(res.ok).toBe(false)
      expect(String(res.error)).toContain('sensível')
    }
  })

  it('preserves UTF-8 BOM across read and edit', async () => {
    const filePath = 'bom.txt'
    const fullPath = path.join(tempTestDir, filePath)
    fs.writeFileSync(fullPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('linha1\r\nlinha2', 'utf-8')]))

    const readRes = await executeCodeRead(
      { path: filePath, project: 'TestProject' },
      stateManager
    )
    expect(readRes.ok).toBe(true)
    const parsed = JSON.parse(readRes.instruction)
    expect(parsed.content).not.toContain('\uFEFF')
    expect(parsed.content).toContain('1 | linha1')
    expect(parsed.totalLines).toBe(2)

    const editRes = await executeCodeEdit(
      { path: filePath, target: 'linha1', replacement: 'LINHA1', project: 'TestProject' },
      stateManager
    )
    expect(editRes.ok).toBe(true)
    const bytes = fs.readFileSync(fullPath)
    expect(bytes[0]).toBe(0xef)
    expect(bytes[1]).toBe(0xbb)
    expect(bytes[2]).toBe(0xbf)
    expect(bytes.subarray(3).toString('utf-8')).toBe('LINHA1\r\nlinha2')
  })

  it('refuses binary and invalid UTF-8 files instead of corrupting them', async () => {
    const latin1Path = path.join(tempTestDir, 'latin1.txt')
    fs.writeFileSync(latin1Path, Buffer.from([0x63, 0x61, 0x66, 0xe9]))
    const binaryPath = path.join(tempTestDir, 'binary.dat')
    fs.writeFileSync(binaryPath, Buffer.from([0x01, 0x00, 0x02, 0x03]))

    const readLatin = await executeCodeRead(
      { path: 'latin1.txt', project: 'TestProject' },
      stateManager
    )
    expect(readLatin.ok).toBe(false)
    expect(String(readLatin.error)).toContain('UTF-8')

    const editLatin = await executeCodeEdit(
      { path: 'latin1.txt', target: 'caf', replacement: 'CAF', project: 'TestProject' },
      stateManager
    )
    expect(editLatin.ok).toBe(false)
    expect(String(editLatin.error)).toContain('UTF-8')
    expect(fs.readFileSync(latin1Path)).toEqual(Buffer.from([0x63, 0x61, 0x66, 0xe9]))

    const readBinary = await executeCodeRead(
      { path: 'binary.dat', project: 'TestProject' },
      stateManager
    )
    expect(readBinary.ok).toBe(false)
    expect(String(readBinary.error)).toContain('binário')

    const writeBinary = await executeCodeWrite(
      { path: 'binary.dat', content: 'text', project: 'TestProject' },
      stateManager
    )
    expect(writeBinary.ok).toBe(false)
    expect(String(writeBinary.error)).toContain('binário')
    expect(fs.readFileSync(binaryPath)).toEqual(Buffer.from([0x01, 0x00, 0x02, 0x03]))
  })

  it('refuses files larger than 20MB for read and edit', async () => {
    const largePath = path.join(tempTestDir, 'large.txt')
    fs.writeFileSync(largePath, 'start', 'utf-8')
    fs.truncateSync(largePath, 20 * 1024 * 1024 + 1)

    const readRes = await executeCodeRead(
      { path: 'large.txt', project: 'TestProject' },
      stateManager
    )
    expect(readRes.ok).toBe(false)
    expect(String(readRes.error)).toContain('muito grande')

    const editRes = await executeCodeEdit(
      { path: 'large.txt', target: 'start', replacement: 'end', project: 'TestProject' },
      stateManager
    )
    expect(editRes.ok).toBe(false)
    expect(String(editRes.error)).toContain('muito grande')
  })

  it('rejects NUL and lone-surrogate content in code_write', async () => {
    const nul = await executeCodeWrite(
      { path: 'nul.txt', content: 'a\u0000b', project: 'TestProject' },
      stateManager
    )
    expect(nul.ok).toBe(false)
    const lone = await executeCodeWrite(
      { path: 'lone.txt', content: 'x\uD800y', project: 'TestProject' },
      stateManager
    )
    expect(lone.ok).toBe(false)
  })

  it('records checkpoints only after a successful write/edit and leaves no temp files', async () => {
    const threadId = `thread_checkpoint_${Date.now()}`
    clearCheckpoints(threadId)
    try {
      const filePath = 'checkpoint.txt'
      await executeCodeWrite(
        { path: filePath, content: 'initial', project: 'TestProject' },
        stateManager,
        { toolName: 'code_write', args: {}, threadId }
      )
      expect(getCheckpoints(threadId)).toHaveLength(1)

      const failedEdit = await executeCodeEdit(
        { path: filePath, target: 'missing', replacement: 'x', project: 'TestProject' },
        stateManager,
        { toolName: 'code_edit', args: {}, threadId }
      )
      expect(failedEdit.ok).toBe(false)
      expect(getCheckpoints(threadId)).toHaveLength(1)

      const successfulEdit = await executeCodeEdit(
        { path: filePath, target: 'initial', replacement: 'changed', project: 'TestProject' },
        stateManager,
        { toolName: 'code_edit', args: {}, threadId }
      )
      expect(successfulEdit.ok).toBe(true)
      const checkpoints = getCheckpoints(threadId)
      expect(checkpoints).toHaveLength(2)
      expect(checkpoints[1].previousContent).toBe('initial')

      const files = fs.readdirSync(tempTestDir)
      expect(files.some((name) => name.endsWith('.tmp'))).toBe(false)
    } finally {
      clearCheckpoints(threadId)
    }
  })

  it('lists nested entries with POSIX separators', async () => {
    fs.mkdirSync(path.join(tempTestDir, 'src', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(tempTestDir, 'src', 'nested', 'deep.ts'), 'const x = 1\n')
    const res = await executeCodeList(
      { path: '.', depth: 3, project: 'TestProject' },
      stateManager
    )
    expect(res.ok).toBe(true)
    const data = JSON.parse(res.instruction)
    const names = data.entries.map((entry: any) => entry.name)
    expect(names).toContain('src/nested/deep.ts')
    expect(names.every((name: string) => !name.includes('\\'))).toBe(true)
  })
})
