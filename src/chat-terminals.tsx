import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import sdkDefault, { type MomAISDK } from 'momai:sdk'
import { useI18n, type StringKey } from './hooks/useI18n.ts'
import {
  computeMenuPosition,
  extensionRoute,
  resolveOverlayRoot,
  type MenuPosition
} from './registry-bridge.ts'

export interface TerminalProcess {
  id: string
  pid: number
  command: string
  cwd: string
  status: string
  runningSeconds?: number
  exitCode?: number | null
  outputFile: string
}

export interface ChatTerminalsProps {
  threadId?: string
  /** Supplied by the host: the extension that registered this element. */
  extensionId?: string
  sdk?: MomAISDK
  initialProcesses?: TerminalProcess[]
}

interface ProcessesPayload {
  ok?: boolean
  error?: string
  processes?: TerminalProcess[]
}

type ProcessRequest = { action: 'list' } | { action: 'stop'; id: string }

type Translate = (key: StringKey, vars?: Record<string, string | number>) => string

const POLL_MS = 5000

export function formatElapsed(seconds: number | undefined, t: Translate): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.floor(seconds)
  if (total < 1) return ''
  if (total < 60) return t('terminals.elapsedSeconds', { count: total })
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return t('terminals.elapsedMinutes', { minutes, seconds: rest })
}

export function filterRunningProcesses(processes: TerminalProcess[]): TerminalProcess[] {
  return processes.filter((entry) => entry?.status === 'running')
}

/**
 * Terminals running in the background, shown right above the composer.
 *
 * The badge only shows while something runs: with an empty list and the
 * panel closed it renders nothing instead of lingering on zero.
 *
 * The list comes from the same `code_process` tool the agent uses, so stopping a
 * process here is exactly what the agent would do: kill the whole tree. The
 * extension id and the API client come from the host, never from a literal.
 */
