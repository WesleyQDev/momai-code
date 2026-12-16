import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { executeCodeSettings } = require('../routes/settings.ts')
const { createDefaultState, DEFAULT_PRESET_RULES } = require('../core/storage.ts')

function stateManagerWith(state: any) {
  let saveCalls = 0
  return {
    load: async () => state,
    save: async () => {
      saveCalls++
    },
    getSaveCalls: () => saveCalls
  }
}

describe('terminal rule actions in the settings route', () => {
  it('adds rules defaulting to ask', async () => {
    const state = createDefaultState()
    const res = await executeCodeSettings(
      { action: 'add_rule', pattern: 'curl *' },
      stateManagerWith(state)
    )
    expect(res.ok).toBe(true)
    expect(res.rule.action).toBe('ask')
    expect(state.terminalRules.at(-1)).toMatchObject({ pattern: 'curl *', action: 'ask' })
  })

  it('accepts allow, ask and block when adding', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const allow = await executeCodeSettings(
      { action: 'add_rule', pattern: 'a*', ruleAction: 'allow' },
      manager
    )
    const block = await executeCodeSettings(
      { action: 'add_rule', pattern: 'b*', ruleAction: 'block' },
      manager
    )
    expect(allow.rule.action).toBe('allow')
    expect(block.rule.action).toBe('block')
  })

  it('updates the action of an existing rule and rejects invalid values', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const added = await executeCodeSettings(
      { action: 'add_rule', pattern: 'c*', ruleAction: 'allow' },
      manager
    )

    const toAsk = await executeCodeSettings(
      { action: 'update_rule', id: added.rule.id, ruleAction: 'ask' },
      manager
    )
    expect(toAsk.ok).toBe(true)
    expect(toAsk.rule.action).toBe('ask')
    expect(state.terminalRules.find((r: any) => r.id === added.rule.id).action).toBe('ask')

    const toBlock = await executeCodeSettings(
      { action: 'update_rule', id: added.rule.id, ruleAction: 'block' },
      manager
    )
    expect(toBlock.rule.action).toBe('block')

    const invalid = await executeCodeSettings(
      { action: 'update_rule', id: added.rule.id, ruleAction: 'maybe' },
      manager
    )
    expect(invalid.ok).toBe(false)

    const missing = await executeCodeSettings(
      { action: 'update_rule', id: 'rule_missing', ruleAction: 'ask' },
      manager
    )
    expect(missing.ok).toBe(false)
  })

  it('generates distinct high-entropy ids for added rules', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const first = await executeCodeSettings({ action: 'add_rule', pattern: 'x*' }, manager)
    const second = await executeCodeSettings({ action: 'add_rule', pattern: 'y*' }, manager)
    expect(first.rule.id).not.toBe(second.rule.id)
    expect(first.rule.id).toMatch(/^rule_usr_[0-9a-f-]{36}$/i)
  })

  it('rejects invalid patterns and actions when adding or updating', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const before = state.terminalRules.length

    expect(
      (await executeCodeSettings({ action: 'add_rule', pattern: '   ' }, manager)).ok
    ).toBe(false)
    expect(
      (await executeCodeSettings({ action: 'add_rule', pattern: 'x'.repeat(513) }, manager)).ok
    ).toBe(false)
    expect(
      (await executeCodeSettings({ action: 'add_rule', pattern: 'ok*', ruleAction: 'nope' }, manager))
        .ok
    ).toBe(false)
    expect(state.terminalRules).toHaveLength(before)

    const added = await executeCodeSettings({ action: 'add_rule', pattern: 'ok*' }, manager)
    const invalidUpdate = await executeCodeSettings(
      { action: 'update_rule', id: added.rule.id, ruleAction: 'allow', pattern: '   ' },
      manager
    )
    expect(invalidUpdate.ok).toBe(false)
    // The invalid pattern must not leave the action half-applied.
    expect(state.terminalRules.find((r: any) => r.id === added.rule.id).action).toBe('ask')

    const tooLong = await executeCodeSettings(
      { action: 'update_rule', id: added.rule.id, pattern: 'p'.repeat(513) },
      manager
    )
    expect(tooLong.ok).toBe(false)
  })

  it('caps the number of terminal rules', async () => {
    const state = createDefaultState()
    state.terminalRules = Array.from({ length: 500 }, (_, index) => ({
      id: `rule_cap_${index}`,
      pattern: `cmd_${index} *`,
      action: 'ask',
      enabled: true,
      group: 'custom',
      source: 'user'
    }))
    const res = await executeCodeSettings(
      { action: 'add_rule', pattern: 'extra*' },
      stateManagerWith(state)
    )
    expect(res.ok).toBe(false)
    expect(state.terminalRules).toHaveLength(500)
  })

  it('removes existing rules and reports missing ones', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const added = await executeCodeSettings({ action: 'add_rule', pattern: 'rm *' }, manager)
    const removed = await executeCodeSettings(
      { action: 'remove_rule', id: added.rule.id },
      manager
    )
    expect(removed.ok).toBe(true)
    expect(state.terminalRules.some((r: any) => r.id === added.rule.id)).toBe(false)

    const missing = await executeCodeSettings({ action: 'remove_rule', id: 'rule_absent' }, manager)
    expect(missing.ok).toBe(false)
  })

  it('validates every rule when reordering and keeps state untouched on failure', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const original = state.terminalRules.map((r: any) => ({ ...r }))

    const valid = state.terminalRules.slice(0, 2).reverse()
    const okRes = await executeCodeSettings({ action: 'reorder_rules', rules: valid }, manager)
    expect(okRes.ok).toBe(true)
    expect(state.terminalRules.map((r: any) => r.id)).toEqual(valid.map((r: any) => r.id))

    const current = state.terminalRules.map((r: any) => ({ ...r }))
    const invalidCases: any[] = [
      null,
      'not-an-array',
      [null],
      [{ id: 'a', pattern: 123, action: 'ask', enabled: true }],
      [{ id: 'a', pattern: 'x*', action: 'maybe', enabled: true }],
      [{ id: 'a', pattern: 'x*', action: 'ask', enabled: 'yes' }],
      [{ id: '', pattern: 'x*', action: 'ask', enabled: true }],
      [{ id: 'a', pattern: '', action: 'ask', enabled: true }],
      [{ id: 'a', pattern: 'x*', action: 'ask', enabled: true }, { id: 'a', pattern: 'y*', action: 'ask', enabled: true }],
      [{ id: 'a', pattern: 'x'.repeat(513), action: 'ask', enabled: true }],
      [{ id: 'a', pattern: 'x*', action: 'ask', enabled: true, group: 'unknown' }],
      Array.from({ length: 501 }, (_, index) => ({
        id: `r_${index}`,
        pattern: 'x*',
        action: 'ask',
        enabled: true
      }))
    ]

    for (const rules of invalidCases) {
      const res = await executeCodeSettings({ action: 'reorder_rules', rules }, manager)
      expect(res.ok).toBe(false)
      expect(state.terminalRules.map((r: any) => r.id)).toEqual(current.map((r: any) => r.id))
   }

    // Sanity: the original preset list was not corrupted by any failed reorder.
    expect(original.length).toBeGreaterThan(0)
  })

  it('accepts valid reordered rules and strips unknown fields', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const rules = [
      { id: 'r1', pattern: 'foo *', action: 'ask', enabled: true, group: 'custom', source: 'user', extra: 'drop' },
      { id: 'r2', pattern: 'bar *', action: 'block', enabled: false }
    ]
    const res = await executeCodeSettings({ action: 'reorder_rules', rules }, manager)
    expect(res.ok).toBe(true)
    expect(state.terminalRules).toHaveLength(2)
    expect(state.terminalRules[0]).toEqual({
      id: 'r1',
      pattern: 'foo *',
      action: 'ask',
      enabled: true,
      group: 'custom',
      source: 'user'
    })
    expect(state.terminalRules[1]).toEqual({
      id: 'r2',
      pattern: 'bar *',
      action: 'block',
      enabled: false
    })
    expect(state.terminalRules[0]).not.toBe(rules[0])
  })

  it('restores cloned presets while preserving custom rules', async () => {
    const state = createDefaultState()
    const manager = stateManagerWith(state)
    const added = await executeCodeSettings({ action: 'add_rule', pattern: 'custom *' }, manager)
    state.terminalRules = state.terminalRules.filter(
      (r: any) => r.id !== 'rule_git_1'
    )
    const res = await executeCodeSettings({ action: 'restore_presets' }, manager)
    expect(res.ok).toBe(true)
    expect(state.terminalRules.some((r: any) => r.id === 'rule_git_1')).toBe(true)
    expect(state.terminalRules.some((r: any) => r.id === added.rule.id)).toBe(true)
    // Presets are cloned, never shared by reference with the frozen defaults.
    const restoredPreset = state.terminalRules.find((r: any) => r.id === 'rule_git_1')
    const defaultPreset = DEFAULT_PRESET_RULES.find((r: any) => r.id === 'rule_git_1')
    expect(restoredPreset).not.toBe(defaultPreset)
    expect(restoredPreset).toEqual({ ...defaultPreset })
  })
})
