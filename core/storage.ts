const path = require('node:path')
const os = require('node:os')
import type {
  MomAiCodeStorageState,
  ProjectDefinition,
  PendingProjectRequest,
  TerminalRule,
  TerminalRuleAction,
  SingleUseGrant,
  MomAiCodeSettings,
  StorageBridge,
  StorageErrorCode
} from './types.ts'

const STORAGE_KEY = 'momai-code-state'
const CURRENT_VERSION = 4
const PENDING_REQUEST_TTL_MS = 15 * 60 * 1000 // 15 minutos
const SINGLE_USE_GRANT_TTL_MS = 5 * 60 * 1000  // 5 minutos
const MAX_ACTIVE_PROJECT_THREADS = 100
/** Instruction-attachment bookkeeping is pruned after this long. */
const INSTRUCTION_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000
const MAX_INSTRUCTION_ATTACHMENT_KEYS = 200

const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 300000 // 5 minutes (UI exposes seconds up to 300)
const DEFAULT_TIMEOUT_MS = 30000

const MAX_PROJECTS = 200
const MAX_PENDING_REQUESTS = 100
const MAX_SINGLE_USE_GRANTS = 100
const MAX_TERMINAL_RULES = 500
const MAX_RULE_PATTERN_LENGTH = 512
const MAX_ID_LENGTH = 200
const MAX_NAME_LENGTH = 250
const MAX_PATH_LENGTH = 4096

const VALID_RULE_ACTIONS = new Set<TerminalRuleAction>(['allow', 'ask', 'block'])
const VALID_RULE_GROUPS = new Set([
  'delete',
  'disk',
  'git',
  'database',
  'system',
  'publish',
  'infra',
  'custom'
])
const VALID_RULE_SOURCES = new Set(['preset', 'learned', 'user'])
const VALID_SHELLS = new Set(['auto', 'powershell', 'cmd'])

/**
 * Curated protections on top of the engine's built-in baseline (deleting a file
 * or folder asks, wiping everything is blocked, .env reads and remote-exec
 * pipelines ask):
 *
 * - git mutations ask (OpenCode's own guidance: confirm every commit, push,
 *   reset, rebase and any other history rewrite);
 * - publishing and privileged/system actions ask;
 * - container/infra teardown asks;
 * - disk and boot tooling is a hard block (a formatted disk or a broken boot
 *   record is unrecoverable);
 * - database wipes ship disabled by default.
 */
