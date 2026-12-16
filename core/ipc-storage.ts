const nodeCrypto = require('node:crypto')

const DEFAULT_TIMEOUT_MS = 30000
const MIN_TIMEOUT_MS = 1
const MAX_TIMEOUT_MS = 300000
const MAX_PENDING_IPC_REQUESTS = 256

interface CodedError extends Error {
  code: string
}

interface IpcResponseMessage {
  type?: unknown
  requestId?: unknown
  result?: unknown
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface CreateIpcCodeStorageOptions {
  send?: (message: unknown) => unknown
  onResponse?: (listener: (message: unknown) => void) => void
  storageDir?: string
  timeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codedError(code: string, message: string): CodedError {
  const err = new Error(message) as CodedError
  err.code = code
  return err
}

function normalizeTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(value)))
}

function _createIpcCodeStorage(options: CreateIpcCodeStorageOptions = {}): any {
  if (!isRecord(options)) {
    throw codedError('storage_invalid_options', 'Opções do IPC storage inválidas.')
  }
  if (typeof options.send !== 'function') {
    throw codedError('storage_invalid_options', 'IPC storage exige uma função send.')
  }
  if (typeof options.onResponse !== 'function') {
    throw codedError('storage_invalid_options', 'IPC storage exige uma função onResponse.')
  }
  const send = options.send
  const onResponse = options.onResponse
  const storageDir = options.storageDir
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs)

  let seq = 0
  const pending = new Map<string, PendingEntry>()

  // Whether the pending request was already settled; keeps late/duplicate
  // responses from touching a reused id or throwing.
  function settle(requestId: string): PendingEntry | null {
    const entry = pending.get(requestId)
    if (!entry) return null
    pending.delete(requestId)
    clearTimeout(entry.timer)
    return entry
  }

  onResponse((msg) => {
    if (!isRecord(msg)) return
    const response = msg as IpcResponseMessage
    if (response.type !== 'storage-response') return
    if (typeof response.requestId !== 'string' || !response.requestId) return
    const entry = pending.get(response.requestId)
    if (!entry) return
    if (!isRecord(response.result) || typeof response.result.ok !== 'boolean') {
      const pendingEntry = settle(response.requestId)
      pendingEntry?.reject(
        codedError('storage_invalid_response', 'Resposta de storage IPC com formato inválido.')
      )
      return
    }
    const settled = settle(response.requestId)
    if (!settled) return
    const result = response.result
    if (result.ok === false) {
      const code =
        typeof result.errorCode === 'string' && result.errorCode.trim()
          ? result.errorCode.trim()
          : 'storage_error'
      const message =
        typeof result.error === 'string' && result.error.trim()
          ? result.error
          : 'storage request failed'
      settled.reject(codedError(code, message))
      return
    }
    settled.resolve(result.value)
  })

  function call(method: string, args: unknown[]): Promise<any> {
    if (pending.size >= MAX_PENDING_IPC_REQUESTS) {
      return Promise.reject(
        codedError('storage_busy', `Limite de requisições IPC de storage pendentes atingido (${method}).`)
      )
    }
    return new Promise((resolve, reject) => {
      const requestId = `code-${process.pid}-${Date.now()}-${seq++}-${nodeCrypto.randomBytes(4).toString('hex')}`
      const timer = setTimeout(() => {
        const entry = settle(requestId)
        if (entry) {
          entry.reject(codedError('storage_timeout', `storage IPC timeout: ${method}`))
        }
      }, timeoutMs)
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        try {
          ;(timer as { unref?: () => void }).unref?.()
        } catch {
          /* unref is best-effort */
        }
      }
      pending.set(requestId, { resolve, reject, timer })
      try {
        send({ type: 'storage-request', requestId, method, args, extensionId: 'momai-code' })
      } catch (err) {
        const entry = settle(requestId)
        if (entry) {
          const message = err instanceof Error ? err.message : String(err)
          entry.reject(codedError('storage_send_failed', `Falha ao enviar storage IPC (${method}): ${message}`))
        }
      }
    })
  }

  const storage = {
    storageDir,
    get: (key: string) => call('storage.get', [key]),
    set: async (key: string, value: unknown, opts?: unknown): Promise<void> => {
      await call('storage.set', opts === undefined ? [key, value] : [key, value, opts])
    },
    delete: (key: string) => call('storage.delete', [key]),
    listKeys: () => call('storage.listKeys', [])
  }

  return { storage }
}

module.exports = {
  createIpcCodeStorage: _createIpcCodeStorage,
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_PENDING_IPC_REQUESTS
}
