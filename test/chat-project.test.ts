import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const { CodeStateManager, createDefaultState } = require('../core/storage.ts')
const { executeCodeSettings } = require('../routes/settings.ts')
const projectInstructions = require('../core/project-instructions.ts')
const runtime = require('../runtime.ts')

function managerFor(state: any, options: { failSave?: boolean } = {}) {
  let saveCalls = 0
  let failSave = options.failSave === true
  return {
    load: async () => state,
    save: async () => {
      saveCalls++
      if (failSave) throw new Error('disk full')
    },
    getState: () => state,
    getSaveCalls: () => saveCalls,
    setFailSave: (value: boolean) => {
      failSave = value
    }
  }
}

describe('chat project selector backend actions', () => {
  let root: string
  let stateManager: any

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_chat_proj_'))
    stateManager = new CodeStateManager()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {}
  })

  it('retrieves chat project and identifies git branch if repo present', async () => {
    // Cria projeto com .git/HEAD
    const projectDir = path.join(root, 'repo1')
    const gitDir = path.join(projectDir, '.git')
    fs.mkdirSync(gitDir, { recursive: true })
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature/chat-elements\n')

    // Cadastra o projeto
    const addRes = await executeCodeSettings(
      { action: 'add_project', path: projectDir, name: 'Repo1', threadId: 'session_abc' },
      stateManager
    )
    expect(addRes.ok).toBe(true)

    // Consulta status do projeto no chat
    const getRes = await executeCodeSettings(
      { action: 'get_chat_project', threadId: 'session_abc' },
      stateManager
    )
    expect(getRes.ok).toBe(true)
    expect(getRes.activeProject).not.toBeNull()
    expect(getRes.activeProject.name).toBe('Repo1')
    expect(getRes.gitBranch).toBe('feature/chat-elements')

    // Alterna para Sem Projeto
    const setNone = await executeCodeSettings(
      { action: 'set_chat_project', threadId: 'session_abc', projectId: 'home' },
      stateManager
    )
    expect(setNone.ok).toBe(true)
    expect(setNone.activeProject).toBeNull()
    expect(setNone.gitBranch).toBeNull()
  })

  it('returns null gitBranch when directory is not a git repository', async () => {
    const plainDir = path.join(root, 'plain-project')
    fs.mkdirSync(plainDir, { recursive: true })

    const addRes = await executeCodeSettings(
      { action: 'add_project', path: plainDir, name: 'Plain', threadId: 'session_xyz' },
      stateManager
    )
    expect(addRes.ok).toBe(true)

    const getRes = await executeCodeSettings(
      { action: 'get_chat_project', threadId: 'session_xyz' },
      stateManager
    )
    expect(getRes.ok).toBe(true)
    expect(getRes.activeProject.name).toBe('Plain')
    expect(getRes.gitBranch).toBeNull()
  })

  it('new sessions inherit the last selected project until "Sem Projeto" is chosen', async () => {
    const projectDir = path.join(root, 'inherit-project')
    fs.mkdirSync(projectDir, { recursive: true })

    const addRes = await executeCodeSettings(
      { action: 'add_project', path: projectDir, name: 'Inherit', threadId: 'session_1' },
      stateManager
    )
    expect(addRes.ok).toBe(true)

    // Brand-new session picks up the last project.
    const fresh = await executeCodeSettings(
      { action: 'get_chat_project', threadId: 'session_2' },
      stateManager
    )
    expect(fresh.inherited).toBe(true)
    expect(fresh.activeProject.name).toBe('Inherit')

    // Re-reading the same session is not a new inheritance.
    const again = await executeCodeSettings(
      { action: 'get_chat_project', threadId: 'session_2' },
      stateManager
    )
    expect(again.inherited).toBe(false)
    expect(again.activeProject.name).toBe('Inherit')

    // Choosing "Sem Projeto" stops the inheritance for later sessions.
    await executeCodeSettings(
      { action: 'set_chat_project', threadId: 'session_2', projectId: 'home' },
      stateManager
    )
    const next = await executeCodeSettings(
      { action: 'get_chat_project', threadId: 'session_3' },
      stateManager
    )
    expect(next.inherited).toBe(false)
    expect(next.activeProject).toBeNull()
  })

  it('rejects set_chat_project for unknown projects', async () => {
    const res = await executeCodeSettings(
      { action: 'set_chat_project', threadId: 'session_unknown', projectId: 'p_missing' },
      stateManager
    )
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/não encontrado/i)
  })

  it('clears a dangling active project id and reports Home', async () => {
    const projectDir = path.join(root, 'dangling')
    fs.mkdirSync(projectDir, { recursive: true })
    await executeCodeSettings(
      { action: 'add_project', path: projectDir, name: 'Dangling', threadId: 'session_d' },
      stateManager
    )
    const internal = stateManager.getState()
    internal.activeProjects.session_d = 'p_removed'
    internal.lastChatProjectId = 'p_removed'

    const res = await executeCodeSettings(
      { action: 'get_chat_project', threadId: 'session_d' },
      stateManager
    )
    expect(res.ok).toBe(true)
    expect(res.activeProject).toBeNull()
    expect(res.inherited).toBe(false)

    const after = stateManager.getState()
    expect(after.activeProjects.session_d).toBeUndefined()
    expect(after.lastChatProjectId).toBeUndefined()
  })

  it('returns ok:false and rolls back when saving the chat selection fails', async () => {
    const state = createDefaultState()
    const dir = path.join(root, 'save-failure')
    fs.mkdirSync(dir, { recursive: true })
    state.projects = [
      {
        id: 'p1',
        name: 'P1',
        path: dir,
        addedBy: 'page',
        createdAt: new Date().toISOString()
      }
    ]
    state.lastChatProjectId = 'p1'
    const manager = managerFor(state, { failSave: true })

    const inherited = await executeCodeSettings(
      { action: 'get_chat_project', threadId: 'thread_inherit' },
      manager
    )
    expect(inherited.ok).toBe(false)
    expect(inherited.error).toContain('disk full')
    expect(state.activeProjects.thread_inherit).toBeUndefined()

    const set = await executeCodeSettings(
      { action: 'set_chat_project', threadId: 'thread_set', projectId: 'p1' },
      manager
    )
    expect(set.ok).toBe(false)
    expect(set.error).toContain('disk full')
    expect(state.activeProjects.thread_set).toBeUndefined()
    expect(state.lastChatProjectId).toBe('p1')
  })

  it('continues when attaching project instructions fails while switching projects', async () => {
    const state = createDefaultState()
    const dir = path.join(root, 'instr-fail')
    fs.mkdirSync(dir, { recursive: true })
    state.projects = [
      {
        id: 'p1',
        name: 'P1',
        path: dir,
        addedBy: 'page',
        createdAt: new Date().toISOString()
      }
    ]
    const logs: string[] = []
    const manager = managerFor(state)
    vi.spyOn(projectInstructions, 'attachProjectInstructions').mockRejectedValue(
      new Error('boom instructions')
    )

    const res = await executeCodeSettings(
      { action: 'set_chat_project', threadId: 'thread_i', projectId: 'p1' },
      manager,
      { toolName: 'code_settings', args: {}, threadId: 'thread_i', momai: { log: (m: string) => logs.push(m) } }
    )
    expect(res.ok).toBe(true)
    expect(res.activeProject.name).toBe('P1')
    expect(logs.some((line) => line.includes('boom instructions'))).toBe(true)
  })
})

