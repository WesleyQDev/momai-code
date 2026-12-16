import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const isolatedStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-search-store-'))
const previousStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
process.env.MOMAI_EXTENSION_STORAGE_DIR = isolatedStorageDir
afterAll(() => {
  if (previousStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
  else process.env.MOMAI_EXTENSION_STORAGE_DIR = previousStorageDir
  try {
    fs.rmSync(isolatedStorageDir, { recursive: true, force: true })
  } catch {}
})

const require = createRequire(import.meta.url)
const { CodeStateManager } = require('../core/storage.ts')
const {
  executeCodeGlob,
  executeCodeGrep,
  resetRipgrepCache,
  setRipgrepPathForTests
} = require('../tools/search.ts')
const { executeCodeList } = require('../tools/files.ts')

describe('Search tools', () => {
  let tempTestDir: string
  let stateManager: any

  beforeEach(() => {
    setRipgrepPathForTests(undefined)
    tempTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-search-'))
    fs.mkdirSync(path.join(tempTestDir, 'src', 'nested'), { recursive: true })
    fs.mkdirSync(path.join(tempTestDir, 'node_modules', 'pkg'), { recursive: true })
    fs.mkdirSync(path.join(tempTestDir, '.kilo', 'worktrees', 'copy'), { recursive: true })

    fs.writeFileSync(
      path.join(tempTestDir, 'src', 'index.ts'),
      'export const foo = 1\n// marker line\n'
    )
    fs.writeFileSync(path.join(tempTestDir, 'src', 'nested', 'deep.tsx'), 'const deep = true\n')
    fs.writeFileSync(path.join(tempTestDir, 'node_modules', 'pkg', 'dep.ts'), 'const marker = 1\n')
    fs.writeFileSync(
      path.join(tempTestDir, '.kilo', 'worktrees', 'copy', 'dup.ts'),
      'const marker = 2\n'
    )

    stateManager = new CodeStateManager()
    const state = stateManager.getState()
    state.projects.push({
      id: 'p_test',
      name: 'TestProject',
      path: tempTestDir,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
  })

  afterEach(() => {
    resetRipgrepCache()
    try {
      fs.rmSync(tempTestDir, { recursive: true, force: true })
    } catch {}
  })

  it('glob supports ** and ignores dependency and worktree directories', async () => {
    const res = await executeCodeGlob({ pattern: '**/*.ts', project: 'TestProject' }, stateManager)
    expect(res.ok).toBe(true)
    const data = JSON.parse(res.instruction)
    expect(data.matches).toEqual(['src/index.ts'])
  })

  it('glob patterns with a path prefix match the relative path', async () => {
    const res = await executeCodeGlob(
      { pattern: 'src/**/*.tsx', project: 'TestProject' },
      stateManager
    )
    const data = JSON.parse(res.instruction)
    expect(data.matches).toEqual(['src/nested/deep.tsx'])
  })

  it('glob requires a pattern and rejects excessive brace expansion', async () => {
    const missing = await executeCodeGlob({ project: 'TestProject' }, stateManager)
    expect(missing.ok).toBe(false)
    expect(String(missing.error)).toContain('pattern')

    const complex = await executeCodeGlob(
      { pattern: '{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}', project: 'TestProject' },
      stateManager
    )
    expect(complex.ok).toBe(false)
    expect(String(complex.error)).toContain('complexo')

    const longPattern = await executeCodeGlob(
      { pattern: '*'.repeat(600), project: 'TestProject' },
      stateManager
    )
    expect(longPattern.ok).toBe(false)
  })

  it('grep on a single file path returns its matches (regression: used to return zero)', async () => {
    const res = await executeCodeGrep(
      {
        query: 'marker',
        path: path.join(tempTestDir, 'src', 'index.ts'),
        project: 'TestProject'
      },
      stateManager
    )
    expect(res.ok).toBe(true)
    const data = JSON.parse(res.instruction)
    expect(data.matchesCount).toBe(1)
    expect(data.results[0].file).toBe('index.ts')
    expect(data.results[0].line).toBe(2)
  })

  it('grep skips ignored directories by default', async () => {
    const res = await executeCodeGrep({ query: 'marker', project: 'TestProject' }, stateManager)
    const data = JSON.parse(res.instruction)
    expect(data.results.map((entry: any) => entry.file)).toEqual(['src/index.ts'])
  })

  it('grep include filter narrows the scanned files', async () => {
    const res = await executeCodeGrep(
      { query: 'deep', include: '*.tsx', project: 'TestProject' },
      stateManager
    )
    const data = JSON.parse(res.instruction)
    expect(data.matchesCount).toBe(1)
    expect(data.results[0].file).toBe('src/nested/deep.tsx')
  })

  it('grep returns context lines around a match', async () => {
    const res = await executeCodeGrep(
      { query: 'marker', path: 'src', context: 1, project: 'TestProject' },
      stateManager
    )
    const data = JSON.parse(res.instruction)
    expect(data.results[0].before).toEqual(['export const foo = 1'])
    expect(data.results[0].after).toEqual([''])
  })

  it('list hides dependency and worktree directories', async () => {
    const res = await executeCodeList({ path: '.', depth: 2, project: 'TestProject' }, stateManager)
    expect(res.ok).toBe(true)
    const data = JSON.parse(res.instruction)
    const names = data.entries.map((entry: any) => entry.name)
    expect(names.some((name: string) => name.startsWith('src'))).toBe(true)
    expect(
      names.every(
        (name: string) => !name.startsWith('node_modules') && !name.startsWith('.kilo')
      )
    ).toBe(true)
  })

  it('list reports hasMore only when entries actually exceed the limit', async () => {
    const dir = path.join(tempTestDir, 'limit-list')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'one.txt'), '1')
    fs.writeFileSync(path.join(dir, 'two.txt'), '2')

    const exact = await executeCodeList(
      { path: 'limit-list', limit: 2, project: 'TestProject' },
      stateManager
    )
    const exactData = JSON.parse(exact.instruction)
    expect(exactData.entries).toHaveLength(2)
    expect(exactData.hasMore).toBe(false)

    fs.writeFileSync(path.join(dir, 'three.txt'), '3')
    const more = await executeCodeList(
      { path: 'limit-list', limit: 2, project: 'TestProject' },
      stateManager
    )
    const moreData = JSON.parse(more.instruction)
    expect(moreData.entries).toHaveLength(2)
    expect(moreData.hasMore).toBe(true)
  })

  it('hints about isRegex when a literal pipe query finds nothing', async () => {
    const literal = await executeCodeGrep(
      { query: 'alpha|beta', project: 'TestProject' },
      stateManager
    )
    const literalData = JSON.parse(literal.instruction)
    expect(literalData.matchesCount).toBe(0)
    expect(literalData.hint).toContain('isRegex')

    const regex = await executeCodeGrep(
      { query: 'alpha|beta', isRegex: true, project: 'TestProject' },
      stateManager
    )
    const regexData = JSON.parse(regex.instruction)
    expect(regexData.hint).toBeUndefined()
  })

  it('grep skips binary files and heavy directories like .worktrees and .dev-data', async () => {
    fs.mkdirSync(path.join(tempTestDir, '.worktrees', 'branch'), { recursive: true })
    fs.mkdirSync(path.join(tempTestDir, '.dev-data', 'cache'), { recursive: true })
    fs.writeFileSync(path.join(tempTestDir, '.worktrees', 'branch', 'wt.ts'), 'const marker = 99\n')
    fs.writeFileSync(path.join(tempTestDir, '.dev-data', 'cache', 'data.json'), '{"marker": 100}\n')
    fs.writeFileSync(path.join(tempTestDir, 'src', 'asset.png'), 'binary marker content')
    fs.writeFileSync(path.join(tempTestDir, 'src', 'model.onnx'), 'binary marker content')

    const res = await executeCodeGrep({ query: 'marker', project: 'TestProject' }, stateManager)
    const data = JSON.parse(res.instruction)
    const files = data.results.map((entry: any) => entry.file)
    expect(files).toEqual(['src/index.ts'])
    expect(files).not.toContain('src/asset.png')
    expect(files).not.toContain('src/model.onnx')
    expect(files).not.toContain('.worktrees/branch/wt.ts')
    expect(files).not.toContain('.dev-data/cache/data.json')
  })

  it('treats a query starting with - as literal pattern in both engines', async () => {
    fs.writeFileSync(path.join(tempTestDir, 'src', 'flags.txt'), '-flag needle\n--pre=evil\n')

    for (const engine of [undefined, null] as const) {
      setRipgrepPathForTests(engine)
      const flag = await executeCodeGrep(
        { query: '-flag', project: 'TestProject' },
        stateManager
      )
      expect(flag.ok).toBe(true)
      const flagData = JSON.parse(flag.instruction)
      expect(flagData.results.some((entry: any) => entry.file === 'src/flags.txt')).toBe(true)

      const pre = await executeCodeGrep(
        { query: '--pre=evil', project: 'TestProject' },
        stateManager
      )
      expect(pre.ok).toBe(true)
      const preData = JSON.parse(pre.instruction)
      expect(preData.results.some((entry: any) => entry.file === 'src/flags.txt')).toBe(true)
    }
  })

  it('refuses invalid and catastrophic regular expressions without hanging', async () => {
    fs.writeFileSync(path.join(tempTestDir, 'src', 'long.txt'), `${'a'.repeat(5000)}!\n`)

    for (const engine of [undefined, null] as const) {
      setRipgrepPathForTests(engine)
      const invalid = await executeCodeGrep(
        { query: '(', isRegex: true, project: 'TestProject' },
        stateManager
      )
      expect(invalid.ok).toBe(false)
      expect(String(invalid.error)).toContain('inválida')

      const startedAt = Date.now()
      const catastrophic = await executeCodeGrep(
        { query: '(a+)+$', isRegex: true, project: 'TestProject' },
        stateManager
      )
      expect(catastrophic.ok).toBe(false)
      expect(String(catastrophic.error)).toContain('catastrófico')
      expect(Date.now() - startedAt).toBeLessThan(2000)
    }
  })

  it('fallback skips external symlinks, binary/invalid UTF-8 and sensitive files', async () => {
    setRipgrepPathForTests(null)
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-code-search-outside-'))
    try {
      const outsideSecret = path.join(outsideDir, 'secret.txt')
      fs.writeFileSync(outsideSecret, 'marker outside\n')
      fs.symlinkSync(outsideSecret, path.join(tempTestDir, 'src', 'link.txt'), 'file')

      fs.writeFileSync(
        path.join(tempTestDir, 'src', 'latin1.txt'),
        Buffer.from('caf\xe9 marker\n', 'latin1')
      )
      fs.writeFileSync(
        path.join(tempTestDir, 'src', 'nul.dat'),
        Buffer.from([0x6d, 0x00, 0x61, 0x72, 0x6b, 0x65, 0x72])
      )
      fs.writeFileSync(path.join(tempTestDir, '.env'), 'API_KEY=marker\n')
      fs.writeFileSync(path.join(tempTestDir, 'src', 'secrets.pem'), 'marker secret\n')
      fs.writeFileSync(
        path.join(tempTestDir, 'src', 'bom.txt'),
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('marker bom\n', 'utf-8')])
      )

      const grepRes = await executeCodeGrep(
        { query: 'marker', project: 'TestProject' },
        stateManager
      )
      expect(grepRes.ok).toBe(true)
      const grepData = JSON.parse(grepRes.instruction)
      const files = grepData.results.map((entry: any) => entry.file)
      expect(files).toContain('src/index.ts')
      expect(files).toContain('src/bom.txt')
      expect(files).not.toContain('src/link.txt')
      expect(files).not.toContain('src/latin1.txt')
      expect(files).not.toContain('src/nul.dat')
      expect(files).not.toContain('.env')
      expect(files).not.toContain('src/secrets.pem')

      const globRes = await executeCodeGlob(
        { pattern: '**/*', project: 'TestProject' },
        stateManager
      )
      const globData = JSON.parse(globRes.instruction)
      expect(globData.matches).not.toContain('src/link.txt')
      expect(globData.matches).not.toContain('.env')
      expect(globData.matches).not.toContain('src/secrets.pem')

      const envRes = await executeCodeGrep(
        { query: 'marker', path: '.env', project: 'TestProject' },
        stateManager
      )
      expect(envRes.ok).toBe(false)
      expect(String(envRes.error)).toContain('sensível')
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('fallback honors .gitignore and applies include to a single file', async () => {
    setRipgrepPathForTests(null)
    fs.writeFileSync(path.join(tempTestDir, '.gitignore'), 'ignored.txt\nignored-dir/\n')
    fs.writeFileSync(path.join(tempTestDir, 'ignored.txt'), 'marker ignored\n')
    fs.mkdirSync(path.join(tempTestDir, 'ignored-dir'), { recursive: true })
    fs.writeFileSync(path.join(tempTestDir, 'ignored-dir', 'x.ts'), 'marker dir\n')
    fs.writeFileSync(path.join(tempTestDir, 'keep.ts'), 'marker keep\n')

    const res = await executeCodeGrep({ query: 'marker', project: 'TestProject' }, stateManager)
    const data = JSON.parse(res.instruction)
    const files = data.results.map((entry: any) => entry.file)
    expect(files).toContain('keep.ts')
    expect(files).toContain('src/index.ts')
    expect(files).not.toContain('ignored.txt')
    expect(files).not.toContain('ignored-dir/x.ts')

    const excluded = await executeCodeGrep(
      {
        query: 'marker',
        path: path.join(tempTestDir, 'src', 'index.ts'),
        include: '*.md',
        project: 'TestProject'
      },
      stateManager
    )
    expect(excluded.ok).toBe(true)
    expect(JSON.parse(excluded.instruction).matchesCount).toBe(0)

    const included = await executeCodeGrep(
      {
        query: 'marker',
        path: path.join(tempTestDir, 'src', 'index.ts'),
        include: '*.ts',
        project: 'TestProject'
      },
      stateManager
    )
    expect(JSON.parse(included.instruction).matchesCount).toBe(1)
  })

  it('reports hasMore only when matches exceed the limit', async () => {
    const dir = path.join(tempTestDir, 'limit-grep')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'one.txt'), 'needle\n')
    fs.writeFileSync(path.join(dir, 'two.txt'), 'needle\n')

    for (const engine of [undefined, null] as const) {
      setRipgrepPathForTests(engine)
      const exact = await executeCodeGrep(
        { query: 'needle', path: 'limit-grep', limit: 2, project: 'TestProject' },
        stateManager
      )
      expect(exact.ok).toBe(true)
      const exactData = JSON.parse(exact.instruction)
      expect(exactData.matchesCount).toBe(2)
      expect(exactData.hasMore).toBe(false)

      fs.writeFileSync(path.join(dir, 'three.txt'), 'needle\n')
      const more = await executeCodeGrep(
        { query: 'needle', path: 'limit-grep', limit: 2, project: 'TestProject' },
        stateManager
      )
      const moreData = JSON.parse(more.instruction)
      expect(moreData.matchesCount).toBe(2)
      expect(moreData.hasMore).toBe(true)
      fs.unlinkSync(path.join(dir, 'three.txt'))
    }
  })

  it('reports exact glob hasMore at the limit boundary in fallback', async () => {
    setRipgrepPathForTests(null)
    const dir = path.join(tempTestDir, 'limit-glob')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'one.txt'), '1')
    fs.writeFileSync(path.join(dir, 'two.txt'), '2')

    const exact = await executeCodeGlob(
      { pattern: '*.txt', path: 'limit-glob', limit: 2, project: 'TestProject' },
      stateManager
    )
    const exactData = JSON.parse(exact.instruction)
    expect(exactData.matches).toHaveLength(2)
    expect(exactData.hasMore).toBe(false)

    fs.writeFileSync(path.join(dir, 'three.txt'), '3')
    const more = await executeCodeGlob(
      { pattern: '*.txt', path: 'limit-glob', limit: 2, project: 'TestProject' },
      stateManager
    )
    const moreData = JSON.parse(more.instruction)
    expect(moreData.matches).toHaveLength(2)
    expect(moreData.hasMore).toBe(true)
  })
})
