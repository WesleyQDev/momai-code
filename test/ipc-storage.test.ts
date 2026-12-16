import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  createIpcCodeStorage,
  MAX_TIMEOUT_MS,
  MAX_PENDING_IPC_REQUESTS
} = require('../core/ipc-storage.ts')

function createHarness(options: { timeoutMs?: number; sendImpl?: (msg: any) => void } = {}) {
  const sent: any[] = []
  let listener: ((msg: any) => void) | null = null
  const bridge = createIpcCodeStorage({
    send: (msg: any) => {
      sent.push(msg)
      if (options.sendImpl) options.sendImpl(msg)
    },
    onResponse: (fn: (msg: any) => void) => {
      listener = fn
    },
    storageDir: 'C:/tmp/store',
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
  })
  return {
    storage: bridge.storage,
    sent,
    respond: (msg: any) => listener?.(msg)
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('IPC storage bridge', () => {
  it('sends a storage-request and resolves the response value', async () => {
    const harness = createHarness()
    const pending = harness.storage.get('state-key')

    expect(harness.sent).toHaveLength(1)
    const request = harness.sent[0]
    expect(request).toMatchObject({
      type: 'storage-request',
      method: 'storage.get',
      args: ['state-key'],
      extensionId: 'momai-code'
    })
    expect(typeof request.requestId).toBe('string')
    expect(request.requestId.length).toBeGreaterThan(10)

    harness.respond({
      type: 'storage-response',
      requestId: request.requestId,
      result: { ok: true, value: { version: 4 } }
    })
    await expect(pending).resolves.toEqual({ version: 4 })
  })

  it('set with and without options and exposes storageDir', async () => {
    const harness = createHarness()
    expect(harness.storage.storageDir).toBe('C:/tmp/store')

    const first = harness.storage.set('k', { a: 1 })
    expect(harness.sent[0]).toMatchObject({ method: 'storage.set', args: ['k', { a: 1 }] })
    harness.respond({
      type: 'storage-response',
      requestId: harness.sent[0].requestId,
      result: { ok: true, value: null }
    })
    await expect(first).resolves.toBeUndefined()

    const second = harness.storage.set('k', { a: 2 }, { ttlMs: 1000 })
    expect(harness.sent[1]).toMatchObject({
      method: 'storage.set',
      args: ['k', { a: 2 }, { ttlMs: 1000 }]
    })
    harness.respond({
      type: 'storage-response',
      requestId: harness.sent[1].requestId,
      result: { ok: true, value: null }
    })
    await expect(second).resolves.toBeUndefined()
  })

  it('routes delete and listKeys through the IPC method names', async () => {
    const harness = createHarness()
    const del = harness.storage.delete('k')
    expect(harness.sent[0]).toMatchObject({ method: 'storage.delete', args: ['k'] })
    harness.respond({
      type: 'storage-response',
      requestId: harness.sent[0].requestId,
      result: { ok: true, value: true }
    })
    await expect(del).resolves.toBe(true)

    const keys = harness.storage.listKeys()
    expect(harness.sent[1]).toMatchObject({ method: 'storage.listKeys', args: [] })
    harness.respond({
      type: 'storage-response',
      requestId: harness.sent[1].requestId,
      result: { ok: true, value: ['a'] }
    })
    await expect(keys).resolves.toEqual(['a'])
  })

  it('rejects with the host errorCode and message when result.ok is false', async () => {
    const harness = createHarness()
    const pending = harness.storage.set('k', { value: 1 })
    harness.respond({
      type: 'storage-response',
      requestId: harness.sent[0].requestId,
      result: { ok: false, errorCode: 'quota_exceeded', error: 'storage full' }
    })
    await expect(pending).rejects.toMatchObject({
      code: 'quota_exceeded',
      message: 'storage full'
    })

    const second = harness.storage.get('k')
    harness.respond({
      type: 'storage-response',
      requestId: harness.sent[1].requestId,
      result: { ok: false, error: 'generic failure' }
    })
    await expect(second).rejects.toMatchObject({
      code: 'storage_error',
      message: 'generic failure'
    })
  })

  it('times out with a coded error and ignores a late response', async () => {
    vi.useFakeTimers()
    const harness = createHarness({ timeoutMs: 50 })
    const pending = harness.storage.get('k')
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'storage_timeout',
      message: expect.stringContaining('storage.get')
    })
    vi.advanceTimersByTime(50)
    await assertion

    // Late response after timeout must be ignored (no throw, no state change).
    expect(() =>
      harness.respond({
        type: 'storage-response',
        requestId: harness.sent[0].requestId,
        result: { ok: true, value: 'late' }
      })
    ).not.toThrow()
  })

  it('clamps configured timeout to the maximum ceiling', async () => {
    vi.useFakeTimers()
    const harness = createHarness({ timeoutMs: MAX_TIMEOUT_MS + 10_000_000 })
    const pending = harness.storage.get('k')
    const assertion = expect(pending).rejects.toMatchObject({ code: 'storage_timeout' })
    vi.advanceTimersByTime(MAX_TIMEOUT_MS - 1)
    let settled = false
    pending.catch(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    vi.advanceTimersByTime(1)
    await assertion
  })

  it('rejects synchronously failing send with a coded error and clears pending', async () => {
    const harness = createHarness({
      sendImpl: () => {
        throw new Error('channel closed')
      }
    })
    await expect(harness.storage.get('k')).rejects.toMatchObject({
      code: 'storage_send_failed',
      message: expect.stringContaining('channel closed')
    })
  })

  it('rejects malformed responses and ignores unrelated or duplicate responses', async () => {
    const harness = createHarness()
    const pending = harness.storage.get('k')
    const requestId = harness.sent[0].requestId

    // Unrelated/malformed envelopes are ignored.
    expect(() => harness.respond(null)).not.toThrow()
    expect(() => harness.respond({ type: 'other', requestId })).not.toThrow()
    expect(() => harness.respond({ type: 'storage-response' })).not.toThrow()

    // A response with a non-object result fails the pending call.
    harness.respond({ type: 'storage-response', requestId, result: { value: 1 } })
    await expect(pending).rejects.toMatchObject({ code: 'storage_invalid_response' })

    // Duplicate response for the same id is ignored.
    expect(() =>
      harness.respond({ type: 'storage-response', requestId, result: { ok: true, value: 2 } })
    ).not.toThrow()
  })

  it('rejects new requests with storage_busy when the pending queue is full', async () => {
    const harness = createHarness({ timeoutMs: 5000 })
    const pending: Array<Promise<any>> = []
    for (let i = 0; i < MAX_PENDING_IPC_REQUESTS; i++) {
      pending.push(harness.storage.get('k' + i))
    }
    await expect(harness.storage.get('overflow')).rejects.toMatchObject({
      code: 'storage_busy'
    })
    for (const request of harness.sent) {
      harness.respond({
        type: 'storage-response',
        requestId: request.requestId,
        result: { ok: true, value: null }
      })
    }
    await Promise.all(pending)
  })

  it('validates constructor options', () => {
    expect(() => createIpcCodeStorage(null)).toThrowError(
      expect.objectContaining({ code: 'storage_invalid_options' })
    )
    expect(() =>
      createIpcCodeStorage({ onResponse: () => {} })
    ).toThrowError(expect.objectContaining({ code: 'storage_invalid_options' }))
    expect(() =>
      createIpcCodeStorage({ send: () => {} })
    ).toThrowError(expect.objectContaining({ code: 'storage_invalid_options' }))
  })
})
