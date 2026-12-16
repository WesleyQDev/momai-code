import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  createDefaultState,
  migrateStoredState,
  cleanupExpiredState,
  DEFAULT_PRESET_RULES,
  DEFAULT_SETTINGS,
  MAX_TIMEOUT_MS,
  CodeStateManager
} = require('../core/storage.ts')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function createFakeBridge(options: {
  get?: (key: string) => Promise<unknown>
  set?: (key: string, value: unknown) => Promise<void>
} = {}) {
  const calls = { gets: 0, sets: [] as unknown[] }
  return {
    calls,
    bridge: {
      get: async (key: string) => {
        calls.gets++
        return options.get ? options.get(key) : null
      },
      set: async (key: string, value: unknown) => {
        calls.sets.push(value)
        if (options.set) await options.set(key, value)
      }
    }
  }
}

describe('stored state migration', () => {
  it('ships no delete presets (the engine baseline asks for any delete form)', () => {
    expect(DEFAULT_PRESET_RULES.some((rule: any) => String(rule.id).startsWith('rule_del_'))).toBe(false)
  })

  it('ships the disk presets as hard blocks and the rest as ask', () => {
    for (const rule of DEFAULT_PRESET_RULES as any[]) {
      if (rule.group === 'disk') expect(rule.action).toBe('block')
      else expect(rule.action).toBe('ask')
    }
  })

  it('turns legacy v1 `block` rules into `ask` for user rules', () => {
    const migrated = migrateStoredState({
      version: 1,
      terminalRules: [
        { id: 'rule_usr_1', pattern: 'git push*', action: 'block', enabled: true, group: 'custom', source: 'user' }
      ]
    })
    expect(migrated.version).toBe(4)
    const userRule = migrated.terminalRules.find((rule: any) => rule.id === 'rule_usr_1')
    expect(userRule).toMatchObject({ id: 'rule_usr_1', action: 'ask' })
  })

  it('drops legacy delete presets and syncs the curated set', () => {
    const migrated = migrateStoredState({
      version: 2,
      terminalRules: [
        { id: 'rule_del_1', pattern: 'rm -rf*', action: 'ask', enabled: true, group: 'delete', source: 'preset' },
        { id: 'rule_disk_1', pattern: 'format ?:*', action: 'ask', enabled: false, group: 'disk', source: 'preset' },
        { id: 'rule_git_1', pattern: 'git reset --hard*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
        { id: 'rule_usr_hard', pattern: 'format *', action: 'block', enabled: true, group: 'custom', source: 'user' }
      ]
    })

    const byId = new Map(migrated.terminalRules.map((rule: any) => [rule.id, rule]))
    // Legacy delete presets are gone (the engine baseline covers them).
    expect(byId.has('rule_del_1')).toBe(false)
    // Presets follow the table: patterns and actions update...
    expect(byId.get('rule_git_1')).toMatchObject({ pattern: 'git reset*', action: 'ask' })
    // ...keeping the user's enable/disable toggles.
    expect(byId.get('rule_disk_1')).toMatchObject({ action: 'block', enabled: false })
    // New protections arrive.
    expect(byId.get('rule_git_11')).toMatchObject({ pattern: 'git push*', action: 'ask' })
    expect(byId.get('rule_disk_5')).toMatchObject({ action: 'block' })
    // Custom rules keep their explicit action.
    expect(byId.get('rule_usr_hard')).toMatchObject({ action: 'block' })
  })

  it('keeps a deliberately cleared preset list cleared', () => {
    const migrated = migrateStoredState({
      version: 3,
      terminalRules: [
        { id: 'rule_usr_only', pattern: 'x*', action: 'allow', enabled: true, group: 'custom', source: 'user' }
      ]
    })
    expect(migrated.terminalRules.map((rule: any) => rule.id)).toEqual(['rule_usr_only'])
  })

  it('keeps a v4 state untouched', () => {
    const current = {
      ...createDefaultState(),
      terminalRules: [
        { id: 'rule_usr_hard', pattern: 'format *', action: 'block', enabled: true, group: 'custom', source: 'user' }
      ]
    }
    const migrated = migrateStoredState(current)
    expect(migrated.terminalRules).toEqual(current.terminalRules)
  })

  it('fills missing fields from the defaults', () => {
    const migrated = migrateStoredState({ version: 1, terminalRules: [] })
    expect(migrated.terminalRules).toEqual([])
    expect(migrated.projects).toEqual([])
    expect(migrated.settings.shell).toBe('powershell')
  })

  it('drops malformed rules instead of poisoning rule evaluation', () => {
    const migrated = migrateStoredState({
      version: 4,
      terminalRules: [
        null,
        'not-a-rule',
        { id: 'r_num', pattern: 123, action: 'ask', enabled: true, source: 'user' },
        { id: 'r_bad_action', pattern: 'x*', action: 'maybe', enabled: true, source: 'user' },
        { id: 'r_bad_enabled', pattern: 'x*', action: 'ask', enabled: 'yes', source: 'user' },
        { id: '', pattern: 'x*', action: 'ask', enabled: true, source: 'user' },
        { id: 'r_long', pattern: 'x'.repeat(1000), action: 'ask', enabled: true, source: 'user' },
        { id: 'r_ok', pattern: '  ok*  ', action: 'ask', enabled: true, group: 'custom', source: 'user' },
        { id: 'r_ok', pattern: 'dup*', action: 'block', enabled: true, group: 'custom', source: 'user' }
      ]
    })
    expect(migrated.terminalRules).toHaveLength(1)
    expect(migrated.terminalRules[0]).toMatchObject({
      id: 'r_ok',
      pattern: 'ok*',
      action: 'ask',
      enabled: true
    })
  })

  it('sanitizes projects, pending requests, attachments, grants and settings', () => {
    const now = Date.now()
    const future = new Date(now + 60_000).toISOString()
    const past = new Date(now - 60_000).toISOString()
    const migrated = migrateStoredState({
      version: 4,
      projects: [
        null,
        { id: '', name: 'x', path: '/x' },
        {
          id: 'p1',
          name: 'P1',
          path: '/tmp/p1',
          addedBy: 'weird',
          createdAt: 'not-a-date'
        },
        { id: 'p1', name: 'Dup', path: '/tmp/dup', addedBy: 'chat', createdAt: future }
      ],
      pendingRequests: [
        null,
        { id: 'r1', name: 'R1', path: '/tmp/a', createdAt: past, expiresAt: new Date(now + 30_000).toISOString() },
        { id: 'r2', name: 'R2', path: '/tmp/a', createdAt: past, expiresAt: new Date(now + 60_000).toISOString() },
        { id: 'r3', name: 'R3', path: '/tmp/b', createdAt: past, expiresAt: 'bad-date' }
      ],
      activeProjects: { t1: 'p1', t2: 123, '': 'p1' },
      instructionAttachments: {
        bad: 'nope',
        future: now + 60_000,
        recent: now - 1000,
        negative: -5
      },
      terminalRules: 'not-an-array',
      singleUseGrants: [
        null,
        { id: 'g1', exactCommand: 'echo x', expiresAt: future },
        { id: 'g2', exactCommand: 'echo y', expiresAt: 'bad' }
      ],
      settings: { shell: 'invalid-shell', defaultTimeoutMs: MAX_TIMEOUT_MS + 999999, strictMode: true }
    })
    const cleaned = cleanupExpiredState(migrated)

    expect(cleaned.projects).toHaveLength(1)
    expect(cleaned.projects[0]).toMatchObject({ id: 'p1', addedBy: 'page' })
    expect(Number.isNaN(Date.parse(cleaned.projects[0].createdAt))).toBe(false)

    // Same path deduplicated, keeping the request that expires later.
    expect(cleaned.pendingRequests.map((r: any) => r.id)).toEqual(['r2'])
    expect(cleaned.activeProjects).toEqual({ t1: 'p1' })
    expect(cleaned.instructionAttachments).toEqual({ recent: now - 1000 })
    expect(cleaned.terminalRules.length).toBe(DEFAULT_PRESET_RULES.length)
    expect(cleaned.singleUseGrants.map((g: any) => g.id)).toEqual(['g1'])
    expect(cleaned.settings).toEqual({ shell: 'powershell', defaultTimeoutMs: MAX_TIMEOUT_MS })
    expect('strictMode' in cleaned.settings).toBe(false)
  })

  it('removes the dead strictMode field from defaults and migrated settings', () => {
    expect('strictMode' in DEFAULT_SETTINGS).toBe(false)
    expect('strictMode' in createDefaultState().settings).toBe(false)
    const migrated = migrateStoredState({
      version: 4,
      settings: { shell: 'cmd', defaultTimeoutMs: 5000, strictMode: true }
    })
    expect(migrated.settings).toEqual({ shell: 'cmd', defaultTimeoutMs: 5000 })
  })

  it('freezes preset constants and clones them per state', () => {
    expect(Object.isFrozen(DEFAULT_PRESET_RULES)).toBe(true)
    expect(Object.isFrozen(DEFAULT_PRESET_RULES[0])).toBe(true)
    const first = createDefaultState()
    const second = createDefaultState()
    expect(first.terminalRules[0]).not.toBe(DEFAULT_PRESET_RULES[0])
    expect(first.terminalRules[0]).not.toBe(second.terminalRules[0])
    first.terminalRules[0].enabled = false
    expect(DEFAULT_PRESET_RULES[0].enabled).toBe(true)
    expect(second.terminalRules[0].enabled).toBe(true)
  })
})

describe('CodeStateManager durability and serialization', () => {
  it('rejects a future state version and blocks overwriting it', async () => {
    const fake = createFakeBridge({
      get: async () => ({ version: 99, projects: [], settings: { shell: 'powershell' } })
    })
    const manager = new CodeStateManager(fake.bridge)
    await expect(manager.load()).rejects.toMatchObject({ code: 'storage_future_version' })
    await expect(manager.save(createDefaultState())).rejects.toMatchObject({
      code: 'storage_future_version'
    })
    expect(fake.calls.sets).toHaveLength(0)
  })

  it('propagates read failures, blocks saves and recovers on a later successful read', async () => {
    let failGet = true
    const fake = createFakeBridge({
      get: async () => {
        if (failGet) throw new Error('disk offline')
        return { version: 4, projects: [] }
      }
    })
    const manager = new CodeStateManager(fake.bridge)
    await expect(manager.load()).rejects.toMatchObject({ code: 'storage_read_failed' })
    await expect(manager.save(createDefaultState())).rejects.toMatchObject({
      code: 'storage_write_blocked'
    })
    expect(fake.calls.sets).toHaveLength(0)

    failGet = false
    const loaded = await manager.load()
    expect(loaded.version).toBe(4)
    await manager.save(loaded)
    expect(fake.calls.sets).toHaveLength(1)
  })

  it('rejects corrupt stored states as typed errors and blocks destructive saves', async () => {
    const fake = createFakeBridge({ get: async () => 'garbage' })
    const manager = new CodeStateManager(fake.bridge)
    await expect(manager.load()).rejects.toMatchObject({ code: 'storage_corrupt' })
    await expect(manager.save(createDefaultState())).rejects.toMatchObject({
      code: 'storage_write_blocked'
    })
    expect(fake.calls.sets).toHaveLength(0)

    const badVersion = createFakeBridge({ get: async () => ({ version: 'x', projects: [] }) })
    const second = new CodeStateManager(badVersion.bridge)
    await expect(second.load()).rejects.toMatchObject({ code: 'storage_corrupt' })
  })

  it('propagates write failures without committing in-memory and allows retry', async () => {
    let failSet = true
    const fake = createFakeBridge({
      set: async () => {
        if (failSet) throw new Error('quota full')
      }
    })
    const manager = new CodeStateManager(fake.bridge)
    const state = await manager.load()
    state.projects.push({
      id: 'p_retry',
      name: 'Retry',
      path: '/tmp/retry',
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })

    await expect(manager.save(state)).rejects.toMatchObject({ code: 'storage_write_failed' })
    expect(manager.getState().projects).toHaveLength(0)

    failSet = false
    await manager.save(state)
    expect(manager.getState().projects.map((p: any) => p.id)).toEqual(['p_retry'])
    expect(fake.calls.sets).toHaveLength(2)
  })

  it('serializes concurrent mutations so updates are not lost', async () => {
    let activeOperations = 0
    let maxActiveOperations = 0
    const persisted: any[] = []
    const bridge = {
      get: async () => {
        activeOperations++
        maxActiveOperations = Math.max(maxActiveOperations, activeOperations)
        await new Promise((resolve) => setTimeout(resolve, 5))
        activeOperations--
        return null
      },
      set: async (_key: string, value: any) => {
        activeOperations++
        maxActiveOperations = Math.max(maxActiveOperations, activeOperations)
        await new Promise((resolve) => setTimeout(resolve, 5))
        persisted.push(value)
        activeOperations--
      }
    }
    const manager = new CodeStateManager(bridge)
    await manager.load()

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((index) =>
        manager.mutate((draft) => {
          draft.projects.push({
            id: `p_${index}`,
            name: `P${index}`,
            path: `/tmp/p${index}`,
            addedBy: 'page',
            createdAt: new Date().toISOString()
          })
          return draft.projects.length
        })
      )
    )
    expect(results).toEqual([1, 2, 3, 4, 5])
    expect(maxActiveOperations).toBe(1)
    const last = persisted[persisted.length - 1]
    expect(last.projects.map((p: any) => p.id)).toEqual(['p_1', 'p_2', 'p_3', 'p_4', 'p_5'])
  })

  it('does not persist when a mutate callback throws and keeps the queue usable', async () => {
    const fake = createFakeBridge()
    const manager = new CodeStateManager(fake.bridge)
    await manager.load()
    await expect(
      manager.mutate((draft) => {
        draft.projects.push({
          id: 'p_abort',
          name: 'Abort',
          path: '/tmp/abort',
          addedBy: 'page',
          createdAt: new Date().toISOString()
        })
        throw new Error('abort')
      })
    ).rejects.toThrow('abort')
    expect(fake.calls.sets).toHaveLength(0)
    expect(manager.getState().projects).toHaveLength(0)

    const result = await manager.mutate((draft) => {
      draft.projects.push({
        id: 'p_ok',
        name: 'Ok',
        path: '/tmp/ok',
        addedBy: 'page',
        createdAt: new Date().toISOString()
      })
      return draft.projects.length
    })
    expect(result).toBe(1)
    expect(fake.calls.sets).toHaveLength(1)
  })

  it('keeps the cache when setBridge receives the same bridge and resets for a new one', async () => {
    const first = createFakeBridge()
    const manager = new CodeStateManager(first.bridge)
    await manager.load()
    expect(first.calls.gets).toBe(1)

    manager.setBridge(first.bridge)
    await manager.load()
    expect(first.calls.gets).toBe(1)

    const second = createFakeBridge()
    manager.setBridge(second.bridge)
    await manager.load()
    expect(second.calls.gets).toBe(1)
  })

  it('returns a copy from load so callers cannot mutate cached state without saving', async () => {
    const manager = new CodeStateManager()
    const state = await manager.load()
    state.projects.push({
      id: 'p_unsaved',
      name: 'Unsaved',
      path: '/tmp/unsaved',
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
    const again = await manager.load()
    expect(again.projects).toHaveLength(0)
  })

  it('rejects invalid bridges', () => {
    expect(() => new CodeStateManager({} as any)).toThrowError(
      expect.objectContaining({ code: 'storage_invalid_bridge' })
    )
    const manager = new CodeStateManager()
    expect(() => manager.setBridge(null as any)).toThrowError(
      expect.objectContaining({ code: 'storage_invalid_bridge' })
    )
  })
})
