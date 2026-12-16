// Contract guard (F6-F06): manifest x runtime x build x assets x docs.
// Backend loader (F6-F19): runtime.ts requires `.ts` sources directly, so
// the host loader must resolve TypeScript requires; the backend is shipped
// as source on purpose (see build.mjs). The pick-folder contract (F6-F03)
// expects the script under core/, which the packager includes; the
// packager excludes the scripts/ root from the zip.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXPECTED_LOCALES = ['de', 'en-US', 'es', 'fr', 'it', 'pt-BR']
const ALLOWED_PERMISSIONS = new Set([
  'network',
  'camera',
  'filesystem:read',
  'filesystem:write',
  'ui:sidebar',
  'ui:commands',
  'chat:messages',
  'system:info',
  'process',
  'shell'
])
// Root entries the centralized packager never copies into the zip.
const PACKAGER_IGNORED_ROOTS = new Set([
  'node_modules',
  '.git',
  '.github',
  '.vscode',
  'src',
  'test',
  'tests',
  'coverage',
  'scripts',
  'data',
  'snapshots',
  'release'
])
// Manifest tools the host invokes itself instead of the model.
const INTERNAL_MANIFEST_TOOLS = ['code_command_policy', 'code_chat_context', 'code_rollback']

function readText(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

function readJson(rel: string): any {
  return JSON.parse(readText(rel).replace(/^\uFEFF/, ''))
}

const manifest = readJson('manifest.json')
const pkg = readJson('package.json')

function manifestTool(name: string): any {
  const found = (manifest.tools || []).find((t: any) => t.name === name)
  expect(found, `manifest tool ${name}`).toBeDefined()
  return found
}

function runtimeCases(): Set<string> {
  const text = readText('runtime.ts')
  const cases = new Set<string>()
  for (const match of text.matchAll(/case\s+'([a-z_]+)'\s*:/g)) cases.add(match[1])
  return cases
}

function pngSize(rel: string): { width: number; height: number } {
  const buf = fs.readFileSync(path.join(ROOT, rel))
  expect(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), `${rel} is a PNG`).toBe(true)
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

describe('manifest basics', () => {
  it('matches package.json version and declares compat/sdk', () => {
    expect(manifest.id).toBe('momai-code')
    expect(manifest.version).toBe(pkg.version)
    expect(manifest.momai_compat).toMatch(/^>=?\d+\.\d+\.\d+$/)
    expect(manifest.sdkVersion).toBe(1)
  })

  it('only declares allowed capability permissions', () => {
    expect(Array.isArray(manifest.permissions)).toBe(true)
    for (const permission of manifest.permissions) {
      expect(ALLOWED_PERMISSIONS.has(permission), permission).toBe(true)
    }
  })

  it('declares an existing background script', () => {
    expect(fs.existsSync(path.join(ROOT, manifest.backgroundScript)), manifest.backgroundScript).toBe(true)
  })

  it('declares engines and packageManager in package.json', () => {
    expect(typeof pkg.engines?.node).toBe('string')
    expect(pkg.engines.node.length).toBeGreaterThan(0)
    expect(pkg.packageManager).toMatch(/^pnpm@\d/)
    expect(typeof pkg.scripts?.test).toBe('string')
    expect(typeof pkg.scripts?.typecheck).toBe('string')
  })
})

describe('locales single source (F5-F09/F6-F15)', () => {
  it('covers the 6 store locales with full copy', () => {
    expect(Object.keys(manifest.locales).sort()).toEqual(EXPECTED_LOCALES)
    for (const lang of EXPECTED_LOCALES) {
      const entry = manifest.locales[lang]
      expect(entry.name, lang).toBeTruthy()
      expect(entry.description, lang).toBeTruthy()
      expect(entry.category, lang).toBe('developer')
      expect(Array.isArray(entry.tags) && entry.tags.length > 0, lang).toBe(true)
      expect(entry.storage_description, lang).toBeTruthy()
    }
  })

  it('aligns top-level copy and tags with the pt-BR locale fallback', () => {
    expect(manifest.description).toBe(manifest.locales['pt-BR'].description)
    expect(manifest.tags).toEqual(manifest.locales['pt-BR'].tags)
    expect(manifest.storage.description).toBe(manifest.locales['pt-BR'].storage_description)
  })

  it('mirrors locales/*.json from manifest.locales', () => {
    const files = fs
      .readdirSync(path.join(ROOT, 'locales'))
      .filter((f) => f.endsWith('.json'))
      .sort()
    expect(files).toEqual(EXPECTED_LOCALES.map((l) => `${l}.json`).sort())
    for (const lang of EXPECTED_LOCALES) {
      expect(readJson(`locales/${lang}.json`), lang).toEqual(manifest.locales[lang])
    }
  })
})

describe('icons: one source per surface (F6-F20)', () => {
  it('uses a square store artwork and local sidebar files only', () => {
    const size = pngSize(manifest.app_icon)
    expect(size.width).toBe(size.height)
    expect(size.width).toBeGreaterThanOrEqual(512)
    expect(fs.existsSync(path.join(ROOT, manifest.sidebar_icon)), manifest.sidebar_icon).toBe(true)
    expect(String(manifest.sidebar_icon_essential).startsWith('<svg')).toBe(true)
    // app_icon replaces the store glyph, so no duplicated `icon` slot.
    expect(manifest.icon).toBeUndefined()
    for (const field of ['app_icon', 'sidebar_icon', 'icon_bg']) {
      const value = manifest[field]
      if (typeof value === 'string') {
        expect(value.startsWith('http://') || value.startsWith('https://'), field).toBe(false)
        expect(fs.existsSync(path.join(ROOT, value)), `${field}: ${value}`).toBe(true)
      }
    }
  })
})

describe('manifest tools x runtime (F6-F06/F4-F07)', () => {
  it('covers every runtime case from tools, routes, or chat hooks', () => {
    const cases = runtimeCases()
    const declared = new Set<string>([
      ...(manifest.tools || []).map((t: any) => t.name),
      ...(manifest.routes || []).map((r: any) => r.tool),
      ...Object.values(manifest.chatHooks || {}).map((h: any) => h.tool)
    ])
    for (const name of declared) expect(cases.has(name), name).toBe(true)
    for (const name of cases) expect(declared.has(name), `runtime case ${name} is declared`).toBe(true)
  })

  it('declares well-formed schemas with required fields present', () => {
    for (const tool of manifest.tools || []) {
      expect(typeof tool.name).toBe('string')
      expect(String(tool.description || '').trim().length).toBeGreaterThan(0)
      const properties = tool.parameters?.properties || {}
      for (const required of tool.parameters?.required || []) {
        expect(properties, `${tool.name} required ${required}`).toHaveProperty(required)
      }
    }
  })

  it('locks the internal hooks and their payload contracts', () => {
    for (const name of INTERNAL_MANIFEST_TOOLS) {
      expect(manifestTool(name).description).toMatch(/interno/i)
    }
    expect([...manifestTool('code_command_policy').parameters.required].sort()).toEqual(['args', 'tool'])
    expect(manifestTool('code_bash').permission?.policyTool).toBe('code_command_policy')
    expect(manifestTool('code_chat_context').parameters.properties).toHaveProperty('threadId')
  })

  it('locks code_edit and code_glob required shapes', () => {
    const edit = manifestTool('code_edit')
    expect(edit.parameters.required).toEqual(['path'])
    const anyOfRequired = (edit.parameters.anyOf || []).map((s: any) => [...(s.required || [])].sort().join(',')).sort()
    expect(anyOfRequired).toEqual(['chunks', 'replacement,target'])
    expect([...edit.parameters.properties.chunks.items.required].sort()).toEqual(['replacement', 'target'])
    expect(manifestTool('code_glob').parameters.required).toEqual(['pattern'])
  })
})

describe('build entries x manifest ui (F5-F14/F6-F06)', () => {
  it('builds exactly the bundles the manifest declares, minified', () => {
    const buildText = readText('build.mjs')
    expect(buildText).toContain('minify: true')
    const sourceEntries = [...buildText.matchAll(/'(src\/[^']+\.tsx)'/g)].map((m) => m[1])
    expect(sourceEntries.length).toBeGreaterThan(0)
    for (const entry of sourceEntries) {
      expect(fs.existsSync(path.join(ROOT, entry)), entry).toBe(true)
    }
    const built = new Set<string>([path.basename(manifest.ui.page)])
    for (const component of manifest.ui.chatComponents || []) built.add(path.basename(component.entry))
    expect(new Set(sourceEntries.map((e) => path.basename(e, '.tsx') + '.js'))).toEqual(built)
    // dist/ is a build artifact: when present it must be non-empty.
    for (const file of built) {
      const full = path.join(ROOT, 'dist', file)
      if (fs.existsSync(full)) expect(fs.statSync(full).size).toBeGreaterThan(0)
    }
  })
})

describe('pick-folder script is packaged (F6-F03/F4-F01)', () => {
  it('resolves the script referenced by routes/settings.ts under core/', () => {
    const settingsText = readText('routes/settings.ts')
    const line = settingsText.split(/\r?\n/).find((l) => l.includes('pick-folder.ps1'))
    expect(line, 'settings.ts references pick-folder.ps1').toBeDefined()
    const literals = [...line!.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2])
    const segments = literals.filter((s) => s === '..' || s === '.' || /^[a-z0-9_.-]+$/i.test(s))
    const resolved = path.resolve(ROOT, 'routes', ...segments)
    expect(fs.existsSync(resolved), resolved).toBe(true)
    const top = path.relative(ROOT, resolved).split(path.sep)[0]
    expect(PACKAGER_IGNORED_ROOTS.has(top), `top-level ${top} is packaged`).toBe(false)
    expect(top).toBe('core')
  })
})

describe('docs parity (F5-F13)', () => {
  it('keeps the 6 READMEs structurally aligned with the declared compat', () => {
    const files = Object.values(manifest.readme || {}) as string[]
    expect(files.length).toBe(6)
    const compatCore = String(manifest.momai_compat).replace(/[^\d.]/g, '')
    const headingCounts = new Set<number>()
    for (const file of files) {
      const text = readText(file)
      expect(fs.existsSync(path.join(ROOT, file)), file).toBe(true)
      expect(text.length, file).toBeGreaterThan(500)
      expect(text, file).toContain(compatCore)
      headingCounts.add(text.split(/\r?\n/).filter((l) => l.startsWith('## ')).length)
    }
    expect(headingCounts.size).toBe(1)
  })

  it('keeps SKILL.md aligned with background terminals', () => {
    const skill = readText('SKILL.md')
    expect(skill).toContain('background: true')
    expect(skill).toContain('code_process')
  })

  it('keeps git hygiene files in place (F6-F18)', () => {
    expect(readText('.gitignore')).toContain('coverage/')
    expect(readText('.gitignore')).toContain('*.tsbuildinfo')
    expect(readText('.gitattributes')).toContain('* text=auto eol=lf')
  })
})
