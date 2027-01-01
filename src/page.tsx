import React, { useState, useEffect, useCallback, useRef } from 'react'
import { getSDK, type MomAISDK, type SDKResponse } from 'momai:sdk'
import { useI18n, type StringKey } from './hooks/useI18n.ts'
import {
  EXTENSION_ID,
  extensionRoute,
  selectDirectorySafely
} from './registry-bridge.ts'

const SETTINGS_ROUTE = extensionRoute('/settings')
const TOOL_PERMISSIONS_ROUTE = '/chat/tool-permissions'

/**
 * Host API base URL, resolved from the same bridge the host SDK uses.
 * Falls back to a relative path so the web build (served by the backend)
 * keeps working when `window.api` is unavailable.
 */
function getApiBase(): string {
  if (typeof window !== 'undefined') {
    const fromHost = window.api?.getApiBaseUrl?.() ?? window.momaiAPI?.getApiBaseUrl?.()
    if (fromHost) return String(fromHost).replace(/\/+$/, '')
  }
  return ''
}

/** Packaged `app_icon` artwork served by the host (public extension asset route). */
const APP_ICON_URL = `${getApiBase()}/extensions/${EXTENSION_ID}/asset/app.png`

/** Rotating usage tips shown under the hero title. */
const TIP_KEYS = [
  'overview.tip1',
  'overview.tip2',
  'overview.tip3',
  'overview.tip4',
  'overview.tip5',
  'overview.tip6',
  'overview.tip7',
  'overview.tip8',
  'overview.tip9',
  'overview.tip10'
] as const satisfies readonly StringKey[]
const TIP_INTERVAL_MS = 7000
const STATUS_TIMEOUT_MS = 3000
export const MIN_TIMEOUT_SECONDS = 5
export const MAX_TIMEOUT_SECONDS = 300
const DEFAULT_TIMEOUT_SECONDS = 30

/** Fisher-Yates shuffle so the first tip and every following one are random. */
function shuffledTipKeys(): StringKey[] {
  const keys: StringKey[] = [...TIP_KEYS]
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[keys[i], keys[j]] = [keys[j], keys[i]]
  }
  return keys
}

export interface Project {
  id: string
  name: string
  path: string
  addedBy: 'page' | 'chat'
  lastUsedAt?: string
}

export type TerminalRuleAction = 'allow' | 'ask' | 'block'

export interface TerminalRule {
  id: string
  pattern: string
  action: TerminalRuleAction
  enabled: boolean
  source?: string
}

export type ShellKind = 'auto' | 'powershell' | 'cmd' | 'bash' | 'sh'

export interface CodeSettings {
  shell: ShellKind
  defaultTimeoutMs: number
}

const INITIAL_SETTINGS: CodeSettings = {
  shell: 'powershell',
  defaultTimeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000
}

interface SettingsData {
  ok?: boolean
  error?: string
  message?: string
  canceled?: boolean
  home?: { path?: string }
  projects?: Project[]
  terminalRules?: TerminalRule[]
  settings?: unknown
}

interface GrantsData {
  grants?: HostGrant[]
}

/** "Allow always" decisions are stored by the app, keyed by tool + scope. */
interface HostGrant {
  extensionId: string
  tool: string
  ruleId: string | null
  createdAt: string
}

export type SettingsClient = Pick<MomAISDK, 'api'>

export const RULE_ACTION_CYCLE: readonly TerminalRuleAction[] = ['ask', 'allow', 'block']

export function nextRuleAction(action: TerminalRuleAction): TerminalRuleAction {
  const index = RULE_ACTION_CYCLE.indexOf(action)
  return RULE_ACTION_CYCLE[(index + 1) % RULE_ACTION_CYCLE.length]
}

export function swapRuleOrder(
  rules: TerminalRule[],
  index: number,
  direction: 'up' | 'down'
): TerminalRule[] | null {
  const targetIndex = direction === 'up' ? index - 1 : index + 1
  if (index < 0 || index >= rules.length || targetIndex < 0 || targetIndex >= rules.length) {
    return null
  }
  const updated = [...rules]
  const temp = updated[index]
  updated[index] = updated[targetIndex]
  updated[targetIndex] = temp
  return updated
}

export function clampTimeoutSeconds(
  raw: string | number,
  fallbackSeconds: number = DEFAULT_TIMEOUT_SECONDS
): number {
  const fallback = Number.isFinite(fallbackSeconds) ? fallbackSeconds : DEFAULT_TIMEOUT_SECONDS
  let parsed: number
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    parsed = trimmed === '' ? fallback : Number(trimmed)
  } else {
    parsed = raw
  }
  const value = Number.isFinite(parsed) ? parsed : fallback
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(value)))
}

export function normalizeSettings(raw: unknown): CodeSettings {
  const input =
    raw && typeof raw === 'object'
      ? (raw as { shell?: unknown; defaultTimeoutMs?: unknown })
      : {}
  const shell: ShellKind =
    input.shell === 'auto' || input.shell === 'powershell' || input.shell === 'cmd'
      ? input.shell
      : 'powershell'
  const rawMs =
    typeof input.defaultTimeoutMs === 'number' && Number.isFinite(input.defaultTimeoutMs)
      ? input.defaultTimeoutMs
      : DEFAULT_TIMEOUT_SECONDS * 1000
  return {
    shell,
    defaultTimeoutMs: clampTimeoutSeconds(rawMs / 1000) * 1000
  }
}

