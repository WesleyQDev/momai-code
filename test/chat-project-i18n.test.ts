import { describe, it, expect, vi } from 'vitest'

vi.mock('momai:sdk', () => ({
  getSDK: () => ({
    i18n: {
      getLocale: () => 'pt-BR',
      onLocaleChange: () => () => {}
    }
  })
}))

import {
  STRINGS,
  SUPPORTED_LOCALES,
  normalizeLocale,
  translate,
  type Locale,
  type StringKey
} from '../src/hooks/useI18n.ts'

function placeholders(text: string): string {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]))].sort().join(',')
}

describe('useI18n dictionary parity and typing', () => {
  const supportedLocales: readonly Locale[] = SUPPORTED_LOCALES
  const baseKeys = Object.keys(STRINGS['pt-BR']).sort()

  it('declares the same complete key set in all 6 locales', () => {
    expect(supportedLocales).toEqual(['pt-BR', 'en-US', 'es', 'fr', 'de', 'it'])
    for (const locale of supportedLocales) {
      const dict = STRINGS[locale]
      expect(dict, `locale ${locale} should exist in STRINGS`).toBeDefined()
      expect(Object.keys(dict).sort(), `keys in ${locale}`).toEqual(baseKeys)
    }
  })

  it('keeps every translation non-empty and not equal to its key', () => {
    for (const locale of supportedLocales) {
      for (const key of baseKeys) {
        const value = STRINGS[locale][key as StringKey]
        expect(typeof value, `${key} in ${locale}`).toBe('string')
        expect(value.trim().length, `${key} in ${locale}`).toBeGreaterThan(0)
        expect(value, `${key} in ${locale}`).not.toBe(key)
      }
    }
  })

  it('keeps placeholder sets identical across all locales', () => {
    for (const key of baseKeys) {
      const expected = placeholders(STRINGS['pt-BR'][key as StringKey])
      for (const locale of supportedLocales) {
        expect(placeholders(STRINGS[locale][key as StringKey]), `${key} in ${locale}`).toBe(expected)
      }
    }
  })

  it('declares plural keys and interpolates {count}', () => {
    const pluralKeys: StringKey[] = [
      'projects.activeProjects.one',
      'projects.activeProjects.other',
      'rules.activeRules.one',
      'rules.activeRules.other',
      'rules.askedRules.one',
      'rules.askedRules.other',
      'rules.blockedRules.one',
      'rules.blockedRules.other',
      'terminals.shells.one',
      'terminals.shells.other'
    ]
    for (const locale of supportedLocales) {
      for (const key of pluralKeys) {
        expect(STRINGS[locale][key], `${key} in ${locale}`).toContain('{count}')
      }
      expect(STRINGS[locale]['terminals.pid'], `pid in ${locale}`).toContain('{pid}')
      expect(STRINGS[locale]['terminals.elapsedMinutes'], `minutes in ${locale}`).toContain('{minutes}')
      expect(STRINGS[locale]['terminals.elapsedMinutes'], `seconds in ${locale}`).toContain('{seconds}')
    }
  })

  it('declares project, change and terminal strings in all 6 locales', () => {
    const keys: StringKey[] = [
      'projects.noProject',
      'projects.openingFolder',
      'projects.errAdd',
      'projects.errPick',
      'chat.noGit',
      'chat.branch',
      'changes.fileChanged',
      'changes.filesChanged',
      'changes.review',
      'changes.hide',
      'changes.loading',
      'changes.unavailable',
      'changes.tooLarge',
      'changes.noDiff',
      'changes.truncated',
      'changes.moreFiles',
      'changes.created',
      'changes.modified',
      'changes.deleted',
      'terminals.stopFailed'
    ]
    for (const locale of supportedLocales) {
      const dict = STRINGS[locale]
      for (const key of keys) {
        expect(dict[key], `${key} in ${locale}`).toBeTruthy()
      }
    }
  })

  it('fixes the French restore presets label', () => {
    expect(STRINGS.fr['rules.restorePresets']).toBe('Restaurer les préréglages')
  })
})

describe('locale normalization and translation resolution', () => {
  it('normalizes base and regional locale tags instead of falling back to en-US', () => {
    expect(normalizeLocale('pt')).toBe('pt-BR')
    expect(normalizeLocale('pt-BR')).toBe('pt-BR')
    expect(normalizeLocale('pt_PT')).toBe('pt-BR')
    expect(normalizeLocale('en-GB')).toBe('en-US')
    expect(normalizeLocale('en')).toBe('en-US')
    expect(normalizeLocale('es-AR')).toBe('es')
    expect(normalizeLocale('fr-CA')).toBe('fr')
    expect(normalizeLocale('de-AT')).toBe('de')
    expect(normalizeLocale('it-IT')).toBe('it')
    expect(normalizeLocale(null)).toBe('en-US')
    expect(normalizeLocale('xx-YY')).toBe('en-US')
  })

  it('translates with normalized locale and interpolates variables', () => {
    expect(translate('pt', 'projects.noProject')).toBe('Sem Projeto')
    expect(translate('en-GB', 'projects.noProject')).toBe('No Project')
    expect(translate('fr-FR', 'chat.branch', { name: 'main' })).toBe('Branche : main')
    expect(translate('pt-BR', 'rules.activeRules.one', { count: 1 })).toBe('1 regra ativa')
    expect(translate('pt-BR', 'rules.activeRules.other', { count: 2 })).toBe('2 regras ativas')
    expect(translate('en-US', 'terminals.pid', { pid: 42 })).toBe('PID 42')
    expect(translate('en-US', 'missing.key' as StringKey)).toBe('missing.key')
  })

  it('translates "projects.noProject" correctly across languages', () => {
    expect(STRINGS['pt-BR']['projects.noProject']).toBe('Sem Projeto')
    expect(STRINGS['en-US']['projects.noProject']).toBe('No Project')
    expect(STRINGS['es']['projects.noProject']).toBe('Sin proyecto')
    expect(STRINGS['fr']['projects.noProject']).toBe('Sans projet')
    expect(STRINGS['de']['projects.noProject']).toBe('Kein Projekt')
    expect(STRINGS['it']['projects.noProject']).toBe('Senza progetto')
  })

  it('translates "chat.noGit" correctly across languages', () => {
    expect(STRINGS['pt-BR']['chat.noGit']).toBe('Sem git')
    expect(STRINGS['en-US']['chat.noGit']).toBe('No git')
    expect(STRINGS['es']['chat.noGit']).toBe('Sin git')
    expect(STRINGS['fr']['chat.noGit']).toBe('Sans git')
    expect(STRINGS['de']['chat.noGit']).toBe('Kein Git')
    expect(STRINGS['it']['chat.noGit']).toBe('Senza git')
  })
})
