import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const cp = require('node:child_process')
const { executeCodeSettings } = require('../routes/settings.ts')
const { createDefaultState } = require('../core/storage.ts')
const { normalizePath, resolveCanonicalPath } = require('../core/perimeter.ts')

function managerFor(state: any, options: { failSave?: boolean } = {}) {
  let saveCalls = 0
  let failSave = options.failSave === true
  return {
    load: async () => state,
    save: async () => {
      saveCalls++
      if (failSave) throw new Error('disk full')
    },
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

describe('settings route actions', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-settings-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {}
  })

  function makeDir(name: string): string {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  function canonicalOf(target: string): string {
    return normalizePath(resolveCanonicalPath(target))
  }

  it('returns state through get and rejects unknown actions', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const get = await executeCodeSettings({ action: 'get' }, manager)
    expect(get.ok).toBe(true)
    expect(get.projects).toEqual(state.projects)
    expect(get.terminalRules).toEqual(state.terminalRules)
    expect(get.settings).toEqual(state.settings)
    expect(get.home.path).toBeTruthy()

    const unknown = await executeCodeSettings({ action: 'nope' }, manager)
    expect(unknown.ok).toBe(false)
  })

  it('adds projects using the canonical path and deduplicates by it', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const dir = makeDir('project-a')

    const added = await executeCodeSettings(
      { action: 'add_project', path: dir, name: 'Project A' },
      manager
    )
    expect(added.ok).toBe(true)
    expect(added.project.path).toBe(canonicalOf(dir))
    expect(added.project.addedBy).toBe('page')
    expect(state.projects).toHaveLength(1)

    // Same folder with a `..` segment and another case must not duplicate it.
    const alias = path.join(dir, '..', 'project-a')
    const again = await executeCodeSettings({ action: 'add_project', path: alias }, manager)
    expect(again.ok).toBe(true)
    expect(again.project.id).toBe(added.project.id)
    expect(again.message).toContain('selecionado')
    expect(state.projects).toHaveLength(1)
  })

  it('generates consistent suffixes starting at (2) for automatic names', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const first = makeDir(path.join('one', 'work'))
    const second = makeDir(path.join('two', 'work'))

    const res1 = await executeCodeSettings({ action: 'add_project', path: first }, manager)
    const res2 = await executeCodeSettings({ action: 'add_project', path: second }, manager)
    expect(res1.project.name).toBe('work')
    expect(res2.project.name).toBe('work (2)')
  })

  it('rejects duplicate explicit names, reserved names and invalid paths', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const dirA = makeDir('name-a')
    const dirB = makeDir('name-b')

    const first = await executeCodeSettings(
      { action: 'add_project', path: dirA, name: 'Shared' },
      manager
    )
    expect(first.ok).toBe(true)

    const duplicate = await executeCodeSettings(
      { action: 'add_project', path: dirB, name: 'shared' },
      manager
    )
    expect(duplicate.ok).toBe(false)
    expect(state.projects).toHaveLength(1)

    for (const reserved of ['home', 'Sem Projeto', 'sem projeto (home)']) {
      const res = await executeCodeSettings(
        { action: 'add_project', path: dirB, name: reserved },
        manager
      )
      expect(res.ok).toBe(false)
    }
    expect(state.projects).toHaveLength(1)

    const file = path.join(root, 'file.txt')
    fs.writeFileSync(file, 'x')
    expect((await executeCodeSettings({ action: 'add_project', path: '' }, manager)).ok).toBe(false)
    expect((await executeCodeSettings({ action: 'add_project', path: 'relative/path' }, manager)).ok).toBe(false)
    expect((await executeCodeSettings({ action: 'add_project', path: path.join(root, 'missing') }, manager)).ok).toBe(false)
    expect((await executeCodeSettings({ action: 'add_project', path: file }, manager)).ok).toBe(false)
    expect((await executeCodeSettings({ action: 'add_project', path: os.homedir() }, manager)).ok).toBe(false)
  })

  it('caps projects and activates the new project for the thread when requested', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const dir = makeDir('thread-project')

    const res = await executeCodeSettings(
      { action: 'add_project', path: dir, name: 'Threaded', threadId: 'thread_1' },
      manager
    )
    expect(res.ok).toBe(true)
    expect(res.activeProject.id).toBe(res.project.id)
    expect(res.gitBranch).toBeNull()
    expect(state.activeProjects.thread_1).toBe(res.project.id)
    expect(state.lastChatProjectId).toBe(res.project.id)

    const fullState = createDefaultState()
    fullState.projects = Array.from({ length: 200 }, (_, index) =>
      projectRecord(`p_${index}`, `P${index}`, path.join(root, `p_${index}`))
    )
    const capped = await executeCodeSettings(
      { action: 'add_project', path: dir },
      managerFor(fullState)
    )
    expect(capped.ok).toBe(false)
    expect(fullState.projects).toHaveLength(200)
  })

  it('removes a project and cleans active references', async () => {
    const state = createDefaultState()
    state.projects = [
      projectRecord('p1', 'One', makeDir('one')),
      projectRecord('p2', 'Two', makeDir('two'))
    ]
    state.activeProjects = { t1: 'p1', t2: 'p2' }
    state.lastChatProjectId = 'p1'
    const manager = managerFor(state)

    const res = await executeCodeSettings({ action: 'remove_project', id: 'p1' }, manager)
    expect(res.ok).toBe(true)
    expect(res.message).toContain('One')
    expect(state.projects.map((p: any) => p.id)).toEqual(['p2'])
    expect(state.activeProjects).toEqual({ t2: 'p2' })
    expect(state.lastChatProjectId).toBeUndefined()

    const missing = await executeCodeSettings({ action: 'remove_project', id: 'p1' }, manager)
    expect(missing.ok).toBe(false)
  })

  it('renames a project with validation', async () => {
    const state = createDefaultState()
    state.projects = [
      projectRecord('p1', 'Alpha', makeDir('alpha')),
      projectRecord('p2', 'Beta', makeDir('beta'))
    ]
    const manager = managerFor(state)

    const ok = await executeCodeSettings({ action: 'rename_project', id: 'p1', name: 'Gamma' }, manager)
    expect(ok.ok).toBe(true)
    expect(state.projects.find((p: any) => p.id === 'p1').name).toBe('Gamma')

    expect((await executeCodeSettings({ action: 'rename_project', id: 'p1', name: '   ' }, manager)).ok).toBe(false)
    expect((await executeCodeSettings({ action: 'rename_project', id: 'p1', name: 'home' }, manager)).ok).toBe(false)
    expect((await executeCodeSettings({ action: 'rename_project', id: 'p1', name: 'beta' }, manager)).ok).toBe(false)
    expect((await executeCodeSettings({ action: 'rename_project', id: 'p_missing', name: 'X' }, manager)).ok).toBe(false)
    expect(state.projects.find((p: any) => p.id === 'p1').name).toBe('Gamma')
  })

  it('toggles rules and restores presets while keeping custom rules', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const rule = state.terminalRules[0]
    const initialEnabled = rule.enabled

    const toggled = await executeCodeSettings({ action: 'toggle_rule', id: rule.id }, manager)
    expect(toggled.ok).toBe(true)
    expect(toggled.enabled).toBe(!initialEnabled)
    expect(state.terminalRules[0].enabled).toBe(!initialEnabled)

    expect((await executeCodeSettings({ action: 'toggle_rule', id: 'rule_missing' }, manager)).ok).toBe(false)

    const added = await executeCodeSettings({ action: 'add_rule', pattern: 'mine *' }, manager)
    expect(added.ok).toBe(true)
    state.terminalRules = state.terminalRules.filter(
      (candidate: any) => candidate.source === 'user'
    )
    const restored = await executeCodeSettings({ action: 'restore_presets' }, manager)
    expect(restored.ok).toBe(true)
    expect(state.terminalRules.some((candidate: any) => candidate.id === added.rule.id)).toBe(true)
    expect(state.terminalRules.length).toBeGreaterThan(1)
  })

  it('reorders rules through the route', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const rules = state.terminalRules.slice(0, 3).reverse()
    const res = await executeCodeSettings({ action: 'reorder_rules', rules }, manager)
    expect(res.ok).toBe(true)
    expect(state.terminalRules.map((r: any) => r.id)).toEqual(rules.map((r: any) => r.id))
  })

  it('updates settings with clamped timeouts and ignores strictMode', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const initialStrict = (state.settings as any).strictMode

    const ok = await executeCodeSettings(
      { action: 'update_settings', shell: 'auto', defaultTimeoutMs: 120000 },
      manager
    )
    expect(ok.ok).toBe(true)
    expect(state.settings.shell).toBe('auto')
    expect(state.settings.defaultTimeoutMs).toBe(120000)

    const clampedHigh = await executeCodeSettings(
      { action: 'update_settings', defaultTimeoutMs: 9999999 },
      manager
    )
    expect(clampedHigh.ok).toBe(true)
    expect(state.settings.defaultTimeoutMs).toBe(300000)

    const clampedLow = await executeCodeSettings(
      { action: 'update_settings', defaultTimeoutMs: 10 },
      manager
    )
    expect(clampedLow.ok).toBe(true)
    expect(state.settings.defaultTimeoutMs).toBe(1000)

    const bashShell = await executeCodeSettings(
      { action: 'update_settings', shell: 'bash' },
      manager
    )
    expect(bashShell.ok).toBe(true)
    expect(state.settings.shell).toBe('bash')

    const shShell = await executeCodeSettings(
      { action: 'update_settings', shell: 'sh' },
      manager
    )
    expect(shShell.ok).toBe(true)
    expect(state.settings.shell).toBe('sh')

    const invalidShell = await executeCodeSettings(
      { action: 'update_settings', shell: 'invalid-shell' },
      manager
    )
    expect(invalidShell.ok).toBe(false)
    expect(state.settings.shell).toBe('sh')

    await executeCodeSettings({ action: 'update_settings', shell: 'auto' }, manager)

    const invalidTimeout = await executeCodeSettings(
      { action: 'update_settings', defaultTimeoutMs: 'soon' },
      manager
    )
    expect(invalidTimeout.ok).toBe(false)
    expect(state.settings.defaultTimeoutMs).toBe(1000)

    const withStrict = await executeCodeSettings(
      { action: 'update_settings', strictMode: true },
      manager
    )
    expect(withStrict.ok).toBe(true)
    expect((state.settings as any).strictMode).toBe(initialStrict)
  })

  it('rejects system directories and filesystem roots in add_project', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const blockedPaths =
      process.platform === 'win32'
        ? ['C:\\Windows', 'C:\\']
        : process.platform === 'darwin'
          ? ['/System', '/etc', '/']
          : ['/etc', '/usr', '/']
    for (const blocked of blockedPaths) {
      const res = await executeCodeSettings({ action: 'add_project', path: blocked }, manager)
      expect(res.ok, blocked).toBe(false)
      expect(res.error, blocked).toMatch(/segurança|sistema|raiz/i)
    }
    expect(state.projects).toHaveLength(0)
  })

  it('rolls back state and answers ok:false when save throws', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const dir = makeDir('unstable')
    state.projects = [projectRecord('p1', 'Keep', dir)]
    state.activeProjects = { t1: 'p1' }
    state.lastChatProjectId = 'p1'
    const ruleSnapshot = state.terminalRules.map((r: any) => ({ ...r }))
    const settingsSnapshot = { ...state.settings }

    manager.setFailSave(true)

    const add = await executeCodeSettings({ action: 'add_project', path: dir, name: 'Other' }, manager)
    expect(add.ok).toBe(false)
    expect(add.error).toContain('disk full')
    expect(state.projects).toHaveLength(1)

    const dir2 = makeDir('unstable-2')
    const add2 = await executeCodeSettings({ action: 'add_project', path: dir2, name: 'New' }, manager)
    expect(add2.ok).toBe(false)
    expect(state.projects).toHaveLength(1)

    const removed = await executeCodeSettings({ action: 'remove_project', id: 'p1' }, manager)
    expect(removed.ok).toBe(false)
    expect(state.projects.map((p: any) => p.id)).toEqual(['p1'])
    expect(state.activeProjects).toEqual({ t1: 'p1' })
    expect(state.lastChatProjectId).toBe('p1')

    const renamed = await executeCodeSettings({ action: 'rename_project', id: 'p1', name: 'Broken' }, manager)
    expect(renamed.ok).toBe(false)
    expect(state.projects.find((p: any) => p.id === 'p1').name).toBe('Keep')

    const toggled = await executeCodeSettings({ action: 'toggle_rule', id: ruleSnapshot[0].id }, manager)
    expect(toggled.ok).toBe(false)
    expect(state.terminalRules.map((r: any) => r.enabled)).toEqual(
      ruleSnapshot.map((r: any) => r.enabled)
    )

    const addedRule = await executeCodeSettings({ action: 'add_rule', pattern: 'fail *' }, manager)
    expect(addedRule.ok).toBe(false)
    expect(state.terminalRules).toHaveLength(ruleSnapshot.length)

    const updatedSettings = await executeCodeSettings(
      { action: 'update_settings', shell: 'cmd', defaultTimeoutMs: 45000 },
      manager
    )
    expect(updatedSettings.ok).toBe(false)
    expect(state.settings).toEqual(settingsSnapshot)

    const reordered = await executeCodeSettings(
      { action: 'reorder_rules', rules: state.terminalRules.slice(0, 2).reverse() },
      manager
    )
    expect(reordered.ok).toBe(false)
    expect(state.terminalRules.map((r: any) => r.id)).toEqual(ruleSnapshot.map((r: any) => r.id))
  })

  function mockExecFile(behavior: (file: string, args: string[], cb: (error: any, stdout: string) => void) => void) {
    return vi.spyOn(cp, 'execFile').mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
      behavior(file, args, cb)
      return undefined as any
    }) as any)
  }

  it('uses the packaged core pick-folder script with a parameterized title', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)
    const dir = makeDir('picked')
    let seenFile = ''
    let seenArgs: string[] = []

    mockExecFile((file, args, cb) => {
      seenFile = file
      seenArgs = args
      cb(null, `${dir}\n`)
    })

    const res = await executeCodeSettings(
      { action: 'pick_project', title: 'Escolher Pasta', threadId: 't_pick' },
      manager
    )

    expect(res.ok).toBe(true)
    expect(res.activeProject.path).toBe(canonicalOf(dir))
    expect(state.activeProjects.t_pick).toBe(res.project.id)
    expect(state.lastChatProjectId).toBe(res.project.id)

    const scriptIndex = seenArgs.indexOf('-File')
    expect(scriptIndex).toBeGreaterThanOrEqual(0)
    const scriptPath = seenArgs[scriptIndex + 1]
    expect(scriptPath.endsWith(path.join('core', 'pick-folder.ps1'))).toBe(true)
    expect(fs.existsSync(scriptPath)).toBe(true)
    expect(seenFile.toLowerCase()).toContain('powershell')
    expect(seenArgs).toContain('-Title')
    expect(seenArgs[seenArgs.indexOf('-Title') + 1]).toBe('Escolher Pasta')
  })

  it('handles pick_project cancel and errors without touching state', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)

    mockExecFile((_file, _args, cb) => cb(null, ''))
    const canceled = await executeCodeSettings({ action: 'pick_project' }, manager)
    expect(canceled).toEqual({ ok: true, canceled: true })
    expect(state.projects).toHaveLength(0)

    vi.restoreAllMocks()
    mockExecFile((_file, _args, cb) => cb(new Error('spawn failed'), ''))
    const failed = await executeCodeSettings({ action: 'pick_project' }, manager)
    expect(failed.ok).toBe(false)
    expect(state.projects).toHaveLength(0)

    vi.restoreAllMocks()
    mockExecFile((_file, _args, cb) => cb(null, path.join(root, 'does-not-exist')))
    const invalid = await executeCodeSettings({ action: 'pick_project' }, manager)
    expect(invalid.ok).toBe(false)
    expect(state.projects).toHaveLength(0)
  })

  it('rolls back pick_project when save fails', async () => {
    const state = createDefaultState()
    const manager = managerFor(state, { failSave: true })
    const dir = makeDir('picked-fail')
    mockExecFile((_file, _args, cb) => cb(null, `${dir}\n`))

    const res = await executeCodeSettings(
      { action: 'pick_project', threadId: 't_fail' },
      manager
    )
    expect(res.ok).toBe(false)
    expect(res.error).toContain('disk full')
    expect(state.projects).toHaveLength(0)
    expect(state.activeProjects).toEqual({})
    expect(state.lastChatProjectId).toBeUndefined()
  })
})