export default function ChatTerminals({
  threadId = 'default',
  extensionId,
  sdk,
  initialProcesses
}: ChatTerminalsProps) {
  const { t } = useI18n(sdk ?? null)
  const [processes, setProcesses] = useState<TerminalProcess[]>(() => initialProcesses ?? [])
  const [isOpen, setIsOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [stopFailed, setStopFailed] = useState(false)
  const [menuPos, setMenuPos] = useState<MenuPosition | null>(null)

  const dropdownRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const loadSeqRef = useRef(0)
  const previousThreadRef = useRef(threadId)
  const threadIdRef = useRef(threadId)
  threadIdRef.current = threadId
  const panelId = useId()

  const client = sdk ?? sdkDefault
  const route = extensionId ? extensionRoute('/processes', extensionId) : null

  const call = useCallback(
    async (payload: ProcessRequest): Promise<ProcessesPayload | null> => {
      if (!route) return null
      const res = await client.api.post<ProcessesPayload>(route, { ...payload, threadId })
      if (res.ok === false) throw new Error(res.error || 'Process request failed')
      const data = res.data ?? (res as unknown as ProcessesPayload)
      if (data.ok === false) throw new Error(data.error || 'Process request failed')
      return data
    },
    [client, route, threadId]
  )

  const load = useCallback(async () => {
    if (typeof document !== 'undefined' && document.hidden) return
    if (!route) return
    const seq = ++loadSeqRef.current
    try {
      const data = await call({ action: 'list' })
      if (seq !== loadSeqRef.current) return
      const list = Array.isArray(data?.processes) ? data.processes : []
      const running = filterRunningProcesses(list)
      setProcesses(running)
      if (running.length === 0) {
        setIsOpen(false)
      }
    } catch {
      // The panel must never break the chat when the worker is restarting.
    }
  }, [call, route])

  // Thread switches drop the previous list once; the initial mount keeps
  // initialProcesses instead of clearing it before the first fetch resolves.
  useEffect(() => {
    if (previousThreadRef.current !== threadId) {
      previousThreadRef.current = threadId
      loadSeqRef.current += 1
      setProcesses([])
      setIsOpen(false)
      setBusyId(null)
      setStopFailed(false)
    }
    void load()
    return () => {
      loadSeqRef.current += 1
    }
  }, [load, threadId])

  useEffect(() => {
    const timer = setInterval(() => {
      void load()
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger || typeof window === 'undefined') return
    const rect = trigger.getBoundingClientRect()
    setMenuPos(
      computeMenuPosition(
        { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        { width: 300, height: 320 },
        { width: window.innerWidth, height: window.innerHeight },
        { gap: 6, margin: 8, prefer: 'top' }
      )
    )
  }, [])

  const openPanel = () => {
    setStopFailed(false)
    updateMenuPosition()
    setIsOpen(true)
  }

  useEffect(() => {
    if (!isOpen) return
    updateMenuPosition()
    const handleViewportChange = () => updateMenuPosition()
    window.addEventListener('resize', handleViewportChange)
    window.addEventListener('scroll', handleViewportChange, true)
    return () => {
      window.removeEventListener('resize', handleViewportChange)
      window.removeEventListener('scroll', handleViewportChange, true)
    }
  }, [isOpen, updateMenuPosition])

  useEffect(() => {
    if (!isOpen) return
    panelRef.current?.focus()
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && (dropdownRef.current?.contains(target) || panelRef.current?.contains(target))) {
        return
      }
      setIsOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setIsOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [isOpen])

  const handleStop = async (id: string) => {
    const requestThread = threadId
    setBusyId(id)
    setStopFailed(false)
    try {
      await call({ action: 'stop', id })
      if (threadIdRef.current !== requestThread) return
      setProcesses((prev) => {
        const remaining = prev.filter((p) => p.id !== id)
        if (remaining.length === 0) {
          setIsOpen(false)
        }
        return remaining
      })
      await load()
    } catch {
      if (threadIdRef.current === requestThread) setStopFailed(true)
    } finally {
      if (threadIdRef.current === requestThread) setBusyId(null)
    }
  }

  if (!route) return null

  const count = processes.length

  // No background work and the panel closed: stay hidden instead of showing
  // a zero badge. An open panel keeps rendering so the user sees the empty
  // state until they close it.
  if (count === 0 && !isOpen) return null

  const countLabel = t(count === 1 ? 'terminals.shells.one' : 'terminals.shells.other', { count })
  const portalRoot =
    isOpen && typeof document !== 'undefined' ? resolveOverlayRoot(client) : null

  return (
    <div ref={dropdownRef} className="relative inline-flex items-center text-xs select-none">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (isOpen ? setIsOpen(false) : openPanel())}
        className="group flex items-center gap-1.5 bg-transparent hover:bg-input/60 active:bg-input rounded-md px-1.5 py-1 text-xs text-text transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 border-none"
        title={t('terminals.title')}
        aria-label={t('terminals.title')}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? panelId : undefined}
      >
        <div
          aria-hidden="true"
          className={`w-4 h-4 rounded flex items-center justify-center border shrink-0 transition-colors ${
            count > 0
              ? `bg-accent/10 border-accent/40 text-accent ${isOpen ? '' : 'animate-pulse motion-reduce:animate-none'}`
              : 'bg-input/60 border-border/40 text-text-muted'
          }`}
        >
          <svg
            className="w-2.5 h-2.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" y1="19" x2="20" y2="19" />
          </svg>
        </div>

        <span className="font-medium text-text">{countLabel}</span>
      </button>

      {isOpen && portalRoot && menuPos
        ? createPortal(
            <div
              ref={panelRef}
              id={panelId}
              role="dialog"
              aria-label={t('terminals.title')}
              tabIndex={-1}
              style={{
                position: 'fixed',
                left: menuPos.left,
                top: menuPos.top ?? undefined,
                bottom: menuPos.bottom ?? undefined,
                maxHeight: menuPos.maxHeight,
                width: 300,
                zIndex: 50
              }}
              className="pointer-events-auto overflow-y-auto bg-card border border-border/60 rounded shadow-xl text-xs flex flex-col outline-none custom-scrollbar"
            >
              <div className="px-3 py-2 border-b border-border/30 text-text-muted font-semibold">
                {t('terminals.title')}
              </div>

              {stopFailed && (
                <p role="alert" className="px-3 py-2 border-b border-border/20 text-[10px] text-error">
                  {t('terminals.stopFailed')}
                </p>
              )}

              {count === 0 && (
                <div role="status" className="px-3 py-3 text-text-muted">
                  {t('terminals.empty')}
                </div>
              )}

              {processes.map((entry) => {
                const elapsed = formatElapsed(entry.runningSeconds, t)
                return (
                  <div
                    key={entry.id}
                    className="flex items-start gap-2 px-3 py-2 border-b border-border/20 last:border-b-0"
                  >
                    <span
                      aria-hidden="true"
                      className="mt-1 w-1.5 h-1.5 rounded-full bg-accent shrink-0 animate-pulse motion-reduce:animate-none"
                    />

                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-[11px] text-text truncate" title={entry.command}>
                        {entry.command}
                      </div>
                      <div className="text-[10px] text-text-muted/80 truncate" title={entry.cwd}>
                        {t('terminals.pid', { pid: entry.pid })}
                        {elapsed ? ` · ${elapsed}` : ''}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleStop(entry.id)}
                      disabled={busyId === entry.id}
                      aria-busy={busyId === entry.id}
                      className="shrink-0 px-2 py-1 rounded border border-border/60 bg-input/60 text-[10px] font-semibold text-text hover:bg-input transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                    >
                      {t('terminals.stop')}
                    </button>
                  </div>
                )
              })}
            </div>,
            portalRoot
          )
        : null}
    </div>
  )
}
