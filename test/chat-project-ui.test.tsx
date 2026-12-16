import { describe, it, expect, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  registerRenderer: vi.fn()
}))

vi.mock('momai:sdk', () => ({
  default: {},
  getSDK: () => ({
    api: { post: async () => ({ ok: true, data: {} }) },
    registry: { registerRenderer: mocks.registerRenderer },
    i18n: {
      getLocale: () => 'pt-BR',
      onLocaleChange: () => () => {}
    }
  })
}))

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { MomAISDK } from 'momai:sdk'
import ChatProjectSelector, { activateCodeSkill } from '../src/chat-project.tsx'
import MomAiCodePage, {
  MAX_TIMEOUT_SECONDS,
  addProjectRequest,
  addRuleRequest,
  clampTimeoutSeconds,
  cycleRuleRequest,
  errorMessage,
  errorText,
  fetchGrants,
  fetchSettingsData,
  nextRuleAction,
  normalizeSettings,
  pickProjectRequest,
  pluralCountKey,
  removeProjectRequest,
  removeRuleRequest,
  requestReorderRules,
  restorePresetsRequest,
  revokeGrantRequest,
  saveSettingsRequest,
  shellLabelKey,
  swapRuleOrder,
  toggleRuleRequest,
  type SettingsClient,
  type TerminalRule
} from '../src/page.tsx'

function injectedSdk(locale: string): MomAISDK {
  return {
    api: {
      get: async () => ({ ok: true }),
      post: async () => ({ ok: true }),
      put: async () => ({ ok: true }),
      delete: async () => ({ ok: true })
    },
    events: { subscribe: () => () => {}, unsubscribe: () => {} },
    registry: { registerRenderer: () => {} },
    i18n: { getLocale: () => locale, onLocaleChange: () => () => {} }
  }
}

describe('chat project selector variants', () => {
  it('keeps the git branch in the full row below the input', () => {
    const html = renderToStaticMarkup(<ChatProjectSelector containerPosition="bottom" />)
    expect(html).toContain('Sem Projeto')
    expect(html).toContain('Sem git')
  })

  it('drops the git branch in the compact composer variant', () => {
    const html = renderToStaticMarkup(<ChatProjectSelector containerPosition="input_actions" />)
    expect(html).toContain('Sem Projeto')
    expect(html).not.toContain('Sem git')
  })

  it('uses the injected sdk locale and exposes menu ARIA attributes', () => {
    const html = renderToStaticMarkup(
      <ChatProjectSelector containerPosition="bottom" sdk={injectedSdk('fr-FR')} />
    )
    expect(html).toContain('Sans projet')
    expect(html).toContain('Sans git')
    expect(html).toContain('aria-haspopup="menu"')
    expect(html).toContain('aria-expanded="false"')
  })

  it('registers the changes renderer once when the module loads', () => {
    expect(mocks.registerRenderer).toHaveBeenCalledTimes(1)
    expect(mocks.registerRenderer).toHaveBeenCalledWith('momai-code-changes', expect.any(Function))
  })
})

describe('activateCodeSkill', () => {
  it('prefers the host chat.activateSkill API', async () => {
    const activateSkill = vi.fn(async () => true)
    const post = vi.fn()
    const client = {
      api: { post },
      chat: { activateSkill }
    } as unknown as MomAISDK
    await activateCodeSkill(client, 'thread-1')
    expect(activateSkill).toHaveBeenCalledWith('momai-code', 'thread-1')
    expect(post).not.toHaveBeenCalled()
  })

  it('rejects when the host reports activation failure', async () => {
    const client = {
      api: { post: vi.fn() },
      chat: { activateSkill: vi.fn(async () => false) }
    } as unknown as MomAISDK
    await expect(activateCodeSkill(client, 'thread-1')).rejects.toThrow()
  })

  it('falls back to the HTTP activation route when chat.activateSkill is unavailable', async () => {
    const post = vi.fn(async () => ({ ok: true, data: { ok: true } }))
    const client = { api: { post } } as unknown as MomAISDK
    await activateCodeSkill(client, 'thread-2')
    expect(post).toHaveBeenCalledWith('/chat/skills/activate', {
      thread_id: 'thread-2',
      skill_id: 'momai-code'
    })
  })

  it('rejects when the HTTP fallback fails', async () => {
    const post = vi.fn(async () => ({ ok: false, error: 'offline' }))
    const client = { api: { post } } as unknown as MomAISDK
    await expect(activateCodeSkill(client, 'thread-2')).rejects.toThrow('offline')
  })
})