const presetRules: TerminalRule[] = [
    // Git mutations — ask
    { id: 'rule_git_1', pattern: 'git reset*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_2', pattern: 'git clean*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_3', pattern: 'git rebase*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_4', pattern: 'git checkout --*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_5', pattern: 'git checkout .', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_6', pattern: 'git checkout -f*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_7', pattern: 'git switch --discard-changes*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_8', pattern: 'git switch --force*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_9', pattern: 'git restore*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_10', pattern: 'git commit*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_11', pattern: 'git push*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_12', pattern: 'git branch -D*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_13', pattern: 'git stash drop*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_14', pattern: 'git stash clear*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_15', pattern: 'git filter-branch*', action: 'ask', enabled: true, group: 'git', source: 'preset' },
    { id: 'rule_git_16', pattern: 'git filter-repo*', action: 'ask', enabled: true, group: 'git', source: 'preset' },

    // Publishing — ask (irreversible once it leaves the machine)
    { id: 'rule_pub_1', pattern: 'npm publish*', action: 'ask', enabled: true, group: 'publish', source: 'preset' },
    { id: 'rule_pub_2', pattern: 'pnpm publish*', action: 'ask', enabled: true, group: 'publish', source: 'preset' },
    { id: 'rule_pub_3', pattern: 'yarn publish*', action: 'ask', enabled: true, group: 'publish', source: 'preset' },
    { id: 'rule_pub_4', pattern: 'bun publish*', action: 'ask', enabled: true, group: 'publish', source: 'preset' },

    // Privileged / system — ask
    { id: 'rule_sys_1', pattern: 'sudo*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_sys_2', pattern: 'runas*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_sys_3', pattern: 'shutdown*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_sys_4', pattern: 'stop-computer*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_sys_5', pattern: 'restart-computer*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_sys_6', pattern: 'reg delete*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_sys_7', pattern: 'sc delete*', action: 'ask', enabled: true, group: 'system', source: 'preset' },

    // Account, environment and credential inspection — ask (cross-platform)
    { id: 'rule_recon_1', pattern: 'whoami*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_2', pattern: 'id', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_3', pattern: 'id *', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_4', pattern: 'printenv*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_5', pattern: 'env', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_6', pattern: 'env *', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_7', pattern: 'export -p*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_8', pattern: 'get-childitem env:*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_9', pattern: 'gci env:*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_10', pattern: 'dir env:*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_11', pattern: 'ls env:*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_12', pattern: 'net user*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_13', pattern: 'net localgroup*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_14', pattern: 'systeminfo*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_15', pattern: 'cmdkey*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_16', pattern: 'reg query*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_17', pattern: 'security find-*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_18', pattern: 'dscl *', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_19', pattern: 'cat /etc/passwd*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_20', pattern: 'cat /etc/shadow*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_21', pattern: 'getent passwd*', action: 'ask', enabled: true, group: 'system', source: 'preset' },
    { id: 'rule_recon_22', pattern: 'getent shadow*', action: 'ask', enabled: true, group: 'system', source: 'preset' },

    // Containers / infra teardown — ask
    { id: 'rule_infra_1', pattern: 'docker system prune*', action: 'ask', enabled: true, group: 'infra', source: 'preset' },
    { id: 'rule_infra_2', pattern: 'docker volume rm*', action: 'ask', enabled: true, group: 'infra', source: 'preset' },
    { id: 'rule_infra_3', pattern: 'kubectl delete*', action: 'ask', enabled: true, group: 'infra', source: 'preset' },
    { id: 'rule_infra_4', pattern: 'terraform destroy*', action: 'ask', enabled: true, group: 'infra', source: 'preset' },

    // Disk, partitions and boot — hard block
    { id: 'rule_disk_1', pattern: 'format ?:*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_disk_2', pattern: 'mkfs*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_disk_3', pattern: 'diskpart*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_disk_4', pattern: 'dd *of=/dev/*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_disk_5', pattern: 'fdisk*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_disk_6', pattern: 'parted*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_disk_7', pattern: 'gdisk*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_disk_8', pattern: 'diskutil*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_boot_1', pattern: 'bcdedit*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_boot_2', pattern: 'bootrec*', action: 'block', enabled: true, group: 'disk', source: 'preset' },
    { id: 'rule_boot_3', pattern: 'vssadmin delete*', action: 'block', enabled: true, group: 'disk', source: 'preset' },

    // Optional / disabled by default: database
    { id: 'rule_db_1', pattern: 'drop table*', action: 'ask', enabled: false, group: 'database', source: 'preset' },
    { id: 'rule_db_2', pattern: 'truncate table*', action: 'ask', enabled: false, group: 'database', source: 'preset' }
]

const DEFAULT_PRESET_RULES: readonly Readonly<TerminalRule>[] = Object.freeze(
  presetRules.map((rule) => Object.freeze({ ...rule }))
)

const DEFAULT_SETTINGS: Readonly<MomAiCodeSettings> = Object.freeze({
  shell: 'powershell',
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clonePresetRules(): TerminalRule[] {
  return DEFAULT_PRESET_RULES.map((rule) => ({ ...rule }))
}

function createDefaultState(): MomAiCodeStorageState {
  return {
    version: 4,
    projects: [],
    pendingRequests: [],
    activeProjects: {},
    instructionAttachments: {},
    terminalRules: clonePresetRules(),
    singleUseGrants: [],
    settings: { ...DEFAULT_SETTINGS }
  }
}

class StorageError extends Error {
  code: string

  constructor(code: StorageErrorCode | string, message: string, cause?: unknown) {
    super(message)
    this.name = 'StorageError'
    this.code = code
    if (cause !== undefined) {
      ;(this as { cause?: unknown }).cause = cause
    }
  }
}

function toStorageError(err: unknown, fallbackCode: StorageErrorCode, fallbackMessage: string): StorageError {
  if (err instanceof StorageError) return err
  if (isRecord(err) && typeof err.code === 'string' && err.code.trim()) {
    const message =
      typeof err.message === 'string' && err.message.trim() ? err.message : fallbackMessage
    return new StorageError(err.code, message, err)
  }
  const message =
    err instanceof Error && err.message ? err.message : fallbackMessage
  return new StorageError(fallbackCode, message, err)
}

function isStorageBridge(value: unknown): value is StorageBridge {
  return (
    isRecord(value) &&
    typeof (value as { get?: unknown }).get === 'function' &&
    typeof (value as { set?: unknown }).set === 'function'
  )
}

function sanitizeString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return null
  return trimmed
}

function sanitizePathString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (!value.trim() || value.length > MAX_PATH_LENGTH) return null
  return value.trim()
}

function sanitizeIsoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || Number.isNaN(Date.parse(trimmed))) return null
  return trimmed
}

