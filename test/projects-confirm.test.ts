import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const { executeCodeProjectConfirm, executeCodeProjectCancel } = require('../routes/projects.ts')
const { createDefaultState } = require('../core/storage.ts')
const { normalizePath, resolveCanonicalPath } = require('../core/perimeter.ts')

function canonicalOf(target: string): string {
  return normalizePath(resolveCanonicalPath(target))
}

function managerFor(state: any, options: { failSave?: boolean } = {}) {
  let saveCalls = 0
  let failSave = options.failSave === true
  return {
    load: async () => state,
    save: async () => {
      saveCalls++
      if (failSave) throw new Error('disk full')
    },
    getState: () => state,
    getSaveCalls: () => saveCalls,
    setFailSave: (value: boolean) => {
      failSave = value
    }
  }
}

function projectRecord(id: string, name: string, projectPath: string) {
  return {
    id,
    name,
    path: projectPath,
    addedBy: 'page',
    createdAt: new Date().toISOString()
  }
}

function pendingRecord(id: string, name: string, requestPath: string, expiresInMs = 60000) {
  const now = Date.now()
  return {
    id,
    name,
    path: requestPath,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiresInMs).toISOString()
  }
}

describe('project confirmation route', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-confirm-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {}
  })

  function makeDir(name: string): string {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  it('rejects missing or unknown request ids', async () => {
    const state = createDefaultState()
    const manager = managerFor(state)

    const noId = await executeCodeProjectConfirm({}, manager)
    expect(noId.ok).toBe(false)
    expect(noId.error).toContain('requestId')

    const unknown = await executeCodeProjectConfirm({ requestId: 'req_missing' }, manager)
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toMatch(/expirada ou não encontrada/i)
    expect(manager.getSaveCalls()).toBe(0)
  })

  it('confirms a pending request, stores the canonical path and removes the request', async () => {
    const state = createDefaultState()
    const target = makeDir('confirmed')
    state.pendingRequests = [pendingRecord('req_1', 'Confirmed', target)]
    const manager = managerFor(state)

    const res = await executeCodeProjectConfirm({ requestId: 'req_1' }, manager)
    expect(res.ok).toBe(true)
    expect(res.project).toMatchObject({
      name: 'Confirmed',
      path: canonicalOf(target),
      addedBy: 'chat'
    })
    expect(res.message).toContain('Confirmed')
    expect(state.pendingRequests).toHaveLength(0)
    expect(state.projects).toHaveLength(1)
    expect(manager.getSaveCalls()).toBe(1)

    const again = await executeCodeProjectConfirm({ requestId: 'req_1' }, manager)
    expect(again.ok).toBe(false)
  })

  it('suffixes duplicate names starting at (2)', async () => {
    const state = createDefaultState()
    const existingDir = makeDir('existing')
    const target = makeDir('target')
    state.projects = [projectRecord('p1', 'Proj', canonicalOf(existingDir))]
    state.pendingRequests = [pendingRecord('req_2', 'Proj', target)]
    const manager = managerFor(state)

    const res = await executeCodeProjectConfirm({ requestId: 'req_2' }, manager)
    expect(res.ok).toBe(true)
    expect(res.project.name).toBe('Proj (2)')
    expect(state.projects.map((p: any) => p.name)).toEqual(['Proj', 'Proj (2)'])
  })

  it('deduplicates by canonical path when the folder is already a project', async () => {
    const state = createDefaultState()
    const target = makeDir('already')
    state.projects = [projectRecord('p1', 'Already', canonicalOf(target))]
    state.pendingRequests = [
      pendingRecord('req_3', 'Another Name', `${target}${path.sep}sub${path.sep}..`)
    ]
    const manager = managerFor(state)

    const res = await executeCodeProjectConfirm({ requestId: 'req_3' }, manager)
    expect(res.ok).toBe(true)
    expect(res.alreadyExists).toBe(true)
    expect(res.project.id).toBe('p1')
    expect(state.projects).toHaveLength(1)
    expect(state.pendingRequests).toHaveLength(0)
    expect(manager.getSaveCalls()).toBe(1)
  })

  it('rejects expired or invalid-expiry requests and removes them', async () => {
    const state = createDefaultState()
    const target = makeDir('expired')
    state.pendingRequests = [
      pendingRecord('req_old', 'Old', target, -1000),
      { ...pendingRecord('req_bad', 'Bad', target), expiresAt: 'not-a-date' }
    ]
    const manager = managerFor(state)

    const expired = await executeCodeProjectConfirm({ requestId: 'req_old' }, manager)
    expect(expired.ok).toBe(false)
    expect(expired.error).toMatch(/expirada/i)
    expect(state.pendingRequests.map((r: any) => r.id)).toEqual(['req_bad'])
    expect(state.projects).toHaveLength(0)

    const bad = await executeCodeProjectConfirm({ requestId: 'req_bad' }, manager)
    expect(bad.ok).toBe(false)
    expect(bad.error).toMatch(/expirada/i)
    expect(state.pendingRequests).toHaveLength(0)
    expect(state.projects).toHaveLength(0)
  })

  it('rejects requests whose folder disappeared or is no longer a directory', async () => {
    const state = createDefaultState()
    const disappearing = makeDir('disappearing')
    const file = path.join(root, 'not-a-dir.txt')
    fs.writeFileSync(file, 'x')
    state.pendingRequests = [
      pendingRecord('req_gone', 'Gone', disappearing),
      pendingRecord('req_file', 'File', file)
    ]
    fs.rmSync(disappearing, { recursive: true, force: true })
    const manager = managerFor(state)

    const gone = await executeCodeProjectConfirm({ requestId: 'req_gone' }, manager)
    expect(gone.ok).toBe(false)
    expect(gone.error).toMatch(/não existe/i)
    expect(state.pendingRequests.map((r: any) => r.id)).toEqual(['req_file'])

    const fileRes = await executeCodeProjectConfirm({ requestId: 'req_file' }, manager)
    expect(fileRes.ok).toBe(false)
    expect(fileRes.error).toMatch(/diretório/i)
    expect(state.pendingRequests).toHaveLength(0)
    expect(state.projects).toHaveLength(0)
  })

  it('rejects confirm when the project cap is reached', async () => {
    const state = createDefaultState()
    const target = makeDir('over-cap')
    state.projects = Array.from({ length: 200 }, (_, index) =>
      projectRecord(`p_${index}`, `P${index}`, path.join(root, `p_${index}`))
    )
    state.pendingRequests = [pendingRecord('req_cap', 'Over', target)]
    const manager = managerFor(state)

    const res = await executeCodeProjectConfirm({ requestId: 'req_cap' }, manager)
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/Limite/)
    expect(state.projects).toHaveLength(200)
    expect(state.pendingRequests).toHaveLength(1)
  })

  it('answers ok:false and rolls back when save throws', async () => {
    const state = createDefaultState()
    const target = makeDir('save-fail')
    const request = pendingRecord('req_fail', 'Fail', target)
    state.pendingRequests = [request]
    const manager = managerFor(state, { failSave: true })

    const res = await executeCodeProjectConfirm({ requestId: 'req_fail' }, manager)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('disk full')
    expect(state.projects).toHaveLength(0)
    expect(state.pendingRequests).toHaveLength(1)
    expect(state.pendingRequests[0].id).toBe('req_fail')
  })

  it('cancels idempotently and reports errors', async () => {
    const state = createDefaultState()
    const target = makeDir('cancel')
    state.pendingRequests = [pendingRecord('req_cancel', 'Cancel', target)]
    const manager = managerFor(state)

    const noId = await executeCodeProjectCancel({}, manager)
    expect(noId.ok).toBe(false)

    const first = await executeCodeProjectCancel({ requestId: 'req_cancel' }, manager)
    expect(first.ok).toBe(true)
    expect(first.message).toContain('cancelada')
    expect(state.pendingRequests).toHaveLength(0)
    expect(manager.getSaveCalls()).toBe(1)

    const second = await executeCodeProjectCancel({ requestId: 'req_cancel' }, manager)
    expect(second.ok).toBe(true)
    expect(state.pendingRequests).toHaveLength(0)
    expect(manager.getSaveCalls()).toBe(1)
  })

  it('rolls back cancel when save throws', async () => {
    const state = createDefaultState()
    const target = makeDir('cancel-fail')
    state.pendingRequests = [pendingRecord('req_cancel_fail', 'Cancel', target)]
    const manager = managerFor(state, { failSave: true })

    const res = await executeCodeProjectCancel({ requestId: 'req_cancel_fail' }, manager)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('disk full')
    expect(state.pendingRequests).toHaveLength(1)
    expect(state.pendingRequests[0].id).toBe('req_cancel_fail')
  })

  it('refuses to confirm a pending request pointing at a system directory', async () => {
    const state = createDefaultState()
    const blocked =
      process.platform === 'win32'
        ? 'C:\\Windows'
        : process.platform === 'darwin'
          ? '/System'
          : '/etc'
    state.pendingRequests = [pendingRecord('req_sys', 'Sys', blocked)]
    const manager = managerFor(state)

    const res = await executeCodeProjectConfirm({ requestId: 'req_sys' }, manager)
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/segurança|sistema|raiz/i)
    expect(state.projects).toHaveLength(0)
    expect(state.pendingRequests).toHaveLength(0)
  })
})
