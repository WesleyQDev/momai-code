import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const { CodeStateManager, createDefaultState, MAX_PENDING_REQUESTS } = require('../core/storage.ts')
const {
  executeCodeProjectRequest,
  executeCodeProjectUse,
  executeCodeProjects,
  executeCodeChatContext
} = require('../tools/projects.ts')
const { validatePerimeter, normalizePath, resolveCanonicalPath } = require('../core/perimeter.ts')
const projectInstructions = require('../core/project-instructions.ts')

const threadContext = { toolName: 'code_project_request', args: {}, threadId: 'thread_req' }

function canonicalOf(target: string): string {
  return normalizePath(resolveCanonicalPath(target))
}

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

function projectRecord(id: string, name: string, projectPath: string) {
  return {
    id,
    name,
    path: projectPath,
    addedBy: 'page',
    createdAt: new Date().toISOString()
  }
}

describe('code_project_request', () => {
  let root: string
  let homeDir: string
  let outsideRoot: string
  let stateManager: any
  let originalHome: string | undefined
  let originalUserProfile: string | undefined

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'momai_req_'))
    homeDir = path.join(root, 'home')
    outsideRoot = path.join(root, 'outside')
    fs.mkdirSync(homeDir, { recursive: true })
    fs.mkdirSync(outsideRoot, { recursive: true })

    originalHome = process.env.HOME
    originalUserProfile = process.env.USERPROFILE
    process.env.HOME = homeDir
    process.env.USERPROFILE = homeDir

    stateManager = new CodeStateManager()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (originalUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = originalUserProfile
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {}
  })

  function makeDir(...segments: string[]): string {
    const dir = path.join(...segments)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  it('registers a Home subfolder directly, without the card', async () => {
    const target = makeDir(homeDir, 'cuninho')
    const res = await executeCodeProjectRequest({ path: target }, stateManager, threadContext)

    expect(res.ok).toBe(true)
    expect(res.structuredResponse).toBeUndefined()
    expect(res.instruction).toContain('adicionado')
    expect(res.instruction).toContain('code_project_use')

    const state = stateManager.getState()
    expect(state.projects).toHaveLength(1)
    expect(state.projects[0].path).toBe(canonicalOf(target))
  })

  it('allows a nested project inside an existing project', async () => {
    const parent = makeDir(homeDir, 'parent')
    const child = makeDir(parent, 'cuninho')

    const parentRes = await executeCodeProjectRequest({ path: parent }, stateManager, threadContext)
    expect(parentRes.ok).toBe(true)
    expect(parentRes.instruction).toContain('adicionado')

    const childRes = await executeCodeProjectRequest({ path: child }, stateManager, threadContext)
    expect(childRes.ok).toBe(true)
    expect(childRes.instruction).toContain('adicionado')

    const names = stateManager.getState().projects.map((p: any) => p.name)
    expect(names).toContain('parent')
    expect(names).toContain('cuninho')
  })

  it('explains when the path is the Home root itself', async () => {
    const res = await executeCodeProjectRequest(
      { path: os.homedir() },
      stateManager,
      threadContext
    )
    expect(res.ok).toBe(true)
    expect(res.instruction).toContain('Home')
    expect(stateManager.getState().projects).toHaveLength(0)
  })

  it('reports when the folder already is a project (canonical deduplication)', async () => {
    const target = makeDir(homeDir, 'cuninho')
    await executeCodeProjectRequest({ path: target, name: 'cuninho' }, stateManager, threadContext)
    const alias = `${homeDir}${path.sep}nested${path.sep}..${path.sep}cuninho`
    const again = await executeCodeProjectRequest({ path: alias }, stateManager, threadContext)
    expect(again.ok).toBe(true)
    expect(again.instruction).toContain('já é o projeto')
    expect(stateManager.getState().projects).toHaveLength(1)
  })

  it('a project in use scopes reads to it; home mode keeps the union', async () => {
    const target = makeDir(homeDir, 'cuninho')
    await executeCodeProjectRequest({ path: target }, stateManager, threadContext)
    const state = stateManager.getState()
    const project = state.projects[0]
    state.activeProjects['thread_scoped'] = project.id

    const outsideHomePath = path.join(os.homedir(), '__momai_scope_probe__', 'file.txt')
    const insideProjectPath = path.join(target, 'src', 'index.ts')

    // Inside the project: fine.
    expect(() => validatePerimeter(insideProjectPath, state, undefined, 'thread_scoped')).not.toThrow()

    // Inside Home but outside the project: denied while the project is active.
    expect(() => validatePerimeter(outsideHomePath, state, undefined, 'thread_scoped')).toThrow(
      /Acesso negado/
    )

    // Same path in Home mode: allowed again (union perimeter).
    expect(() => validatePerimeter(outsideHomePath, state)).not.toThrow()
  })

  it('creates a confirmation card for paths outside Home with canonical path fallback name', async () => {
    const target = makeDir(outsideRoot, 'outside-a')
    const res = await executeCodeProjectRequest(
      { path: target, name: '   ' },
      stateManager,
      threadContext
    )
    expect(res.ok).toBe(true)
    expect(res.structuredResponse).toBeTruthy()
    const payload = JSON.parse(res.instruction)
    expect(payload.status).toBe('PROJECT_REQUEST_CARD_RENDERED')
    expect(payload.name).toBe('outside-a')
    expect(payload.path).toBe(canonicalOf(target))
    expect(res.structuredResponse.items[0].description).toBe(canonicalOf(target))

    const state = stateManager.getState()
    expect(state.projects).toHaveLength(0)
    expect(state.pendingRequests).toHaveLength(1)
    expect(state.pendingRequests[0].name).toBe('outside-a')
    expect(state.pendingRequests[0].path).toBe(canonicalOf(target))
    expect(new Date(state.pendingRequests[0].expiresAt).getTime()).toBeGreaterThan(Date.now())
  })

  it('deduplicates pending requests by canonical path', async () => {
    const target = makeDir(outsideRoot, 'dedup')
    const first = await executeCodeProjectRequest({ path: target, name: 'First' }, stateManager, threadContext)
    const second = await executeCodeProjectRequest(
      { path: `${outsideRoot}${path.sep}alias${path.sep}..${path.sep}dedup`, name: 'Second' },
      stateManager,
      threadContext
    )
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(JSON.parse(first.instruction).requestId).toBe(JSON.parse(second.instruction).requestId)
    expect(JSON.parse(second.instruction).name).toBe('First')
    expect(stateManager.getState().pendingRequests).toHaveLength(1)
  })

  it('caps pending requests and rejects reserved or oversized names', async () => {
    const reservedTarget = makeDir(outsideRoot, 'reserved')
    const reserved = await executeCodeProjectRequest(
      { path: reservedTarget, name: 'home' },
      stateManager,
      threadContext
    )
    expect(reserved.ok).toBe(false)
    expect(reserved.error).toMatch(/reservado/i)

    const longName = await executeCodeProjectRequest(
      { path: reservedTarget, name: 'x'.repeat(121) },
      stateManager,
      threadContext
    )
    expect(longName.ok).toBe(false)
    expect(stateManager.getState().pendingRequests).toHaveLength(0)

    const reservedDir = makeDir(outsideRoot, 'home')
    const fallback = await executeCodeProjectRequest({ path: reservedDir }, stateManager, threadContext)
    expect(fallback.ok).toBe(true)
    expect(JSON.parse(fallback.instruction).name).toBe('Novo Projeto')
    const firstId = JSON.parse(fallback.instruction).requestId

    const capState = createDefaultState()
    capState.pendingRequests = [
      {
        id: firstId,
        name: 'Novo Projeto',
        path: canonicalOf(reservedDir),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60000).toISOString()
      }
    ]
    const capManager = managerFor(capState)
    for (let index = 1; index < MAX_PENDING_REQUESTS; index++) {
      const dir = makeDir(outsideRoot, `cap-${index}`)
      const res = await executeCodeProjectRequest({ path: dir }, capManager, threadContext)
      expect(res.ok).toBe(true)
    }
    expect(capState.pendingRequests).toHaveLength(MAX_PENDING_REQUESTS)
    const overflowDir = makeDir(outsideRoot, 'cap-overflow')
    const overflow = await executeCodeProjectRequest({ path: overflowDir }, capManager, threadContext)
    expect(overflow.ok).toBe(false)
    expect(overflow.error).toMatch(/Limite/)
    expect(capState.pendingRequests).toHaveLength(MAX_PENDING_REQUESTS)
  })

  it('reports save failures and rolls back registration state', async () => {
    const state = createDefaultState()
    const target = makeDir(homeDir, 'save-fails')
    const failing = managerFor(state, { failSave: true })
    const direct = await executeCodeProjectRequest({ path: target }, failing, threadContext)
    expect(direct.ok).toBe(false)
    expect(direct.error).toContain('disk full')
    expect(state.projects).toHaveLength(0)

    const outside = makeDir(outsideRoot, 'save-fails-outside')
    const pending = await executeCodeProjectRequest({ path: outside }, failing, threadContext)
    expect(pending.ok).toBe(false)
    expect(state.pendingRequests).toHaveLength(0)
  })

  it('code_project_use home and project switches keep the chat selector selection', async () => {
    const state = createDefaultState()
    const dir = makeDir(outsideRoot, 'use-project')
    state.projects = [projectRecord('p1', 'P1', canonicalOf(dir))]
    state.activeProjects = { t1: 'p1' }
    state.lastChatProjectId = 'p1'
    const manager = managerFor(state)
    const context = { toolName: 'code_project_use', args: {}, threadId: 't1' }

    const home = await executeCodeProjectUse({ project: 'home' }, manager, context)
    expect(home.ok).toBe(true)
    expect(state.activeProjects.t1).toBeUndefined()
    expect(state.lastChatProjectId).toBe('p1')

    const useAgain = await executeCodeProjectUse(
      { project: 'P1' },
      manager,
      { ...context, threadId: 't2' }
    )
    expect(useAgain.ok).toBe(true)
    expect(state.activeProjects.t2).toBe('p1')
    expect(state.lastChatProjectId).toBe('p1')

    const missing = await executeCodeProjectUse({ project: 'Nope' }, manager, context)
    expect(missing.ok).toBe(false)
  })

  it('code_project_use rolls back active project when save fails', async () => {
    const state = createDefaultState()
    const dir = makeDir(outsideRoot, 'use-fail')
    state.projects = [projectRecord('p1', 'P1', canonicalOf(dir))]
    state.activeProjects = { t1: 'p1' }
    const manager = managerFor(state, { failSave: true })
    const context = { toolName: 'code_project_use', args: {}, threadId: 't1' }

    const res = await executeCodeProjectUse({ project: 'home' }, manager, context)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('disk full')
    expect(state.activeProjects.t1).toBe('p1')
  })

  it('code_projects treats a dangling active project id as Home', async () => {
    const state = createDefaultState()
    const dir = makeDir(outsideRoot, 'dangling')
    state.projects = [projectRecord('p1', 'P1', canonicalOf(dir))]
    state.activeProjects = { t1: 'p_missing' }
    const manager = managerFor(state)
    const context = { toolName: 'code_projects', args: {}, threadId: 't1' }

    const res = await executeCodeProjects({}, manager, context)
    expect(res.ok).toBe(true)
    const payload = JSON.parse(res.instruction)
    expect(payload.activeProject).toBe('Sem projeto (Home)')
    expect(payload.projects[0]).toMatchObject({ id: 'home', isActive: true })
    expect(payload.projects[1]).toMatchObject({ id: 'p1', isActive: false })

    state.activeProjects.t1 = 'p1'
    const active = JSON.parse((await executeCodeProjects({}, manager, context)).instruction)
    expect(active.activeProject).toBe('P1')
    expect(active.projects[0].isActive).toBe(false)
    expect(active.projects[1].isActive).toBe(true)
  })

  it('code_chat_context uses the runtime context threadId only', async () => {
    const state = createDefaultState()
    const dir = makeDir(outsideRoot, 'ctx-project')
    state.projects = [projectRecord('p1', 'P1', canonicalOf(dir))]
    state.activeProjects = { t_ctx: 'p1' }
    const manager = managerFor(state)

    const fromContext = await executeCodeChatContext({}, manager, {
      toolName: 'code_chat_context',
      args: {},
      threadId: 't_ctx'
    })
    expect(fromContext.ok).toBe(true)
    expect(fromContext.instruction).toContain('P1')

    // threadId is not a declared tool argument: it must not override context.
    const fromArgs = await executeCodeChatContext({ threadId: 't_ctx' }, manager, {
      toolName: 'code_chat_context',
      args: {},
      threadId: 'other'
    })
    expect(fromArgs.ok).toBe(true)
    expect(fromArgs.instruction).toBe('')
  })

  it('continues when instruction attachment throws', async () => {
    const state = createDefaultState()
    const dir = makeDir(outsideRoot, 'instr-project')
    state.projects = [projectRecord('p1', 'P1', canonicalOf(dir))]
    state.activeProjects = { t_ctx: 'p1' }
    const logs: string[] = []
    const manager = managerFor(state)
    const context = {
      toolName: 'code_project_use',
      args: {},
      threadId: 't_ctx',
      momai: { log: (message: string) => logs.push(message) }
    }

    const spy = vi
      .spyOn(projectInstructions, 'attachProjectInstructions')
      .mockRejectedValue(new Error('instructions exploded'))

    const used = await executeCodeProjectUse({ project: 'P1' }, manager, context)
    expect(used.ok).toBe(true)
    expect(used.instruction).toContain('P1')
    expect(logs.some((line) => line.includes('instructions exploded'))).toBe(true)
    expect(spy).toHaveBeenCalled()

    const hook = await executeCodeChatContext({}, manager, context)
    expect(hook.ok).toBe(true)
    expect(hook.instruction).toContain('P1')
    expect(spy.mock.calls.length).toBeGreaterThan(1)
  })

  it('refuses system directories and filesystem roots on every OS', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const blocked =
      process.platform === 'win32'
        ? ['C:\\Windows', 'C:\\']
        : process.platform === 'darwin'
          ? ['/System', '/etc', '/']
          : ['/etc', '/usr', '/']
    for (const candidate of blocked) {
      const res = await executeCodeProjectRequest({ path: candidate }, manager, threadContext)
      expect(res.ok, candidate).toBe(false)
      expect(res.error, candidate).toMatch(/segurança|sistema|raiz/i)
    }
    expect(state.projects).toHaveLength(0)
    expect(state.pendingRequests).toHaveLength(0)
  })
})