function sanitizeProject(raw: unknown): ProjectDefinition | null {
  if (!isRecord(raw)) return null
  const id = sanitizeString(raw.id, MAX_ID_LENGTH)
  const name = sanitizeString(raw.name, MAX_NAME_LENGTH)
  const projectPath = sanitizePathString(raw.path)
  if (!id || !name || !projectPath) return null
  const addedBy = raw.addedBy === 'chat' ? 'chat' : 'page'
  const createdAt = sanitizeIsoDate(raw.createdAt) || new Date().toISOString()
  const lastUsedAt = sanitizeIsoDate(raw.lastUsedAt)
  return {
    id,
    name,
    path: projectPath,
    addedBy,
    createdAt,
    ...(lastUsedAt ? { lastUsedAt } : {})
  }
}

function sanitizeProjects(raw: unknown): ProjectDefinition[] {
  if (!Array.isArray(raw)) return []
  const result: ProjectDefinition[] = []
  const seenIds = new Set<string>()
  for (const entry of raw) {
    if (result.length >= MAX_PROJECTS) break
    const project = sanitizeProject(entry)
    if (!project || seenIds.has(project.id)) continue
    seenIds.add(project.id)
    result.push(project)
  }
  return result
}

function sanitizePendingRequests(raw: unknown): PendingProjectRequest[] {
  if (!Array.isArray(raw)) return []
  const result: PendingProjectRequest[] = []
  const seenIds = new Set<string>()
  for (const entry of raw) {
    if (result.length >= MAX_PENDING_REQUESTS) break
    if (!isRecord(entry)) continue
    const id = sanitizeString(entry.id, MAX_ID_LENGTH)
    const name = sanitizeString(entry.name, MAX_NAME_LENGTH)
    const projectPath = sanitizePathString(entry.path)
    const createdAt = sanitizeIsoDate(entry.createdAt)
    const expiresAt = sanitizeIsoDate(entry.expiresAt)
    if (!id || !name || !projectPath || !createdAt || !expiresAt) continue
    if (seenIds.has(id)) continue
    seenIds.add(id)
    result.push({ id, name, path: projectPath, createdAt, expiresAt })
  }
  return result
}