describe('settings page helpers', () => {
  const rule = (id: string, action: TerminalRule['action'] = 'ask'): TerminalRule => ({
    id,
    pattern: id,
    action,
    enabled: true
  })

  it('cycles rule actions in Ask -> Allow -> Block order', () => {
    expect(nextRuleAction('ask')).toBe('allow')
    expect(nextRuleAction('allow')).toBe('block')
    expect(nextRuleAction('block')).toBe('ask')
  })

  it('swaps rules without mutating the input or going out of bounds', () => {
    const rules = [rule('a'), rule('b'), rule('c')]
    const movedUp = swapRuleOrder(rules, 1, 'up')
    expect(movedUp?.map((item) => item.id)).toEqual(['b', 'a', 'c'])
    expect(rules.map((item) => item.id)).toEqual(['a', 'b', 'c'])

    expect(swapRuleOrder(rules, 0, 'down')?.map((item) => item.id)).toEqual(['b', 'a', 'c'])
    expect(swapRuleOrder(rules, 0, 'up')).toBeNull()
    expect(swapRuleOrder(rules, 2, 'down')).toBeNull()
    expect(swapRuleOrder(rules, 9, 'up')).toBeNull()
  })

  it('clamps the timeout input on blur/save without jumping an empty field to 5', () => {
    expect(clampTimeoutSeconds('', 45)).toBe(45)
    expect(clampTimeoutSeconds('   ', 45)).toBe(45)
    expect(clampTimeoutSeconds('abc', 45)).toBe(45)
    expect(clampTimeoutSeconds('4', 45)).toBe(5)
    expect(clampTimeoutSeconds('5')).toBe(5)
    expect(clampTimeoutSeconds('12.6')).toBe(13)
    expect(clampTimeoutSeconds('300')).toBe(300)
    expect(clampTimeoutSeconds('999')).toBe(MAX_TIMEOUT_SECONDS)
    expect(clampTimeoutSeconds(0)).toBe(5)
    expect(clampTimeoutSeconds(Number.NaN, 45)).toBe(45)
  })

  it('normalizes server settings and drops strictMode', () => {
    expect(normalizeSettings(undefined)).toEqual({ shell: 'powershell', defaultTimeoutMs: 30000 })
    const normalized = normalizeSettings({
      shell: 'auto',
      defaultTimeoutMs: 45000,
      strictMode: true
    })
    expect(normalized).toEqual({ shell: 'auto', defaultTimeoutMs: 45000 })
    expect(Object.prototype.hasOwnProperty.call(normalized, 'strictMode')).toBe(false)
    expect(normalizeSettings({ shell: 'weird', defaultTimeoutMs: 999999 })).toEqual({
      shell: 'powershell',
      defaultTimeoutMs: 300000
    })
    expect(normalizeSettings({ shell: 'cmd', defaultTimeoutMs: 100 })).toEqual({
      shell: 'cmd',
      defaultTimeoutMs: 5000
    })
  })

  it('maps shell labels and plural keys to typed translation keys', () => {
    expect(shellLabelKey('auto')).toBe('settings.shellAutoShort')
    expect(shellLabelKey('powershell')).toBe('settings.shellPowershellShort')
    expect(shellLabelKey('cmd')).toBe('settings.shellCmdShort')

    expect(pluralCountKey('projects.activeProjects', 1)).toBe('projects.activeProjects.one')
    expect(pluralCountKey('projects.activeProjects', 0)).toBe('projects.activeProjects.other')
    expect(pluralCountKey('rules.activeRules', 2)).toBe('rules.activeRules.other')
    expect(pluralCountKey('rules.askedRules', 1)).toBe('rules.askedRules.one')
    expect(pluralCountKey('rules.blockedRules', 3)).toBe('rules.blockedRules.other')
  })

  it('extracts error messages from responses and exceptions', () => {
    expect(errorMessage({ error: '  project missing  ' }, 'fallback')).toBe('project missing')
    expect(errorMessage({}, 'fallback')).toBe('fallback')
    expect(errorMessage(undefined, 'fallback')).toBe('fallback')
    expect(errorText(new Error('  boom '))).toBe('boom')
    expect(errorText('  text  ')).toBe('text')
    expect(errorText(42)).toBe('')
  })

  it('renders the page loading state without crashing under SSR', () => {
    const html = renderToStaticMarkup(createElement(MomAiCodePage))
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-busy="true"')
    expect(html).toContain('Carregando...')
  })
})

