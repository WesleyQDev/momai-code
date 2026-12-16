import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const {
  getHomeRoot,
  getAllAllowedRoots,
  resolveTargetRoot,
  resolveCommandRoot,
  resolveCanonicalPath,
  normalizePath,
  validatePerimeter,
  isInsideOrEqual,
  isReservedProjectName
} = require('../core/perimeter.ts')
const { createDefaultState } = require('../core/storage.ts')

describe('Perimeter Guard', () => {
  it('defaults to home directory when no project or threadId is set', () => {
    const state = createDefaultState()
    const root = resolveTargetRoot(state)
    expect(root.isHome).toBe(true)
    expect(root.path.toLowerCase()).toBe(os.homedir().toLowerCase())
  })

  it('resolves active project by threadId', () => {
    const state = createDefaultState()
    state.projects.push({
      id: 'proj_1',
      name: 'MomAI',
      path: os.homedir(), // Safe path for test
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
    state.activeProjects['thread_abc'] = 'proj_1'

    const root = resolveTargetRoot(state, undefined, 'thread_abc')
    expect(root.name).toBe('MomAI')
    expect(root.id).toBe('proj_1')
  })

  it('resolves the command root from the same call arguments the executor uses', () => {
    const state = createDefaultState()
    state.projects.push({
      id: 'proj_1',
      name: 'MomAI',
      path: os.homedir(),
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
    state.activeProjects['thread_abc'] = 'proj_1'

    // Without a project argument both fall back to the conversation's folder.
    expect(resolveCommandRoot(state, {}, 'thread_abc').id).toBe('proj_1')
    // An explicit project wins over the active one for both sides.
    expect(resolveCommandRoot(state, { project: 'Home' }, 'thread_abc').isHome).toBe(true)
  })

  it('rejects path traversal attempting to escape perimeter', () => {
    const state = createDefaultState()
    // Attempt to escape home via ../..
    const escapePath = path.resolve(os.homedir(), '..', '..', 'Windows', 'System32')

    // If on Windows and escapePath is outside home and no project covers it
    if (!isInsideOrEqual(escapePath, os.homedir())) {
      expect(() => {
        validatePerimeter(escapePath, state)
      }).toThrow(/Acesso negado/)
    }
  })

  it('allows paths within home perimeter', () => {
    const state = createDefaultState()
    const safePath = path.join(os.homedir(), 'safe-file.txt')
    const result = validatePerimeter(safePath, state)
    expect(result.allowed).toBe(true)
    expect(result.matchedRoot?.isHome).toBe(true)
  })

  it('allows paths within extra authorized project', () => {
    const state = createDefaultState()
    const tempDir = os.tmpdir()
    state.projects.push({
      id: 'proj_temp',
      name: 'TempProject',
      path: tempDir,
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })

    const target = path.join(tempDir, 'subfolder', 'test.txt')
    const result = validatePerimeter(target, state, 'TempProject')
    expect(result.allowed).toBe(true)
    expect(result.matchedRoot?.name).toBe('TempProject')
  })
})

describe('Perimeter Guard — fail closed, canonical roots and normalization', () => {
  it('fails closed when the active project of a thread no longer exists', () => {
    const state = createDefaultState()
    state.activeProjects['thread_orphan'] = 'proj_removed'
    expect(() => resolveTargetRoot(state, undefined, 'thread_orphan')).toThrow(/não existe mais/)
    expect(() => resolveCommandRoot(state, {}, 'thread_orphan')).toThrow(/não existe mais/)
    expect(() =>
      validatePerimeter(path.join(os.homedir(), 'x.txt'), state, undefined, 'thread_orphan')
    ).toThrow(/não existe mais/)
  })

  it('reserves Home aliases as project names and rejects ambiguous duplicates', () => {
    expect(isReservedProjectName('home')).toBe(true)
    expect(isReservedProjectName(' Sem Projeto ')).toBe(true)
    expect(isReservedProjectName('Sem projeto (Home)')).toBe(true)
    expect(isReservedProjectName('Loja')).toBe(false)

    const state = createDefaultState()
    state.projects.push({
      id: 'proj_named_home',
      name: 'Home',
      path: os.tmpdir(),
      addedBy: 'page',
      createdAt: new Date().toISOString()
    })
    expect(resolveTargetRoot(state, 'home').isHome).toBe(true)

    state.projects.push(
      {
        id: 'proj_dup_1',
        name: 'Dup',
        path: os.tmpdir(),
        addedBy: 'page',
        createdAt: new Date().toISOString()
      },
      {
        id: 'proj_dup_2',
        name: 'dup',
        path: os.tmpdir(),
        addedBy: 'page',
        createdAt: new Date().toISOString()
      }
    )
    expect(() => resolveTargetRoot(state, 'Dup')).toThrow(/ambíguo/i)
  })

  it('canonicalizes project roots behind a directory link/junction', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-perim-link-'))
    try {
      const realDir = path.join(root, 'real')
      const linkDir = path.join(root, 'link')
      fs.mkdirSync(realDir)
      try {
        fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        // Creating links may need privileges on some systems.
        return
      }
      const state = createDefaultState()
      state.projects.push({
        id: 'proj_link',
        name: 'Link',
        path: linkDir,
        addedBy: 'page',
        createdAt: new Date().toISOString()
      })
      const projectRoot = getAllAllowedRoots(state).find((entry: any) => entry.id === 'proj_link')
      expect(projectRoot).toBeTruthy()
      expect(projectRoot.canonicalPath.toLowerCase()).toBe(
        resolveCanonicalPath(realDir).toLowerCase()
      )

      const fromReal = validatePerimeter(path.join(realDir, 'file.txt'), state, 'Link')
      expect(fromReal.allowed).toBe(true)
      expect(fromReal.matchedRoot?.id).toBe('proj_link')

      const fromLink = validatePerimeter(path.join(linkDir, 'file.txt'), state, 'Link')
      expect(fromLink.allowed).toBe(true)
      expect(fromLink.matchedRoot?.id).toBe('proj_link')
    } finally {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {}
    }
  })

  it('fails closed for dangling links instead of keeping a lexical path', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-perim-dangling-'))
    try {
      const dangling = path.join(root, 'pending-link')
      const missingTarget = path.join(root, 'missing-target')
      try {
        fs.symlinkSync(missingTarget, dangling, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        return
      }
      expect(() => resolveCanonicalPath(dangling)).toThrow(/segurança|resolver/)
      expect(() => resolveCanonicalPath(path.join(dangling, 'child.txt'))).toThrow(
        /segurança|resolver/
      )
    } finally {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {}
    }
  })

  it('normalizes Windows namespace prefixes, ADS and trailing dots/spaces', () => {
    if (process.platform === 'win32') {
      const plain = normalizePath(path.join(os.tmpdir(), 'momai-norm', 'file.txt'))
      expect(normalizePath('\\\\?\\' + plain)).toBe(plain)
      expect(() =>
        normalizePath(path.join(os.tmpdir(), 'momai-norm', 'file.txt:hidden'))
      ).toThrow(/ADS|inválido/)
      expect(() => normalizePath(path.join(os.tmpdir(), 'momai-norm', 'file.'))).toThrow(
        /ponto ou espaço|inválido/
      )
      expect(() => normalizePath(path.join(os.tmpdir(), 'momai-norm', 'file '))).toThrow(
        /ponto ou espaço|inválido/
      )
    } else {
      const plain = path.resolve(os.tmpdir(), 'momai-norm', 'file.txt')
      expect(normalizePath(plain)).toBe(plain)
    }
  })

  it('expands ~/ to Home and rejects ~user aliases', () => {
    const state = createDefaultState()
    const result = validatePerimeter('~/safe-file.txt', state)
    expect(result.allowed).toBe(true)
    expect(result.fullPath.toLowerCase()).toBe(
      path.join(os.homedir(), 'safe-file.txt').toLowerCase()
    )
    expect(() => validatePerimeter('~root/file.txt', state)).toThrow()
  })
})