export function shellLabelKey(shell: ShellKind): StringKey {
  if (shell === 'auto') return 'settings.shellAutoShort'
  if (shell === 'cmd') return 'settings.shellCmdShort'
  return 'settings.shellPowershellShort'
}

export type PluralBase =
  | 'projects.activeProjects'
  | 'rules.activeRules'
  | 'rules.askedRules'
  | 'rules.blockedRules'

export function pluralCountKey(base: PluralBase, count: number): StringKey {
  return (count === 1 ? `${base}.one` : `${base}.other`) as StringKey
}

export function errorMessage(res: { error?: string } | null | undefined, fallback: string): string {
  const message = typeof res?.error === 'string' ? res.error.trim() : ''
  return message || fallback
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message.trim()
  if (typeof err === 'string') return err.trim()
  return ''
}

export async function fetchSettingsData(client: SettingsClient): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, { action: 'get' })
}

export async function fetchGrants(
  client: SettingsClient,
  bustCache = false
): Promise<SDKResponse<GrantsData>> {
  return client.api.get<GrantsData>(
    TOOL_PERMISSIONS_ROUTE,
    bustCache ? { _: Date.now() } : undefined
  )
}

export async function revokeGrantRequest(
  client: SettingsClient,
  grant: HostGrant
): Promise<SDKResponse<{ ok?: boolean }>> {
  const params = new URLSearchParams({ extension_id: grant.extensionId, tool: grant.tool })
  if (grant.ruleId) params.set('rule_id', grant.ruleId)
  return client.api.delete<{ ok?: boolean }>(`${TOOL_PERMISSIONS_ROUTE}?${params.toString()}`)
}

export async function addProjectRequest(
  client: SettingsClient,
  path: string,
  threadId?: string
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, {
    action: 'add_project',
    path,
    ...(threadId ? { threadId } : {})
  })
}

export async function pickProjectRequest(
  client: SettingsClient,
  threadId?: string
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, {
    action: 'pick_project',
    ...(threadId ? { threadId } : {})
  })
}

export async function removeProjectRequest(
  client: SettingsClient,
  id: string
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, { action: 'remove_project', id })
}

export async function toggleRuleRequest(
  client: SettingsClient,
  id: string
): Promise<SDKResponse<{ enabled?: boolean } & SettingsData>> {
  return client.api.post<{ enabled?: boolean } & SettingsData>(SETTINGS_ROUTE, {
    action: 'toggle_rule',
    id
  })
}

export async function addRuleRequest(
  client: SettingsClient,
  pattern: string,
  ruleAction: TerminalRuleAction
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, {
    action: 'add_rule',
    pattern,
    ruleAction
  })
}

export async function updateRuleActionRequest(
  client: SettingsClient,
  id: string,
  ruleAction: TerminalRuleAction
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, {
    action: 'update_rule',
    id,
    ruleAction
  })
}

export async function cycleRuleRequest(
  client: SettingsClient,
  rule: TerminalRule
): Promise<{ next: TerminalRuleAction; res: SDKResponse<SettingsData> }> {
  const next = nextRuleAction(rule.action)
  const res = await updateRuleActionRequest(client, rule.id, next)
  return { next, res }
}

export async function removeRuleRequest(
  client: SettingsClient,
  id: string
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, { action: 'remove_rule', id })
}

export async function requestReorderRules(
  client: SettingsClient,
  rules: TerminalRule[]
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, { action: 'reorder_rules', rules })
}

export async function restorePresetsRequest(
  client: SettingsClient
): Promise<SDKResponse<SettingsData>> {
  return client.api.post<SettingsData>(SETTINGS_ROUTE, { action: 'restore_presets' })
}

export async function saveSettingsRequest(
  client: SettingsClient,
  settings: CodeSettings
): Promise<SDKResponse<SettingsData>> {
  const seconds = clampTimeoutSeconds(settings.defaultTimeoutMs / 1000)
  return client.api.post<SettingsData>(SETTINGS_ROUTE, {
    action: 'update_settings',
    shell: settings.shell,
    defaultTimeoutMs: seconds * 1000
  })
}