function sanitizeSingleUseGrants(raw: unknown): SingleUseGrant[] {
  if (!Array.isArray(raw)) return []
  const result: SingleUseGrant[] = []
  const seenIds = new Set<string>()
  for (const entry of raw) {
    if (result.length >= MAX_SINGLE_USE_GRANTS) break
    if (!isRecord(entry)) continue
    const id = sanitizeString(entry.id, MAX_ID_LENGTH)
    const exactCommand = sanitizeString(entry.exactCommand, MAX_PATH_LENGTH)
    const expiresAt = sanitizeIsoDate(entry.expiresAt)
    if (!id || !exactCommand || !expiresAt || seenIds.has(id)) continue
    seenIds.add(id)
    result.push({ id, exactCommand, expiresAt })
  }
  return result
}

function sanitizeTerminalRules(raw: unknown): TerminalRule[] {
  if (!Array.isArray(raw)) return clonePresetRules()
  const result: TerminalRule[] = []
  const seenIds = new Set<string>()
  for (const entry of raw) {
    if (result.length >= MAX_TERMINAL_RULES) break
    if (!isRecord(entry)) continue
    const id = sanitizeString(entry.id, MAX_ID_LENGTH)
    const pattern = typeof entry.pattern === 'string' ? entry.pattern.trim() : ''
    if (!id || !pattern || pattern.length > MAX_RULE_PATTERN_LENGTH) continue
    if (typeof entry.action !== 'string' || !VALID_RULE_ACTIONS.has(entry.action as TerminalRuleAction)) continue
    if (typeof entry.enabled !== 'boolean') continue
    if (seenIds.has(id)) continue
    const group =
      typeof entry.group === 'string' && VALID_RULE_GROUPS.has(entry.group)
        ? (entry.group as TerminalRule['group'])
        : undefined
    const source =
      typeof entry.source === 'string' && VALID_RULE_SOURCES.has(entry.source)
        ? (entry.source as TerminalRule['source'])
        : undefined
    seenIds.add(id)
    result.push({
      id,
      pattern,
      action: entry.action as TerminalRuleAction,
      enabled: entry.enabled,
      ...(group ? { group } : {}),
      ...(source ? { source } : {})
    })
  }
  return result
}

function sanitizeSettings(raw: unknown): MomAiCodeSettings {
  const record = isRecord(raw) ? raw : {}
  const shell =
    typeof record.shell === 'string' && VALID_SHELLS.has(record.shell)
      ? (record.shell as MomAiCodeSettings['shell'])
      : DEFAULT_SETTINGS.shell
  let defaultTimeoutMs = DEFAULT_SETTINGS.defaultTimeoutMs
  if (typeof record.defaultTimeoutMs === 'number' && Number.isFinite(record.defaultTimeoutMs)) {
    defaultTimeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_TIMEOUT_MS, Math.round(record.defaultTimeoutMs))
    )
  }
  return { shell, defaultTimeoutMs }
}

function sanitizeActiveProjects(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {}
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    const threadId = sanitizeString(key, MAX_ID_LENGTH)
    const projectId = sanitizeString(value, MAX_ID_LENGTH)
    if (!threadId || !projectId) continue
    result[threadId] = projectId
  }
  return result
}

function sanitizeInstructionAttachments(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {}
  const result: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!key || key.length > 400) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
    result[key] = value
  }
  return result
}

/**
 * Brings a stored state up to the current shape.
 *
 * - v1 rules used `block` for "blocked but approvable" (the host asked before
 *   running), which is exactly what `ask` means now.
 * - v3 moved file/folder deletes into the engine baseline (any delete verb
 *   asks), so the old `rule_del_*` presets are dropped.
 * - v4 makes the curated preset set authoritative: presets follow the current
 *   table (patterns and actions), keeping the user's enable/disable toggles,
 *   so new protections actually reach existing installs.
 *
 * The input is sanitized field by field so malformed stored values never poison
 * rule evaluation or the rest of the extension.
 */
