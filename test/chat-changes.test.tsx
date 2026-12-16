import { describe, it, expect, vi } from 'vitest'

vi.mock('momai:sdk', () => ({
  default: {},
  getSDK: () => ({
    api: { post: async () => ({ ok: true, data: {} }) },
    i18n: {
      getLocale: () => 'pt-BR',
      onLocaleChange: () => () => {}
    }
  })
}))

import { renderToStaticMarkup } from 'react-dom/server'
import ChatChangesCard, { diffStateFromResponse } from '../src/chat-changes.tsx'

const data = {
  files: [
    {
      checkpointId: 'chk_1',
      path: 'C:/project/src/app.ts',
      relativePath: 'src/app.ts',
      name: 'app.ts',
      added: 8,
      removed: 2,
      status: 'modified'
    },
    {
      checkpointId: 'chk_2',
      path: 'C:/project/src/new.ts',
      relativePath: 'src/new.ts',
      name: 'new.ts',
      added: 3,
      removed: 0,
      status: 'created'
    }
  ],
  totalAdded: 11,
  totalRemoved: 2,
  changedFiles: 2
}

describe('chat changes card', () => {
  it('renders the collapsed summary with a single review toggle', () => {
    const html = renderToStaticMarkup(<ChatChangesCard data={data} />)
    expect(html).toContain('2 arquivos alterados')
    expect(html).toContain('+11')
    expect(html).toContain('-2')
    expect(html).toContain('Revisar')
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1)
    expect(html).toContain('aria-controls=')
    expect(html).toContain('aria-hidden="true"')
  })

  it('renders singular copy for one changed file', () => {
    const html = renderToStaticMarkup(
      <ChatChangesCard data={{ ...data, changedFiles: 1, files: [data.files[0]] }} />
    )
    expect(html).toContain('1 arquivo alterado')
    expect(html).not.toContain('1 arquivos alterados')
  })

  it('renders nothing without files', () => {
    expect(renderToStaticMarkup(<ChatChangesCard data={{ files: [] }} />)).toBe('')
    expect(renderToStaticMarkup(<ChatChangesCard />)).toBe('')
  })

  it('maps diff responses into stable error keys and payload state', () => {
    expect(
      diffStateFromResponse({
        ok: true,
        data: { ok: true, diff: '+line', truncated: true, tooLarge: false }
      })
    ).toEqual({ diff: '+line', truncated: true, tooLarge: false })

    expect(
      diffStateFromResponse({
        ok: true,
        data: { ok: true, diff: '', tooLarge: true }
      })
    ).toEqual({ diff: '', truncated: false, tooLarge: true, errorKey: 'changes.tooLarge' })

    expect(
      diffStateFromResponse({
        ok: true,
        data: { ok: false, error: 'checkpoint missing' }
      })
    ).toEqual({ error: 'checkpoint missing' })

    expect(diffStateFromResponse({ ok: false, error: 'network down' })).toEqual({
      error: 'network down'
    })

    expect(diffStateFromResponse({ ok: false })).toEqual({ errorKey: 'changes.unavailable' })
  })
})
