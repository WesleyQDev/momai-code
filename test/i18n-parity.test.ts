// Full UI dictionary parity (F5-F08/F6-16): every key and placeholder must
// exist in all 6 locales, and the locale set must match manifest.locales.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({
  getSDK: () => ({
    i18n: {
      getLocale: () => 'en-US',
      onLocaleChange: () => () => {}
    }
  })
}))

import { STRINGS } from '../src/hooks/useI18n.ts'

const EXPECTED_LOCALES = ['de', 'en-US', 'es', 'fr', 'it', 'pt-BR']
const REFERENCE = 'en-US'

function placeholders(text: string): string {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(',')
}

describe('UI i18n full parity', () => {
  it('covers exactly the manifest locales', () => {
    expect(Object.keys(STRINGS).sort()).toEqual(EXPECTED_LOCALES)
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''))
    expect(Object.keys(manifest.locales).sort()).toEqual(EXPECTED_LOCALES)
  })

  it('declares the same key set in every locale', () => {
    const referenceKeys = Object.keys(STRINGS[REFERENCE]).sort()
    expect(referenceKeys.length).toBeGreaterThanOrEqual(50)
    for (const locale of EXPECTED_LOCALES) {
      expect(Object.keys(STRINGS[locale]).sort(), locale).toEqual(referenceKeys)
    }
  })

  it('keeps placeholders identical across locales', () => {
    for (const [key, referenceText] of Object.entries(STRINGS[REFERENCE])) {
      const expected = placeholders(referenceText)
      for (const locale of EXPECTED_LOCALES) {
        expect(placeholders(STRINGS[locale][key] || ''), `${key} (${locale})`).toBe(expected)
      }
    }
  })

  it('has a non-empty, non-key value for every entry', () => {
    for (const locale of EXPECTED_LOCALES) {
      for (const [key, value] of Object.entries(STRINGS[locale])) {
        expect(typeof value, `${key} (${locale})`).toBe('string')
        expect(value.trim().length, `${key} (${locale})`).toBeGreaterThan(0)
        expect(value, `${key} (${locale})`).not.toBe(key)
      }
    }
  })
})