function migrateStoredState(raw: unknown): MomAiCodeStorageState {
  if (!isRecord(raw)) {
    throw new StorageError('storage_corrupt', 'Stored state is not an object.')
  }
  const version =
    typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version >= 1
      ? raw.version
      : CURRENT_VERSION
  const state: MomAiCodeStorageState = {
    version: 4,
    projects: sanitizeProjects(raw.projects),
    pendingRequests: sanitizePendingRequests(raw.pendingRequests),
    activeProjects: sanitizeActiveProjects(raw.activeProjects),
    instructionAttachments: sanitizeInstructionAttachments(raw.instructionAttachments),
    terminalRules: sanitizeTerminalRules(raw.terminalRules),
    singleUseGrants: sanitizeSingleUseGrants(raw.singleUseGrants),
    settings: sanitizeSettings(raw.settings)
  }
  const lastChatProjectId = sanitizeString(raw.lastChatProjectId, MAX_ID_LENGTH)
  if (lastChatProjectId) state.lastChatProjectId = lastChatProjectId

  if (version === 1) {
    state.terminalRules = state.terminalRules.map((rule) =>
      rule.action === 'block' ? { ...rule, action: 'ask' } : rule
    )
  }
  if (version < 4) {
    const storedPresets = new Map<string, TerminalRule>(
      state.terminalRules
        .filter((rule) => rule.source === 'preset')
        .map((rule) => [rule.id, rule])
    )
    // A list that was deliberately cleared of presets stays cleared.
    if (storedPresets.size > 0 || !Array.isArray(raw.terminalRules)) {
      const customRules = state.terminalRules.filter((rule) => rule.source !== 'preset')
      state.terminalRules = [
        ...DEFAULT_PRESET_RULES.map((preset) => {
          const stored = storedPresets.get(preset.id)
          return stored ? { ...preset, enabled: stored.enabled } : { ...preset }
        }),
        ...customRules
      ]
    }
  }
  return state
}