export default function MomAiCodePage() {
  const { t, locale } = useI18n()
  const [view, setView] = useState<'main' | 'rules' | 'projects' | 'environment'>('main')
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [homePath, setHomePath] = useState('')
  const [projects, setProjects] = useState<Project[]>([])
  const [terminalRules, setTerminalRules] = useState<TerminalRule[]>([])
  const [grants, setGrants] = useState<HostGrant[]>([])
  const [grantsLoadFailed, setGrantsLoadFailed] = useState(false)
  const [settings, setSettings] = useState<CodeSettings>(INITIAL_SETTINGS)
  const [timeoutInput, setTimeoutInput] = useState(String(DEFAULT_TIMEOUT_SECONDS))

  // Project state
  const [projectError, setProjectError] = useState<string | null>(null)
  const [isSubmittingProj, setIsSubmittingProj] = useState(false)
  const [showManualInput, setShowManualInput] = useState(false)
  const [manualPath, setManualPath] = useState('')

  // Add Rule Form State
  const [newRulePattern, setNewRulePattern] = useState('')
  const [newRuleAction, setNewRuleAction] = useState<TerminalRuleAction>('ask')

  // Feedback State
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  // Hero tips rotation (random order, random first tip)
  const [tipOrder] = useState<StringKey[]>(shuffledTipKeys)
  const [tipIndex, setTipIndex] = useState(0)

  // Hero artwork fallback when app.png is missing
  const [appIconFailed, setAppIconFailed] = useState(false)

  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadSeqRef = useRef(0)
  const grantsSeqRef = useRef(0)

  const showStatus = useCallback((msg: string) => {
    setStatusMsg(msg)
    if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current)
    statusTimerRef.current = setTimeout(() => {
      statusTimerRef.current = null
      setStatusMsg(null)
    }, STATUS_TIMEOUT_MS)
  }, [])

  useEffect(() => {
    const id = setInterval(() => setTipIndex((i) => (i + 1) % tipOrder.length), TIP_INTERVAL_MS)
    return () => clearInterval(id)
  }, [tipOrder])

  useEffect(() => {
    return () => {
      if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current)
      loadSeqRef.current += 1
      grantsSeqRef.current += 1
    }
  }, [])

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoadFailed(false)
    try {
      const sdk = getSDK()
      const res = await fetchSettingsData(sdk)
      if (seq !== loadSeqRef.current) return
      if (!res.ok || !res.data) {
        setLoadFailed(true)
        return
      }
      const data = res.data
      setHomePath(data.home?.path || '')
      setProjects(Array.isArray(data.projects) ? data.projects : [])
      setTerminalRules(Array.isArray(data.terminalRules) ? data.terminalRules : [])
      const nextSettings = normalizeSettings(data.settings)
      setSettings(nextSettings)
      setTimeoutInput(String(Math.round(nextSettings.defaultTimeoutMs / 1000)))
    } catch {
      if (seq === loadSeqRef.current) setLoadFailed(true)
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadData()
  }, [loadData])

  // "Allow always" grants live in the host permission store; list the ones
  // that belong to this extension so the user can see and revoke them.
  const loadGrants = useCallback(async (bustCache = false) => {
    const seq = ++grantsSeqRef.current
    setGrantsLoadFailed(false)
    try {
      const sdk = getSDK()
      const res = await fetchGrants(sdk, bustCache)
      if (seq !== grantsSeqRef.current) return
      if (!res.ok) {
        setGrantsLoadFailed(true)
        return
      }
      const all = Array.isArray(res.data?.grants) ? res.data.grants : []
      setGrants(all.filter((grant) => grant?.extensionId === EXTENSION_ID))
    } catch {
      if (seq === grantsSeqRef.current) setGrantsLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    void loadGrants()
  }, [loadGrants])

  useEffect(() => {
    if (view === 'rules') void loadGrants(true)
  }, [view, loadGrants])

  const grantScopeLabel = (grant: HostGrant): string => {
    const ruleId = grant.ruleId || ''
    if (ruleId.startsWith('delete:')) return t('grants.scopeDelete')
    if (ruleId === 'read:env') return t('grants.scopeEnv')
    if (ruleId === 'remote-exec') return t('grants.scopeRemote')
    const rule = terminalRules.find((candidate) => candidate.id === ruleId)
    if (rule) return `${t('grants.scopeRule')} '${rule.pattern}'`
    return t('grants.scopeTool')
  }

  const handleRevokeGrant = async (grant: HostGrant) => {
    setActionError(null)
    try {
      const sdk = getSDK()
      const res = await revokeGrantRequest(sdk, grant)
      if (res.ok) {
        showStatus(t('grants.revoked'))
        await loadGrants(true)
      } else {
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  // Open native file explorer dialog (uses SDK dialog when available, falls back to extension backend)
  const handleOpenFolderPicker = async () => {
    setIsSubmittingProj(true)
    setProjectError(null)
    setActionError(null)

    try {
      const sdk = getSDK()
      const pick = await selectDirectorySafely(sdk.dialog, {
        title: t('projects.dialogTitle')
      })
      if (pick.status === 'canceled') return

      if (pick.status === 'picked') {
        const res = await addProjectRequest(sdk, pick.path)
        if (res.ok) {
          showStatus(res.data?.message || t('projects.added'))
          await loadData()
        } else {
          setProjectError(errorMessage(res, t('projects.errAdd')))
        }
        return
      }

      // Seamless fallback: extension backend opens modern Windows IFileOpenDialog.
      const res = await pickProjectRequest(sdk)
      if (res.ok) {
        if (res.data?.canceled) return
        showStatus(res.data?.message || t('projects.added'))
        await loadData()
      } else {
        setProjectError(errorMessage(res, t('projects.errPick')))
      }
    } catch (err) {
      setProjectError(errorText(err) || t('common.commError'))
    } finally {
      setIsSubmittingProj(false)
    }
  }

  // Handle manual path submission
  const handleAddManualProject = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!manualPath.trim()) return

    setIsSubmittingProj(true)
    setProjectError(null)
    setActionError(null)

    try {
      const sdk = getSDK()
      const res = await addProjectRequest(sdk, manualPath.trim())
      if (res.ok) {
        setManualPath('')
        setShowManualInput(false)
        showStatus(res.data?.message || t('projects.added'))
        await loadData()
      } else {
        setProjectError(errorMessage(res, t('projects.errAdd')))
      }
    } catch (err) {
      setProjectError(errorText(err) || t('common.commError'))
    } finally {
      setIsSubmittingProj(false)
    }
  }

  // Remove project
  const handleRemoveProject = async (id: string) => {
    setProjectError(null)
    setActionError(null)
    try {
      const sdk = getSDK()
      const res = await removeProjectRequest(sdk, id)
      if (res.ok) {
        showStatus(res.data?.message || t('projects.removed'))
        await loadData()
      } else {
        setProjectError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setProjectError(errorText(err) || t('common.actionError'))
    }
  }

  // Toggle rule
  const handleToggleRule = async (id: string) => {
    setActionError(null)
    try {
      const sdk = getSDK()
      const res = await toggleRuleRequest(sdk, id)
      if (res.ok) {
        const serverEnabled = typeof res.data?.enabled === 'boolean' ? res.data.enabled : null
        setTerminalRules((prev) =>
          prev.map((r) =>
            r.id === id ? { ...r, enabled: serverEnabled ?? !r.enabled } : r
          )
        )
      } else {
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  // Cycle the rule action in place: Perguntar -> Permitir -> Bloquear -> Perguntar
  const handleCycleRuleAction = async (rule: TerminalRule) => {
    setActionError(null)
    try {
      const sdk = getSDK()
      const { next, res } = await cycleRuleRequest(sdk, rule)
      if (res.ok) {
        setTerminalRules((prev) =>
          prev.map((r) => (r.id === rule.id ? { ...r, action: next } : r))
        )
      } else {
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  // Add Rule
  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newRulePattern.trim()) return
    setActionError(null)

    try {
      const sdk = getSDK()
      const res = await addRuleRequest(sdk, newRulePattern.trim(), newRuleAction)
      if (res.ok) {
        setNewRulePattern('')
        showStatus(t('rules.added'))
        await loadData()
      } else {
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  // Remove rule
  const handleRemoveRule = async (id: string) => {
    setActionError(null)
    try {
      const sdk = getSDK()
      const res = await removeRuleRequest(sdk, id)
      if (res.ok) {
        await loadData()
      } else {
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  // Reorder rule up/down with rollback on failure
  const handleMoveRule = async (index: number, direction: 'up' | 'down') => {
    const updated = swapRuleOrder(terminalRules, index, direction)
    if (!updated) return

    const previous = terminalRules
    setTerminalRules(updated)
    setActionError(null)
    try {
      const sdk = getSDK()
      const res = await requestReorderRules(sdk, updated)
      if (!res.ok) {
        setTerminalRules(previous)
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setTerminalRules(previous)
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  // Restore presets
  const handleRestorePresets = async () => {
    setActionError(null)
    try {
      const sdk = getSDK()
      const res = await restorePresetsRequest(sdk)
      if (res.ok) {
        showStatus(t('rules.presetsRestored'))
        await loadData()
      } else {
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  const commitTimeoutInput = (raw: string) => {
    const seconds = clampTimeoutSeconds(raw, Math.round(settings.defaultTimeoutMs / 1000))
    setTimeoutInput(String(seconds))
    setSettings((prev) =>
      prev.defaultTimeoutMs === seconds * 1000
        ? prev
        : { ...prev, defaultTimeoutMs: seconds * 1000 }
    )
    return seconds
  }

  // Save settings
  const handleSaveSettings = async () => {
    const seconds = clampTimeoutSeconds(timeoutInput, Math.round(settings.defaultTimeoutMs / 1000))
    const nextSettings: CodeSettings = {
      shell: settings.shell,
      defaultTimeoutMs: seconds * 1000
    }
    setTimeoutInput(String(seconds))
    setSettings(nextSettings)
    setActionError(null)
    try {
      const sdk = getSDK()
      const res = await saveSettingsRequest(sdk, nextSettings)
      if (res.ok) {
        if (res.data?.settings) {
          const normalized = normalizeSettings(res.data.settings)
          setSettings(normalized)
          setTimeoutInput(String(Math.round(normalized.defaultTimeoutMs / 1000)))
        }
        showStatus(res.data?.message || t('settings.saved'))
      } else {
        setActionError(errorMessage(res, t('common.actionError')))
      }
    } catch (err) {
      setActionError(errorText(err) || t('common.actionError'))
    }
  }

  const handleRetryLoad = () => {
    setLoading(true)
    void loadData()
  }

  const changeView = (next: 'main' | 'rules' | 'projects' | 'environment') => {
    setView(next)
    setActionError(null)
    setProjectError(null)
  }

  if (loading) {
    return (
      <div
        role="status"
        aria-busy="true"
        className="h-full flex items-center justify-center p-6 text-text-muted text-sm"
      >
        {t('app.loading')}
      </div>
    )
  }

  if (loadFailed) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div
          role="alert"
          className="max-w-sm w-full rounded-lg border border-border/60 bg-card/60 p-4 flex flex-col items-center gap-3 text-center"
        >
          <p className="text-xs text-text">{t('common.loadError')}</p>
          <button
            type="button"
            onClick={handleRetryLoad}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-input hover:bg-input/80 border border-border text-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            {t('common.retry')}
          </button>
        </div>
      </div>
    )
  }

  const statusBanner = statusMsg ? (
    <div
      role="status"
      aria-live="polite"
      className="p-3 rounded-lg bg-input border border-border text-text text-xs font-medium"
    >
      {statusMsg}
    </div>
  ) : null

  const actionErrorBanner = actionError ? (
    <div
      role="alert"
      className="p-3 rounded-lg bg-input/40 border border-error/40 text-error text-xs font-medium"
    >
      {actionError}
    </div>
  ) : null

  // Dedicated view: Work Projects
  if (view === 'projects') {
    return (
      <div className="h-full overflow-y-auto bg-bg text-text p-6 md:p-8">
        <div className="max-w-2xl mx-auto space-y-6">
          {/* Header & actions */}
          <div className="flex items-center justify-between gap-4 border-b border-border/40 pb-6">
            <button
              type="button"
              onClick={() => changeView('main')}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-text bg-input hover:bg-input/80 border border-border transition-colors flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <svg
                className="w-3.5 h-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="m15 18-6-6 6-6" />
              </svg>
              {t('common.back')}
            </button>

            <button
              type="button"
              onClick={() => void handleOpenFolderPicker()}
              disabled={isSubmittingProj}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-input hover:bg-input/80 border border-border text-text transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              {isSubmittingProj ? t('projects.adding') : t('projects.addBtn')}
            </button>
          </div>

          <div>
            <h1 className="text-xl font-bold tracking-tight text-text">{t('projects.title')}</h1>
            <p className="text-xs text-text-muted mt-1">{t('projects.subtitle')}</p>
          </div>

          {statusBanner}
          {actionErrorBanner}

          <div className="flex justify-center">
            <button
              type="button"
              onClick={() => setShowManualInput((prev) => !prev)}
              aria-expanded={showManualInput}
              aria-controls="momai-code-manual-form"
              className="text-xs text-text-muted hover:text-text transition-colors underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              {showManualInput ? t('projects.manualHide') : t('projects.manualShow')}
            </button>
          </div>

          {/* Optional manual path input */}
          {showManualInput && (
            <form
              id="momai-code-manual-form"
              onSubmit={handleAddManualProject}
              className="border border-border/60 rounded-lg p-3 flex gap-2"
            >
              <label htmlFor="momai-code-manual-path" className="sr-only">
                {t('projects.manualShow')}
              </label>
              <input
                id="momai-code-manual-path"
                type="text"
                value={manualPath}
                onChange={(e) => setManualPath(e.target.value)}
                placeholder={t('projects.manualPlaceholder')}
                className="flex-1 px-3 py-1.5 rounded-lg bg-input border border-border text-xs font-mono text-text placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              />
              <button
                type="submit"
                disabled={isSubmittingProj || !manualPath.trim()}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-input hover:bg-input/80 border border-border text-text transition-colors disabled:opacity-40 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                {t('projects.addManual')}
              </button>
            </form>
          )}

          {projectError && (
            <div
              role="alert"
              className="p-3 rounded-lg bg-input/40 border border-border/60 text-xs text-text flex items-center justify-between gap-2"
            >
              <span>{projectError}</span>
              <button
                type="button"
                onClick={() => setProjectError(null)}
                aria-label={t('common.close')}
                title={t('common.close')}
                className="text-text-muted hover:text-text text-xs p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                <span aria-hidden="true">✕</span>
              </button>
            </div>
          )}

          <div className="border border-border/50 rounded-lg overflow-hidden divide-y divide-border">
            {/* Pinned Home Root */}
            <div className="p-4 flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <svg
                  className="w-4 h-4 text-text-muted shrink-0 mt-0.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  <polyline points="9 22 9 12 15 12 15 22" />
                </svg>
                <div className="min-w-0">
                  <div className="flex items-baseline gap-2">
                    <span className="font-semibold text-sm text-text">{t('projects.home')}</span>
                    <span className="text-xs text-text-muted">{t('projects.defaultTag')}</span>
                  </div>
                  <p className="text-xs font-mono text-text-muted mt-1 truncate">{homePath || '...'}</p>
                  <p className="text-xs text-text-muted mt-1">{t('projects.homeDesc')}</p>
                </div>
              </div>
            </div>

            {/* Configured Projects List */}
            {projects.length === 0 ? (
              <div className="p-4 text-xs text-text-muted italic">
                {t('projects.empty')}
              </div>
            ) : (
              projects.map((proj) => {
                const lastUsedDate = proj.lastUsedAt ? new Date(proj.lastUsedAt) : null
                const validLastUsed =
                  lastUsedDate && !Number.isNaN(lastUsedDate.getTime()) ? lastUsedDate : null
                return (
                  <div
                    key={proj.id}
                    className="p-4 flex items-center justify-between gap-3 hover:bg-input/20 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <svg
                        className="w-4 h-4 text-text-muted shrink-0"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        focusable="false"
                      >
                        <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                      </svg>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-2">
                          <span className="font-semibold text-sm text-text truncate">{proj.name}</span>
                          <span className="text-xs text-text-muted shrink-0">
                            {proj.addedBy === 'chat' ? t('projects.viaChat') : t('projects.viaPage')}
                          </span>
                        </div>
                        <p className="text-xs font-mono text-text-muted truncate mt-0.5">{proj.path}</p>
                        {validLastUsed && (
                          <p className="text-xs text-text-muted mt-0.5">
                            {t('projects.lastUsed')}: {validLastUsed.toLocaleDateString(locale)}
                          </p>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleRemoveProject(proj.id)}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-medium text-text-muted hover:text-error hover:bg-input/60 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                    >
                      {t('projects.remove')}
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      </div>
    )
  }

  // Dedicated view: Execution environment
  if (view === 'environment') {
    return (
      <div className="h-full overflow-y-auto bg-bg text-text p-6 md:p-8">
        <div className="max-w-2xl mx-auto space-y-6">
          {/* Header & actions */}
          <div className="flex items-center justify-between gap-4 border-b border-border/40 pb-6">
            <button
              type="button"
              onClick={() => changeView('main')}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-text bg-input hover:bg-input/80 border border-border transition-colors flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <svg
                className="w-3.5 h-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="m15 18-6-6 6-6" />
              </svg>
              {t('common.back')}
            </button>

            <button
              type="button"
              onClick={() => void handleSaveSettings()}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-input hover:bg-input/80 border border-border text-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              {t('settings.save')}
            </button>
          </div>

          <div>
            <h1 className="text-xl font-bold tracking-tight text-text">{t('settings.title')}</h1>
            <p className="text-xs text-text-muted mt-1">{t('settings.subtitle')}</p>
          </div>

          {statusBanner}
          {actionErrorBanner}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="momai-code-shell"
                className="block text-xs font-medium text-text-muted mb-1.5"
              >
                {t('settings.shell')}
              </label>
              <select
                id="momai-code-shell"
                value={settings.shell}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, shell: e.target.value as ShellKind }))
                }
                className="w-full px-3 py-2 rounded-lg bg-input border border-border text-xs text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                <option value="auto">{t('settings.shellAuto')}</option>
                <option value="powershell">{t('settings.shellPowershell')}</option>
                <option value="cmd">{t('settings.shellCmd')}</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="momai-code-timeout"
                className="block text-xs font-medium text-text-muted mb-1.5"
              >
                {t('settings.timeout')}
              </label>
              <input
                id="momai-code-timeout"
                type="number"
                inputMode="numeric"
                min={MIN_TIMEOUT_SECONDS}
                max={MAX_TIMEOUT_SECONDS}
                step={1}
                value={timeoutInput}
                onChange={(e) => {
                  const digits = e.target.value.replace(/[^\d]/g, '')
                  if (!digits) {
                    setTimeoutInput('')
                    return
                  }
                  const numeric = Number(digits)
                  setTimeoutInput(
                    numeric > MAX_TIMEOUT_SECONDS ? String(MAX_TIMEOUT_SECONDS) : String(numeric)
                  )
                }}
                onBlur={() => {
                  commitTimeoutInput(timeoutInput)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.currentTarget.blur()
                  }
                }}
                className="w-full px-3 py-2 rounded-lg bg-input border border-border text-xs text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              />
            </div>
          </div>
        </div>
      </div>
    )
  }

  // Dedicated view: Terminal Rules only
  if (view === 'rules') {
    return (
      <div className="h-full overflow-y-auto bg-bg text-text p-6 md:p-8">
        <div className="max-w-2xl mx-auto space-y-6">
          {/* Header & Back navigation */}
          <div className="flex items-center justify-between gap-4 border-b border-border/40 pb-6">
            <button
              type="button"
              onClick={() => changeView('main')}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-text bg-input hover:bg-input/80 border border-border transition-colors flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <svg
                className="w-3.5 h-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="m15 18-6-6 6-6" />
              </svg>
              {t('common.back')}
            </button>

            <button
              type="button"
              onClick={() => void handleRestorePresets()}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-text-muted hover:text-text bg-input/40 hover:bg-input border border-border/60 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              {t('rules.restorePresets')}
            </button>
          </div>

          <div>
            <h1 className="text-xl font-bold tracking-tight text-text">{t('rules.manageTitle')}</h1>
            <p className="text-xs text-text-muted mt-1">{t('rules.subtitle')}</p>
            <p className="text-xs text-text-muted/80 mt-1.5 leading-relaxed">
              {t('rules.baselineNote')}
            </p>
          </div>

          {statusBanner}
          {actionErrorBanner}

          {/* Add Rule Toolbar */}
          <form
            onSubmit={handleAddRule}
            className="border border-border/60 rounded-xl p-3 bg-card/40 flex flex-col sm:flex-row gap-2"
          >
            <label htmlFor="momai-code-rule-pattern" className="sr-only">
              {t('rules.patternLabel')}
            </label>
            <input
              id="momai-code-rule-pattern"
              type="text"
              value={newRulePattern}
              onChange={(e) => setNewRulePattern(e.target.value)}
              placeholder={t('rules.patternPlaceholder')}
              className="flex-1 px-3 py-2 rounded-lg bg-input border border-border text-xs font-mono text-text placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            />
            <label htmlFor="momai-code-rule-action" className="sr-only">
              {t('rules.actionLabel')}
            </label>
            <select
              id="momai-code-rule-action"
              value={newRuleAction}
              onChange={(e) => setNewRuleAction(e.target.value as TerminalRuleAction)}
              className="px-3 py-2 rounded-lg bg-input border border-border text-xs text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <option value="allow">{t('rules.allowAction')}</option>
              <option value="ask">{t('rules.askAction')}</option>
              <option value="block">{t('rules.blockAction')}</option>
            </select>
            <button
              type="submit"
              disabled={!newRulePattern.trim()}
              className="px-4 py-2 rounded-lg text-xs font-semibold bg-input hover:bg-input/80 border border-border text-text disabled:opacity-40 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              {t('rules.addRule')}
            </button>
          </form>

          {/* Rules Ordered List */}
          <div className="border border-border/60 rounded-xl overflow-hidden bg-card/40 divide-y divide-border">
            {terminalRules.length === 0 ? (
              <div className="p-8 text-center text-xs text-text-muted">
                {t('rules.empty')}
              </div>
            ) : (
              terminalRules.map((rule, idx) => (
                <div
                  key={rule.id}
                  className={`p-3.5 flex items-center justify-between gap-3 transition-colors ${
                    rule.enabled ? 'hover:bg-input/20' : 'opacity-50 hover:bg-input/20'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <span className="text-xs font-mono text-text-muted w-6 shrink-0">
                      #{idx + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCycleRuleAction(rule)}
                      title={t('rules.cycleAction')}
                      aria-label={t('rules.cycleAction')}
                      className={`text-xs uppercase font-bold px-2 py-0.5 rounded border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
                        rule.action === 'block'
                          ? 'bg-input text-error border-border hover:bg-input/80'
                          : rule.action === 'ask'
                            ? 'bg-input text-warning border-border hover:bg-input/80'
                            : 'bg-input text-dev border-border hover:bg-input/80'
                      }`}
                    >
                      {rule.action === 'block'
                        ? t('rules.blockAction')
                        : rule.action === 'ask'
                          ? t('rules.askAction')
                          : t('rules.allowAction')}
                    </button>
                    <span className="font-mono text-xs text-text truncate">
                      {rule.pattern}
                    </span>
                    {rule.source === 'learned' && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-input/60 text-text-muted border border-border/40 shrink-0">
                        {t('rules.learned')}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleToggleRule(rule.id)}
                      aria-pressed={rule.enabled}
                      className="px-2.5 py-1 rounded-md text-xs font-medium text-text bg-input/60 hover:bg-input border border-border/60 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                    >
                      {rule.enabled ? t('rules.enabled') : t('rules.disabled')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleMoveRule(idx, 'up')}
                      disabled={idx === 0}
                      className="p-1.5 rounded-md text-xs text-text hover:bg-input disabled:opacity-20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                      title={t('rules.moveUp')}
                      aria-label={t('rules.moveUp')}
                    >
                      <span aria-hidden="true">▲</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleMoveRule(idx, 'down')}
                      disabled={idx === terminalRules.length - 1}
                      className="p-1.5 rounded-md text-xs text-text hover:bg-input disabled:opacity-20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                      title={t('rules.moveDown')}
                      aria-label={t('rules.moveDown')}
                    >
                      <span aria-hidden="true">▼</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveRule(rule.id)}
                      className="p-1.5 rounded-md text-xs text-text-muted hover:text-error hover:bg-input transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                      title={t('rules.remove')}
                      aria-label={t('rules.remove')}
                    >
                      <span aria-hidden="true">✕</span>
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Host grants ("Permitir sempre" decisions live in the app, not here) */}
          <div className="border border-border/60 rounded-xl bg-card/40 overflow-hidden">
            <div className="p-3.5 border-b border-border/60">
              <h2 className="text-sm font-semibold text-text">{t('grants.title')}</h2>
              <p className="text-xs text-text-muted mt-1 leading-relaxed">{t('grants.desc')}</p>
            </div>
            {grantsLoadFailed ? (
              <div
                role="alert"
                className="p-4 flex items-center justify-between gap-3 text-xs text-text"
              >
                <span>{t('common.loadError')}</span>
                <button
                  type="button"
                  onClick={() => void loadGrants(true)}
                  className="px-2.5 py-1 rounded-md text-xs font-medium text-text-muted hover:text-text bg-input/60 hover:bg-input border border-border/60 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                >
                  {t('common.retry')}
                </button>
              </div>
            ) : grants.length === 0 ? (
              <div className="p-6 text-center text-xs text-text-muted">{t('grants.empty')}</div>
            ) : (
              <div className="divide-y divide-border">
                {grants.map((grant) => (
                  <div
                    key={`${grant.tool}:${grant.ruleId ?? '*'}`}
                    className="p-3.5 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="font-mono text-xs text-text truncate">{grant.tool}</p>
                      <p className="text-xs text-text-muted truncate">
                        {grantScopeLabel(grant)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRevokeGrant(grant)}
                      className="px-2.5 py-1 rounded-md text-xs font-medium text-text-muted hover:text-error bg-input/60 hover:bg-input border border-border/60 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                    >
                      {t('grants.revoke')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  // Main view: hero intro, then configuration sections
  const activeRulesCount = terminalRules.filter((r) => r.enabled).length
  const askedRulesCount = terminalRules.filter((r) => r.enabled && r.action === 'ask').length
  const blockedRulesCount = terminalRules.filter((r) => r.enabled && r.action === 'block').length
  const projectsCountLabel = t(pluralCountKey('projects.activeProjects', projects.length), {
    count: projects.length
  })
  const activeRulesLabel = t(pluralCountKey('rules.activeRules', activeRulesCount), {
    count: activeRulesCount
  })
  const askedRulesLabel = t(pluralCountKey('rules.askedRules', askedRulesCount), {
    count: askedRulesCount
  })
  const blockedRulesLabel = t(pluralCountKey('rules.blockedRules', blockedRulesCount), {
    count: blockedRulesCount
  })
  const settingsSummary = t('settings.summary', {
    shell: t(shellLabelKey(settings.shell)),
    seconds: Math.round(settings.defaultTimeoutMs / 1000)
  })

  return (
    <div className="h-full overflow-y-auto bg-bg text-text p-6 md:p-8">
      <div className="max-w-2xl mx-auto flex flex-col gap-10">
        {/* Hero: extension identity */}
        <header className="flex flex-col items-center text-center pt-6 pb-2">
          {!appIconFailed ? (
            <img
              src={APP_ICON_URL}
              alt={t('app.title')}
              draggable={false}
              onError={() => setAppIconFailed(true)}
              className="w-16 h-16 rounded-xl object-cover border border-border/60 select-none"
            />
          ) : (
            <div aria-hidden="true" className="w-16 h-16 rounded-xl bg-card border border-border/60 flex items-center justify-center text-text-muted">
              <svg
                className="w-8 h-8"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                focusable="false"
              >
                <polyline points="16 18 22 12 16 6" />
                <polyline points="8 6 2 12 8 18" />
              </svg>
            </div>
          )}

          <h1 className="mt-4 font-mono text-3xl font-bold tracking-tight text-text">
            {t('app.title')}
            <span className="text-text-muted/60 select-none" aria-hidden="true">_</span>
          </h1>
          <p
            key={tipIndex}
            className="text-sm text-text-muted mt-3 max-w-xl leading-relaxed min-h-10 animate-slide-in-up"
          >
            {t(tipOrder[tipIndex])}
          </p>
        </header>

        {statusBanner}
        {actionErrorBanner}

        {/* Sections */}
        <div className="flex flex-col gap-10">
          {/* Projects entrance */}
          <section className="mt-2">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-text">{t('projects.title')}</h2>
                <p className="text-xs text-text-muted mt-1">
                  {projectsCountLabel}. {t('projects.subtitle')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => changeView('projects')}
                className="w-40 px-4 py-2 rounded-lg text-xs font-semibold bg-input hover:bg-input/80 border border-border text-text transition-colors inline-flex items-center justify-center whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                {t('projects.openBtn')}
              </button>
            </div>
          </section>

          {/* Terminal rules */}
          <section className="mt-2">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-text">{t('rules.title')}</h2>
                <p className="text-xs text-text-muted mt-1">
                  {activeRulesLabel} ({askedRulesLabel}, {blockedRulesLabel}). {t('rules.summaryDesc')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => changeView('rules')}
                className="w-40 px-4 py-2 rounded-lg text-xs font-semibold bg-input hover:bg-input/80 border border-border text-text transition-colors inline-flex items-center justify-center whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                {t('rules.openBtn')}
              </button>
            </div>
          </section>

          {/* Execution environment */}
          <section className="mt-2">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-text">{t('settings.title')}</h2>
                <p className="text-xs text-text-muted mt-1">
                  {settingsSummary}. {t('settings.subtitle')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => changeView('environment')}
                className="w-40 px-4 py-2 rounded-lg text-xs font-semibold bg-input hover:bg-input/80 border border-border text-text transition-colors inline-flex items-center justify-center whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                {t('settings.openBtn')}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