describe('page API request helpers', () => {
  interface ApiCall {
    method: 'get' | 'post' | 'delete'
    path: string
    payload?: unknown
  }

  function createClient() {
    const calls: ApiCall[] = []
    const api = {
      post: vi.fn(async (path: string, body?: unknown) => {
        calls.push({ method: 'post', path, payload: body })
        return { ok: true, data: {} }
      }),
      get: vi.fn(async (path: string, params?: unknown) => {
        calls.push({ method: 'get', path, payload: params })
        return { ok: true, data: { grants: [] } }
      }),
      delete: vi.fn(async (path: string) => {
        calls.push({ method: 'delete', path })
        return { ok: true }
      }),
      put: vi.fn()
    }
    return { client: { api } as unknown as SettingsClient, api, calls }
  }

  it('loads settings and grants from the extension and host routes', async () => {
    const { client, calls } = createClient()
    await fetchSettingsData(client)
    expect(calls[0]).toEqual({
      method: 'post',
      path: '/extensions/momai-code/settings',
      payload: { action: 'get' }
    })

    await fetchGrants(client, false)
    expect(calls[1]).toEqual({ method: 'get', path: '/chat/tool-permissions', payload: undefined })

    await fetchGrants(client, true)
    expect(calls[2]?.method).toBe('get')
    expect(calls[2]?.path).toBe('/chat/tool-permissions')
    expect(calls[2]?.payload).toEqual({ _: expect.any(Number) })
  })

  it('sends update_settings with clamped timeout and no strictMode field', async () => {
    const { client, api } = createClient()
    await saveSettingsRequest(client, { shell: 'auto', defaultTimeoutMs: 45000 })
    expect(api.post).toHaveBeenLastCalledWith('/extensions/momai-code/settings', {
      action: 'update_settings',
      shell: 'auto',
      defaultTimeoutMs: 45000
    })
    const payload = api.post.mock.calls.at(-1)?.[1] as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(payload, 'strictMode')).toBe(false)

    await saveSettingsRequest(client, { shell: 'cmd', defaultTimeoutMs: 999000 })
    expect(api.post).toHaveBeenLastCalledWith('/extensions/momai-code/settings', {
      action: 'update_settings',
      shell: 'cmd',
      defaultTimeoutMs: 300000
    })
  })

  it('sends project and grant mutation payloads', async () => {
    const { client, calls } = createClient()
    await addProjectRequest(client, 'C:\\proj')
    await addProjectRequest(client, 'C:\\proj', 'thread-1')
    await pickProjectRequest(client, 'thread-2')
    await removeProjectRequest(client, 'proj-1')
    await revokeGrantRequest(client, {
      extensionId: 'momai-code',
      tool: 'code_bash',
      ruleId: 'delete:build',
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    await revokeGrantRequest(client, {
      extensionId: 'momai-code',
      tool: 'code_bash',
      ruleId: null,
      createdAt: '2026-01-01T00:00:00.000Z'
    })

    expect(calls[0]?.payload).toEqual({ action: 'add_project', path: 'C:\\proj' })
    expect(calls[1]?.payload).toEqual({
      action: 'add_project',
      path: 'C:\\proj',
      threadId: 'thread-1'
    })
    expect(calls[2]?.payload).toEqual({ action: 'pick_project', threadId: 'thread-2' })
    expect(calls[3]?.payload).toEqual({ action: 'remove_project', id: 'proj-1' })
    expect(calls[4]).toEqual({
      method: 'delete',
      path: '/chat/tool-permissions?extension_id=momai-code&tool=code_bash&rule_id=delete%3Abuild'
    })
    expect(calls[5]).toEqual({
      method: 'delete',
      path: '/chat/tool-permissions?extension_id=momai-code&tool=code_bash'
    })
  })

  it('sends rule mutations, cycles actions and reorders rules', async () => {
    const { client, calls } = createClient()
    await toggleRuleRequest(client, 'r1')
    await addRuleRequest(client, 'git push*', 'ask')
    await removeRuleRequest(client, 'r2')
    await restorePresetsRequest(client)
    const { next, res } = await cycleRuleRequest(client, {
      id: 'r3',
      pattern: 'r3',
      action: 'ask',
      enabled: true
    })
    expect(next).toBe('allow')
    expect(res.ok).toBe(true)
    const rules = [
      { id: 'r1', pattern: 'r1', action: 'ask' as const, enabled: true },
      { id: 'r2', pattern: 'r2', action: 'ask' as const, enabled: true }
    ]
    await requestReorderRules(client, rules)

    expect(calls[0]?.payload).toEqual({ action: 'toggle_rule', id: 'r1' })
    expect(calls[1]?.payload).toEqual({
      action: 'add_rule',
      pattern: 'git push*',
      ruleAction: 'ask'
    })
    expect(calls[2]?.payload).toEqual({ action: 'remove_rule', id: 'r2' })
    expect(calls[3]?.payload).toEqual({ action: 'restore_presets' })
    expect(calls[4]?.payload).toEqual({ action: 'update_rule', id: 'r3', ruleAction: 'allow' })
    expect(calls[5]?.payload).toEqual({ action: 'reorder_rules', rules })
  })
})
