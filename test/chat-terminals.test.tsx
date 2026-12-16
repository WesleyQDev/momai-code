import { describe, it, expect, vi } from 'vitest'

vi.mock('momai:sdk', () => ({
  default: {},
  getSDK: () => ({
    i18n: {
      getLocale: () => 'pt-BR',
      onLocaleChange: () => () => {}
    }
  })
}))

import { renderToStaticMarkup } from 'react-dom/server'
import type { MomAISDK } from 'momai:sdk'
import ChatTerminals, { filterRunningProcesses, formatElapsed } from '../src/chat-terminals.tsx'
import { translate } from '../src/hooks/useI18n.ts'

// Effects never run under renderToStaticMarkup, so the list stays at its
// initial state (no processes). That is exactly the resting state the badge
// must not show.
const emptySdk = { api: { post: async () => ({ processes: [] }) } }

const running = {
  id: 'bg-test',
  pid: 9999,
  command: 'npm run dev',
  cwd: '/workspace',
  status: 'running',
  runningSeconds: 125,
  outputFile: '/tmp/test.log'
}

function translated(locale: 'pt-BR' | 'en-US' | 'fr') {
  return (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
    translate(locale, key, vars)
}

describe('chat terminals badge visibility', () => {
  it('renders nothing when there are no background processes', () => {
    const html = renderToStaticMarkup(
      <ChatTerminals threadId="t1" extensionId="momai-code" sdk={emptySdk} />
    )
    expect(html).toBe('')
  })

  it('renders nothing without an extension route', () => {
    const html = renderToStaticMarkup(<ChatTerminals threadId="t1" sdk={emptySdk} />)
    expect(html).toBe('')
  })

  it('renders with fine colored line and pulsing animation when background shells are running', () => {
    const html = renderToStaticMarkup(
      <ChatTerminals
        threadId="t1"
        extensionId="momai-code"
        sdk={emptySdk}
        initialProcesses={[running]}
      />
    )
    expect(html).toContain('animate-pulse')
    expect(html).toContain('text-accent')
    expect(html).toContain('border-accent/40')
    expect(html).toContain('stroke-width="1.5"')
    expect(html).toContain('1 Shell')
    expect(html).toContain('aria-haspopup="dialog"')
    expect(html).toContain('aria-expanded="false"')
  })

  it('uses the injected sdk locale for the trigger label', () => {
    const frSdk = {
      api: { get: async () => ({ ok: true }), post: async () => ({ ok: true }), put: async () => ({ ok: true }), delete: async () => ({ ok: true }) },
      events: { subscribe: () => () => {}, unsubscribe: () => {} },
      registry: { registerRenderer: () => {} },
      i18n: { getLocale: () => 'fr-CA', onLocaleChange: () => () => {} }
    } as unknown as MomAISDK
    const html = renderToStaticMarkup(
      <ChatTerminals
        threadId="t1"
        extensionId="momai-code"
        sdk={frSdk}
        initialProcesses={[running]}
      />
    )
    expect(html).toContain('Terminaux en arrière-plan')
    expect(html).toContain('1 Shell')
  })
})

describe('chat terminals helpers', () => {
  it('formats elapsed time through i18n keys', () => {
    const t = translated('pt-BR')
    expect(formatElapsed(undefined, t)).toBe('')
    expect(formatElapsed(0, t)).toBe('')
    expect(formatElapsed(-5, t)).toBe('')
    expect(formatElapsed(Number.NaN, t)).toBe('')
    expect(formatElapsed(45, t)).toBe('45s')
    expect(formatElapsed(60, t)).toBe('1m 0s')
    expect(formatElapsed(125, t)).toBe('2m 5s')
    expect(formatElapsed(125, translated('en-US'))).toBe('2m 5s')
  })

  it('keeps only running processes in the badge count', () => {
    const list = [
      running,
      { ...running, id: 'stopped', status: 'exited' },
      { ...running, id: 'stopping', status: 'stopped' }
    ]
    expect(filterRunningProcesses(list).map((entry) => entry.id)).toEqual(['bg-test'])
  })
})

describe('chat terminals badge copy', () => {
  const locales = ['pt-BR', 'en-US', 'es', 'fr', 'de', 'it'] as const

  it('declares the shell count label in all 6 locales', async () => {
    const { STRINGS } = await import('../src/hooks/useI18n.ts')
    for (const locale of locales) {
      expect(STRINGS[locale]['terminals.shells.one'], `one in ${locale}`).toContain('{count}')
      expect(STRINGS[locale]['terminals.shells.other'], `other in ${locale}`).toContain('{count}')
    }
  })
})
