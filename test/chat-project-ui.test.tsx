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
import ChatProjectSelector from '../src/chat-project.tsx'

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
})
