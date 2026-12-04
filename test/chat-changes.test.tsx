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
import ChatChangesCard from '../src/chat-changes.tsx'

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
  it('renders the collapsed summary with review action', () => {
    const html = renderToStaticMarkup(<ChatChangesCard data={data} />)
    expect(html).toContain('2 arquivos alterados')
    expect(html).toContain('+11')
    expect(html).toContain('-2')
    expect(html).toContain('Revisar')
  })

  it('renders nothing without files', () => {
    expect(renderToStaticMarkup(<ChatChangesCard data={{ files: [] }} />)).toBe('')
    expect(renderToStaticMarkup(<ChatChangesCard />)).toBe('')
  })
})
