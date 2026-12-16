import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const { CodeStateManager } = require('../core/storage.ts')
const { executeCodeProjectUse, executeCodeChatContext } = require('../tools/projects.ts')
const { executeCodeRead } = require('../tools/files.ts')
const {
  attachProjectInstructions,
  readProjectInstructions,
  resolveProjectForPath,
  MAX_INSTRUCTION_FILE_BYTES
} = require('../core/project-instructions.ts')

const threadContext = { toolName: 'code_project_use', args: {}, threadId: 'thread_agents' }

describe('Project instructions (AGENTS.md)', () => {
  let tempTestDir: string
  let stateManager: any
  let indexPath: string

  beforeEach(() => {
    tempTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_code_instr_'))
    indexPath = path.join(tempTestDir, 'index.ts')
    fs.writeFileSync(indexPath, 'export const x = 1\n', 'utf8')

    stateManager = new CodeStateManager()
    const state = stateManager.getState()
    state.projects.push({
      id: 'p_instr',
      name: 'InstrProject',
      path: tempTestDir,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(tempTestDir, { recursive: true, force: true })
    } catch {}
  })

  it('loads AGENTS.md into the result when entering the project', async () => {
    fs.writeFileSync(
      path.join(tempTestDir, 'AGENTS.md'),
      '# Regras do projeto\nUse pnpm e rode os testes antes de commitar.',
      'utf8'
    )

    const res = await executeCodeProjectUse({ project: 'InstrProject' }, stateManager, threadContext)
    expect(res.ok).toBe(true)
    expect(res.instruction).toContain('Projeto ativo')
    expect(res.instruction).toContain('AGENTS.md')
    expect(res.instruction).toContain('Use pnpm e rode os testes antes de commitar.')
  })

  it('does not mention instructions when the project has no AGENTS.md', async () => {
    const res = await executeCodeProjectUse({ project: 'InstrProject' }, stateManager, threadContext)
    expect(res.ok).toBe(true)
    expect(res.instruction).toContain('Projeto ativo')
    expect(res.instruction).not.toContain('AGENTS.md')
  })

  it('truncates very large instruction files with a continuation hint', async () => {
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), 'x'.repeat(30000), 'utf8')

    const res = await executeCodeProjectUse({ project: 'InstrProject' }, stateManager, threadContext)
    expect(res.ok).toBe(true)
    expect(res.instruction).toContain('AGENTS.md')
    expect(res.instruction).toContain('truncado')
    expect(res.instruction.length).toBeLessThan(30000)
  })

  it('auto-attaches AGENTS.md on the first touch, even without code_project_use', async () => {
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), '# Convenções\nRode os testes.', 'utf8')

    const first = await executeCodeRead({ path: indexPath }, stateManager, threadContext)
    expect(JSON.parse(first.instruction).projectInstructions).toContain('Rode os testes.')

    // Cooldown: the same thread does not receive the document again right away.
    const second = await executeCodeRead({ path: indexPath }, stateManager, threadContext)
    expect(JSON.parse(second.instruction).projectInstructions).toBeUndefined()

    // A different thread gets it again.
    const other = await executeCodeRead({ path: indexPath }, stateManager, {
      ...threadContext,
      threadId: 'thread_other'
    })
    expect(JSON.parse(other.instruction).projectInstructions).toContain('Rode os testes.')
  })

  it('does not duplicate the document right after code_project_use in the same thread', async () => {
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), '# Convenções\nRode os testes.', 'utf8')

    await executeCodeProjectUse({ project: 'InstrProject' }, stateManager, threadContext)
    const read = await executeCodeRead({ path: indexPath }, stateManager, threadContext)
    expect(JSON.parse(read.instruction).projectInstructions).toBeUndefined()
  })

  it('code_chat_context respects cooldown across consecutive user messages', async () => {
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), '# Convenções\nRegra secreta.', 'utf8')
    await executeCodeProjectUse({ project: 'InstrProject' }, stateManager, threadContext)

    // First prompt hook right after project use: instructions are in cooldown, so not duplicated
    const firstPrompt = await executeCodeChatContext({}, stateManager, threadContext)
    expect(firstPrompt.ok).toBe(true)
    expect(firstPrompt.instruction).toContain('InstrProject')
    expect(firstPrompt.instruction).not.toContain('Regra secreta.')
  })

  it('skips a symlinked AGENTS.md that points outside the project', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_code_outside_'))
    try {
      const secret = path.join(outsideDir, 'secret.md')
      fs.writeFileSync(secret, 'SUPER SECRET OUTSIDE CONTENT', 'utf8')
      const linkPath = path.join(tempTestDir, 'AGENTS.md')
      try {
        fs.symlinkSync(secret, linkPath, 'file')
      } catch {
        return // symlink creation requires extra privileges on some Windows setups
      }
      expect(readProjectInstructions(tempTestDir)).toBeNull()
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('skips a directory junction/symlink that escapes the project root', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_code_outside_dir_'))
    try {
      fs.writeFileSync(path.join(outsideDir, 'copilot-instructions.md'), 'SECRET JUNCTION CONTENT', 'utf8')
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      const githubDir = path.join(tempTestDir, '.github')
      try {
        fs.symlinkSync(outsideDir, githubDir, linkType)
      } catch {
        return
      }
      expect(readProjectInstructions(tempTestDir)).toBeNull()
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('skips instruction files larger than the byte ceiling', () => {
    fs.writeFileSync(
      path.join(tempTestDir, 'AGENTS.md'),
      'x'.repeat(MAX_INSTRUCTION_FILE_BYTES + 1024),
      'utf8'
    )
    expect(readProjectInstructions(tempTestDir)).toBeNull()
  })

  it('never fails a completed operation when saving attachment bookkeeping throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), 'Regra segura.', 'utf8')
    const failingManager = {
      save: async () => {
        throw new Error('storage offline')
      }
    }
    const state = {
      instructionAttachments: {},
      projects: [
        {
          id: 'p_instr',
          name: 'InstrProject',
          path: tempTestDir,
          addedBy: 'page',
          createdAt: new Date().toISOString()
        }
      ]
    }
    const result = await attachProjectInstructions(failingManager, state, {
      threadId: 't_save_fail',
      project: state.projects[0],
      force: true
    })
    expect(result).toContain('Regra segura.')
  })

  it('ignores future attachment timestamps so they do not suppress re-attachment', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), '# Convenções\nRegra futura.', 'utf8')
    await executeCodeProjectUse({ project: 'InstrProject' }, stateManager, threadContext)

    const state = stateManager.getState()
    for (const key of Object.keys(state.instructionAttachments || {})) {
      state.instructionAttachments![key] = Date.now() + 10 * 365 * 24 * 60 * 60 * 1000
    }

    const read = await executeCodeRead({ path: indexPath }, stateManager, threadContext)
    expect(JSON.parse(read.instruction).projectInstructions).toContain('Regra futura.')
  })

  it('builds unambiguous attachment keys for thread/project ids containing separators', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), 'Regra chave.', 'utf8')
    const state: any = { instructionAttachments: {}, projects: [] }
    const manager = { save: async () => {} }

    const first = await attachProjectInstructions(manager, state, {
      threadId: 'a',
      project: { id: 'b:c', name: 'P1', path: tempTestDir },
      force: true
    })
    expect(first).toContain('Regra chave.')
    const firstKeys = Object.keys(state.instructionAttachments)
    expect(firstKeys).toHaveLength(1)

    const second = await attachProjectInstructions(manager, state, {
      threadId: 'a:b',
      project: { id: 'c', name: 'P2', path: tempTestDir },
      force: true
    })
    expect(second).toContain('Regra chave.')
    expect(Object.keys(state.instructionAttachments)).toHaveLength(2)
    expect(Object.keys(state.instructionAttachments)).not.toEqual(firstKeys)
  })

  it('tolerates malformed state and invalid project paths without throwing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const manager = { save: async () => {} }
    expect(await attachProjectInstructions(manager, null as any, { force: true })).toBe('')
    expect(
      await attachProjectInstructions(manager, { instructionAttachments: 'bad', projects: 'bad' } as any, {
        threadId: 't',
        project: { id: 'p', name: 'P', path: tempTestDir },
        force: true
      })
    ).toBe('')
    expect(readProjectInstructions('')).toBeNull()
    expect(readProjectInstructions(path.join(tempTestDir, 'missing-dir'))).toBeNull()
    expect(resolveProjectForPath({ projects: 'bad' }, indexPath)).toBeNull()
    expect(resolveProjectForPath({ projects: [null, { id: 'x' }] }, indexPath)).toBeNull()

    const state: any = {
      instructionAttachments: 'bad',
      projects: [
        {
          id: 'p_instr',
          name: 'InstrProject',
          path: tempTestDir,
          addedBy: 'page',
          createdAt: new Date().toISOString()
        }
      ]
    }
    fs.writeFileSync(path.join(tempTestDir, 'AGENTS.md'), 'Regra tolerante.', 'utf8')
    const result = await attachProjectInstructions(manager, state, {
      threadId: 't_malformed',
      project: { id: 'valid', name: 'Valid', path: tempTestDir },
      force: true
    })
    expect(result).toContain('Regra tolerante.')
  })
})