describe('runtime payload normalization', () => {
  it('reads threadId, args and storage from string, object and nested payload shapes', async () => {
    const state = createDefaultState()
    state.projects = [
      {
        id: 'p1',
        name: 'RuntimeProject',
        path: os.tmpdir(),
        addedBy: 'page',
        createdAt: new Date().toISOString()
      }
    ]
    state.activeProjects = { ctx_thread: 'p1' }
    const bridge = {
      get: async () => state,
      set: async () => {}
    }

    const fromContext = await runtime.execute({
      toolName: 'code_projects',
      context: { threadId: 'ctx_thread' },
      momai: { storage: bridge }
    })
    expect(fromContext.ok).toBe(true)
    expect(JSON.parse(fromContext.instruction).activeProject).toBe('RuntimeProject')

    const fromNestedPayload = await runtime.execute({
      toolName: 'code_projects',
      payload: { threadId: 'ctx_thread' },
      context: { momai: { storage: bridge } }
    })
    expect(fromNestedPayload.ok).toBe(true)
    expect(JSON.parse(fromNestedPayload.instruction).activeProject).toBe('RuntimeProject')

    const fromStringCall = await runtime.execute('code_projects', {}, {
      threadId: 'ctx_thread',
      momai: { storage: bridge }
    })
    expect(fromStringCall.ok).toBe(true)
    expect(JSON.parse(fromStringCall.instruction).activeProject).toBe('RuntimeProject')

    const withPayloadArgs = await runtime.execute({
      toolName: 'code_project_use',
      payload: { args: { project: 'home' }, threadId: 'ctx_thread' },
      momai: { storage: bridge }
    })
    expect(withPayloadArgs.ok).toBe(true)
    expect(withPayloadArgs.instruction).toContain('Home')
  })

  it('returns a normalized error result for invalid payloads and unknown tools', async () => {
    const malformed = await runtime.execute(null)
    expect(malformed).toMatchObject({ ok: false })
    expect(malformed.error).toBeTruthy()

    const unknown = await runtime.execute('code_does_not_exist', {})
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toContain('Ferramenta desconhecida')
  })
})
