import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const isolatedStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-attach-store-'))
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
const { executeCodeAttach } = require('../tools/attachments.ts')
const { executeCodeRead } = require('../tools/files.ts')

function attachmentContext(stagedPath: string, name = 'foto.png') {
  return {
    toolName: 'code_attach',
    args: {},
    threadId: 'thread_attach',
    attachments: [
      { id: 'att-1', name, mimeType: 'image/png', size: 7, path: stagedPath, kind: 'image' }
    ]
  }
}

describe('attachment tools (code_attach)', () => {
  let projectDir: string
  let stagingDir: string
  let stagedPath: string
  let stateManager: any

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_attach_project_'))
    stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_attach_staging_'))
    stagedPath = path.join(stagingDir, 'att-1-foto.png')
    fs.writeFileSync(stagedPath, Buffer.from('PNGDATA'))

    stateManager = new CodeStateManager()
    stateManager.getState().projects.push({
      id: 'p_attach',
      name: 'AttachProject',
      path: projectDir,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
  })

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true })
    fs.rmSync(stagingDir, { recursive: true, force: true })
  })

  it('copies an attachment by name into the project root by default', async () => {
    const res = await executeCodeAttach(
      { attachment: 'foto.png', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )

    expect(res.ok).toBe(true)
    const parsed = JSON.parse(res.instruction)
    expect(parsed.path).toBe(path.join(projectDir, 'foto.png'))
    expect(fs.readFileSync(parsed.path, 'utf-8')).toBe('PNGDATA')
  })

  it('accepts the working-copy path and honors destination and fileName', async () => {
    const res = await executeCodeAttach(
      {
        attachment: stagedPath,
        destination: 'assets/logo.png',
        project: 'AttachProject'
      },
      stateManager,
      attachmentContext(stagedPath)
    )

    expect(res.ok).toBe(true)
    const parsed = JSON.parse(res.instruction)
    expect(parsed.path).toBe(path.join(projectDir, 'assets', 'logo.png'))
    expect(fs.existsSync(parsed.path)).toBe(true)
  })

  it('treats an extension-less destination as a folder', async () => {
    const res = await executeCodeAttach(
      { attachment: 'foto.png', destination: 'assets/imagens', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )

    expect(res.ok).toBe(true)
    expect(fs.existsSync(path.join(projectDir, 'assets', 'imagens', 'foto.png'))).toBe(true)
  })

  it('rejects an attachment outside the message allowlist', async () => {
    const res = await executeCodeAttach(
      { attachment: '../../outro.png', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )

    expect(res.ok).toBe(false)
    expect(String(res.error)).toContain('não encontrado entre os anexos')
  })

  it('rejects a message without attachments', async () => {
    const res = await executeCodeAttach(
      { attachment: 'foto.png', project: 'AttachProject' },
      stateManager,
      { toolName: 'code_attach', args: {}, threadId: 'thread_attach' }
    )

    expect(res.ok).toBe(false)
    expect(String(res.error)).toContain('Nenhum anexo disponível')
  })

  it('requires an explicit destination when no project is active', async () => {
    const res = await executeCodeAttach(
      { attachment: 'foto.png' },
      stateManager,
      attachmentContext(stagedPath)
    )

    expect(res.ok).toBe(false)
    expect(String(res.error)).toContain('Nenhum projeto ativo')
  })

  it('refuses a destination outside the project perimeter', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_attach_outside_'))
    try {
      const res = await executeCodeAttach(
        { attachment: 'foto.png', destination: path.join(outsideDir, 'copia.png'), project: 'AttachProject' },
        stateManager,
        attachmentContext(stagedPath)
      )
      expect(res.ok).toBe(false)
      expect(String(res.error)).toContain('fora do perímetro')
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('refuses to write into the attachment staging folder', async () => {
    // Staged copies can live inside the project perimeter (home mode); writing
    // there would corrupt the read-only source, so the tool refuses it.
    const innerStaging = path.join(projectDir, '.attachments')
    fs.mkdirSync(innerStaging, { recursive: true })
    const innerCopy = path.join(innerStaging, 'att-2-doc.txt')
    fs.writeFileSync(innerCopy, 'DOC')

    const res = await executeCodeAttach(
      { attachment: 'doc.txt', destination: path.join(innerStaging, 'copia.txt'), project: 'AttachProject' },
      stateManager,
      attachmentContext(innerCopy, 'doc.txt')
    )

    expect(res.ok).toBe(false)
    expect(String(res.error)).toContain('pasta de anexos')
  })

  it('requires overwrite when the destination already exists', async () => {
    fs.writeFileSync(path.join(projectDir, 'foto.png'), 'antigo')

    const blocked = await executeCodeAttach(
      { attachment: 'foto.png', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(blocked.ok).toBe(false)
    expect(String(blocked.error)).toContain('overwrite')

    const overwritten = await executeCodeAttach(
      { attachment: 'foto.png', project: 'AttachProject', overwrite: true },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(overwritten.ok).toBe(true)
    expect(fs.readFileSync(path.join(projectDir, 'foto.png'), 'utf-8')).toBe('PNGDATA')
  })

  it('reads the staged copy but cannot write to it', async () => {
    const readable = await executeCodeRead(
      { path: stagedPath, project: 'AttachProject' },
      stateManager,
      {
        toolName: 'code_read',
        args: {},
        threadId: 'thread_attach',
        attachments: [{ id: 'att-1', name: 'foto.png', path: stagedPath, kind: 'image' }]
      }
    )
    expect(readable.ok).toBe(true)
    expect(JSON.parse(readable.instruction).content).toContain('PNGDATA')

    const denied = executeCodeRead(
      { path: stagedPath, project: 'AttachProject' },
      stateManager,
      { toolName: 'code_read', args: {}, threadId: 'thread_attach' }
    )
    await expect(denied).rejects.toThrow('Acesso negado')
  })

  it('sanitizes Windows reserved names and preserves extensions when truncating', async () => {
    const reserved = await executeCodeAttach(
      { attachment: 'foto.png', fileName: 'CON.txt', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(reserved.ok).toBe(true)
    expect(path.basename(JSON.parse(reserved.instruction).path)).toBe('_CON.txt')

    const reservedNoExt = await executeCodeAttach(
      { attachment: 'foto.png', fileName: 'aux', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(reservedNoExt.ok).toBe(true)
    expect(path.basename(JSON.parse(reservedNoExt.instruction).path)).toBe('_aux')

    const longName = `${'a'.repeat(200)}.png`
    const longRes = await executeCodeAttach(
      { attachment: 'foto.png', fileName: longName, project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(longRes.ok).toBe(true)
    const savedName = path.basename(JSON.parse(longRes.instruction).path)
    expect(savedName.length).toBeLessThanOrEqual(120)
    expect(savedName.endsWith('.png')).toBe(true)
  })

  it('treats extensionless files like LICENSE and Makefile as files, not folders', async () => {
    const license = await executeCodeAttach(
      { attachment: 'foto.png', destination: 'LICENSE', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(license.ok).toBe(true)
    expect(JSON.parse(license.instruction).path).toBe(path.join(projectDir, 'LICENSE'))

    const makefile = await executeCodeAttach(
      { attachment: 'foto.png', destination: 'docs/Makefile', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(makefile.ok).toBe(true)
    expect(JSON.parse(makefile.instruction).path).toBe(
      path.join(projectDir, 'docs', 'Makefile')
    )
  })

  it('blocks writing into any canonical attachment staging directory', async () => {
    const stage2 = path.join(projectDir, '.stage2')
    fs.mkdirSync(stage2, { recursive: true })
    const otherStaged = path.join(stage2, 'att-9-other.txt')
    fs.writeFileSync(otherStaged, 'OTHER')
    const context = {
      toolName: 'code_attach',
      args: {},
      threadId: 'thread_attach',
      attachments: [
        { id: 'att-1', name: 'foto.png', path: stagedPath, kind: 'image' },
        { id: 'att-9', name: 'other.txt', path: otherStaged, kind: 'file' }
      ]
    }
    const res = await executeCodeAttach(
      {
        attachment: stagedPath,
        destination: path.join(stage2, 'copy.txt'),
        project: 'AttachProject'
      },
      stateManager,
      context
    )
    expect(res.ok).toBe(false)
    expect(String(res.error)).toContain('pasta de anexos')
  })

  it('rejects overwriting a destination symlink that escapes the project', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_attach_outside_'))
    try {
      const outsideFile = path.join(outsideDir, 'fora.png')
      fs.writeFileSync(outsideFile, 'OUTSIDE')
      const linkPath = path.join(projectDir, 'escape.png')
      fs.symlinkSync(outsideFile, linkPath, 'file')

      const res = await executeCodeAttach(
        {
          attachment: 'foto.png',
          destination: 'escape.png',
          overwrite: true,
          project: 'AttachProject'
        },
        stateManager,
        attachmentContext(stagedPath)
      )
      expect(res.ok).toBe(false)
      expect(fs.readFileSync(outsideFile, 'utf-8')).toBe('OUTSIDE')
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('warns when overwriting a binary target has no rollback checkpoint', async () => {
    fs.writeFileSync(path.join(projectDir, 'foto.png'), Buffer.from([0, 1, 2, 3]))
    const res = await executeCodeAttach(
      { attachment: 'foto.png', overwrite: true, project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(res.ok).toBe(true)
    const parsed = JSON.parse(res.instruction)
    expect(parsed.warning).toContain('binário')
    expect(fs.readFileSync(path.join(projectDir, 'foto.png'), 'utf-8')).toBe('PNGDATA')
  })

  it('copies atomically without leaving temp files behind', async () => {
    const res = await executeCodeAttach(
      { attachment: 'foto.png', project: 'AttachProject' },
      stateManager,
      attachmentContext(stagedPath)
    )
    expect(res.ok).toBe(true)
    const leftovers = fs.readdirSync(projectDir).filter((name) => name.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })

  it('tolerates malformed attachment payloads and deduplicates repeated copies', async () => {
    const context = {
      toolName: 'code_attach',
      args: {},
      threadId: 'thread_attach',
      attachments: [
        null,
        {},
        { name: 'sem-caminho' },
        { id: 'att-1', name: 'foto.png', path: stagedPath, kind: 'image' },
        { id: 'att-1b', name: 'foto.png', path: stagedPath, kind: 'image' }
      ]
    }
    const res = await executeCodeAttach(
      { attachment: 'foto.png', destination: 'dedup.png', project: 'AttachProject' },
      stateManager,
      context
    )
    expect(res.ok).toBe(true)
    expect(fs.readFileSync(path.join(projectDir, 'dedup.png'), 'utf-8')).toBe('PNGDATA')
  })

  it('refuses attachments above the explicit size limit before copying', async () => {
    const bigPath = path.join(stagingDir, 'att-big.bin')
    fs.writeFileSync(bigPath, '')
    fs.truncateSync(bigPath, 50 * 1024 * 1024 + 1)
    const res = await executeCodeAttach(
      { attachment: 'big.bin', destination: 'big.bin', project: 'AttachProject' },
      stateManager,
      {
        toolName: 'code_attach',
        args: {},
        threadId: 'thread_attach',
        attachments: [
          { id: 'att-big', name: 'big.bin', path: bigPath, kind: 'file' }
        ]
      }
    )
    expect(res.ok).toBe(false)
    expect(String(res.error)).toContain('muito grande')
    expect(fs.existsSync(path.join(projectDir, 'big.bin'))).toBe(false)
  })
})