function normalizePendingKey(rawPath: string): string {
  const resolved = path.resolve(rawPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function cleanupExpiredState(state: MomAiCodeStorageState): MomAiCodeStorageState {
  const now = Date.now()

  const pendingByPath = new Map<string, PendingProjectRequest>()
  for (const request of state.pendingRequests || []) {
    const exp = new Date(request.expiresAt).getTime()
    if (!Number.isFinite(exp) || exp <= now) continue
    const key = normalizePendingKey(request.path)
    const existing = pendingByPath.get(key)
    if (!existing || new Date(request.expiresAt).getTime() >= new Date(existing.expiresAt).getTime()) {
      pendingByPath.set(key, request)
    }
  }
  const validRequests = Array.from(pendingByPath.values())
    .sort((a, b) => new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime())
    .slice(-MAX_PENDING_REQUESTS)

  const validGrants = (state.singleUseGrants || [])
    .filter((grant) => {
      const exp = new Date(grant.expiresAt).getTime()
      return Number.isFinite(exp) && exp > now
    })
    .slice(-MAX_SINGLE_USE_GRANTS)

  // Prune active projects if exceeding limit
  const activeEntries = Object.entries(state.activeProjects || {})
  let prunedActive = state.activeProjects || {}
  if (activeEntries.length > MAX_ACTIVE_PROJECT_THREADS) {
    prunedActive = Object.fromEntries(activeEntries.slice(-MAX_ACTIVE_PROJECT_THREADS))
  }

  // Drop stale AGENTS.md attachment records, future timestamps (which would
  // suppress re-attachment indefinitely) and keep the most recent ones.
  const attachmentEntries = Object.entries(state.instructionAttachments || {})
    .map(([key, value]) => {
      const at = Number(value)
      if (!Number.isFinite(at) || at <= 0 || at > now) return null
      if (now - at >= INSTRUCTION_ATTACHMENT_TTL_MS) return null
      return [key, at] as [string, number]
    })
    .filter((entry): entry is [string, number] => entry !== null)
    .sort((a, b) => a[1] - b[1])
    .slice(-MAX_INSTRUCTION_ATTACHMENT_KEYS)

  const cleaned: MomAiCodeStorageState = {
    ...state,
    projects: state.projects || [],
    pendingRequests: validRequests,
    singleUseGrants: validGrants,
    activeProjects: prunedActive,
    instructionAttachments: Object.fromEntries(attachmentEntries)
  }
  if (!state.lastChatProjectId) delete cleaned.lastChatProjectId
  return cleaned
}

function cloneState(state: MomAiCodeStorageState): MomAiCodeStorageState {
  return JSON.parse(JSON.stringify(state)) as MomAiCodeStorageState
}

let fallbackWarningLogged = false

/**
 * Resolves the extension's private storage directory. Prefers the host-provided
 * directories; the temp fallback is user-scoped and logs a warning once so it
 * is never silent.
 */
function resolveExtensionStorageDir(extensionId: string = 'momai-code'): string {
  const explicit = process.env.MOMAI_EXTENSION_STORAGE_DIR
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(explicit.trim())
  }
  const dataDir = process.env.MOMAI_DATA_DIR
  if (typeof dataDir === 'string' && dataDir.trim()) {
    return path.join(path.resolve(dataDir.trim()), 'extensions', extensionId)
  }
  if (!fallbackWarningLogged) {
    fallbackWarningLogged = true
    console.warn(
      '[momai-code] MOMAI_EXTENSION_STORAGE_DIR/MOMAI_DATA_DIR ausentes; usando fallback privado em temp.'
    )
  }
  let userSegment = 'user'
  try {
    userSegment = String(os.userInfo().username || 'user').replace(/[^a-zA-Z0-9._-]/g, '_')
  } catch {
    userSegment = String(process.env.USERNAME || process.env.USER || 'user').replace(/[^a-zA-Z0-9._-]/g, '_')
  }
  return path.join(os.tmpdir(), `${extensionId}-${userSegment || 'user'}`)
}

class CodeStateManager {
  private inMemoryState: MomAiCodeStorageState = createDefaultState()
  private storageBridge?: StorageBridge
  private lastLoadedAt: number = 0
  private loadStatus: 'unloaded' | 'loaded' | 'failed' | 'blocked' = 'unloaded'
  private loadError?: StorageError
  private queue: Promise<unknown> = Promise.resolve()
  private static readonly CACHE_TTL_MS = 3000

  constructor(storageBridge?: StorageBridge) {
    if (storageBridge !== undefined) {
      if (!isStorageBridge(storageBridge)) {
        throw new StorageError('storage_invalid_bridge', 'Storage bridge must expose get/set functions.')
      }
      this.storageBridge = storageBridge
    }
  }

  setBridge(storageBridge: StorageBridge): void {
    if (!isStorageBridge(storageBridge)) {
      throw new StorageError('storage_invalid_bridge', 'Storage bridge must expose get/set functions.')
    }
    if (this.isSameBridge(storageBridge)) return
    this.storageBridge = storageBridge
    this.lastLoadedAt = 0
    this.loadStatus = 'unloaded'
    this.loadError = undefined
  }

  private isSameBridge(bridge: StorageBridge): boolean {
    if (!this.storageBridge) return false
    if (this.storageBridge === bridge) return true
    return this.storageBridge.get === bridge.get && this.storageBridge.set === bridge.set
  }

  private enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  load(forceRefresh?: boolean): Promise<MomAiCodeStorageState> {
    return this.enqueue(() => this.loadLocked(forceRefresh === true))
  }

  async loadLocked(forceRefresh: boolean): Promise<MomAiCodeStorageState> {
    const now = Date.now()
    if (
      !forceRefresh &&
      this.lastLoadedAt > 0 &&
      this.loadStatus === 'loaded' &&
      now - this.lastLoadedAt < CodeStateManager.CACHE_TTL_MS
    ) {
      this.inMemoryState = cleanupExpiredState(this.inMemoryState)
      return cloneState(this.inMemoryState)
    }

    if (!this.storageBridge) {
      this.inMemoryState = cleanupExpiredState(this.inMemoryState)
      this.lastLoadedAt = now
      this.loadStatus = 'loaded'
      this.loadError = undefined
      return cloneState(this.inMemoryState)
    }

    try {
      const raw = await this.storageBridge.get(STORAGE_KEY)
      if (raw === undefined || raw === null) {
        this.inMemoryState = cleanupExpiredState(createDefaultState())
        this.lastLoadedAt = now
        this.loadStatus = 'loaded'
        this.loadError = undefined
        return cloneState(this.inMemoryState)
      }
      if (!isRecord(raw)) {
        throw new StorageError('storage_corrupt', 'Stored state is not an object.')
      }
      const version = raw.version
      if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
        throw new StorageError('storage_corrupt', 'Stored state has an invalid version.')
      }
      if (version > CURRENT_VERSION) {
        throw new StorageError(
          'storage_future_version',
          `Stored state version ${version} is newer than supported version ${CURRENT_VERSION}; refusing to overwrite it.`
        )
      }
      const migrated = cleanupExpiredState(migrateStoredState(raw))
      this.inMemoryState = migrated
      this.lastLoadedAt = now
      this.loadStatus = 'loaded'
      this.loadError = undefined
      return cloneState(this.inMemoryState)
    } catch (err) {
      const error = toStorageError(err, 'storage_read_failed', 'Failed to read extension storage.')
      this.lastLoadedAt = 0
      this.loadError = error
      this.loadStatus = error.code === 'storage_future_version' ? 'blocked' : 'failed'
      throw error
    }
  }

  save(state: MomAiCodeStorageState): Promise<void> {
    return this.enqueue(() => this.saveLocked(state))
  }

  async saveLocked(state: MomAiCodeStorageState): Promise<void> {
    if (this.storageBridge) {
      if (this.loadStatus === 'blocked') {
        throw (
          this.loadError ||
          new StorageError('storage_write_blocked', 'Saving is blocked because stored state is incompatible.')
        )
      }
      if (this.loadStatus === 'failed') {
        throw new StorageError(
          'storage_write_blocked',
          'Saving is blocked because the previous read failed; stored state is unknown.',
          this.loadError
        )
      }
      if (this.loadStatus !== 'loaded') {
        throw new StorageError(
          'storage_not_loaded',
          'Storage must be loaded successfully before saving.'
        )
      }
    }

    const cleaned = cleanupExpiredState(migrateStoredState(state))
    if (this.storageBridge) {
      try {
        await this.storageBridge.set(STORAGE_KEY, cleaned)
      } catch (err) {
        throw toStorageError(err, 'storage_write_failed', 'Failed to write extension storage.')
      }
    }
    this.inMemoryState = cleaned
    this.lastLoadedAt = Date.now()
    this.loadStatus = 'loaded'
    this.loadError = undefined
  }

  mutate<T>(mutator: (draft: MomAiCodeStorageState) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const draft = await this.loadLocked(false)
      const result = await mutator(draft)
      await this.saveLocked(draft)
      return result
    })
  }

  getState(): MomAiCodeStorageState {
    return this.inMemoryState
  }
}

module.exports = {
  STORAGE_KEY,
  CURRENT_VERSION,
  PENDING_REQUEST_TTL_MS,
  SINGLE_USE_GRANT_TTL_MS,
  MAX_ACTIVE_PROJECT_THREADS,
  MAX_PROJECTS,
  MAX_PENDING_REQUESTS,
  MAX_TERMINAL_RULES,
  MAX_RULE_PATTERN_LENGTH,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  INSTRUCTION_ATTACHMENT_TTL_MS,
  DEFAULT_PRESET_RULES,
  DEFAULT_SETTINGS,
  StorageError,
  createDefaultState,
  cleanupExpiredState,
  migrateStoredState,
  resolveExtensionStorageDir,
  CodeStateManager
}
