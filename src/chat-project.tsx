import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getSDK, type MomAISDK, type SDKResponse } from 'momai:sdk'
import { useI18n, type StringKey } from './hooks/useI18n.ts'
import {
  CHANGES_RENDERER_TYPE,
  EXTENSION_ID,
  computeMenuPosition,
  extensionRoute,
  nextMenuIndex,
  registerRenderer,
  resolveOverlayRoot,
  selectDirectorySafely,
  type MenuPosition
} from './registry-bridge.ts'
import ChatChangesCard from './chat-changes.tsx'

registerRenderer(CHANGES_RENDERER_TYPE, ChatChangesCard)

const SETTINGS_ROUTE = extensionRoute('/settings')
const CHAT_SKILL_ACTIVATE_ROUTE = '/chat/skills/activate'

interface Project {
  id: string
  name: string
  path: string
}

interface ChatProjectData {
  ok?: boolean
  error?: string
  activeProject?: Project | null
  gitBranch?: string | null
  projects?: Project[]
  inherited?: boolean
  canceled?: boolean
}

interface ChatProjectProps {
  threadId?: string
  sdk?: MomAISDK
  /** Host container position; `input_actions` renders the compact toolbar variant. */
  containerPosition?: string
}

type AsyncError = { key?: StringKey; message?: string } | null

function responseError(res: SDKResponse<ChatProjectData>, fallbackKey: StringKey): AsyncError {
  const topError = typeof res.error === 'string' ? res.error.trim() : ''
  const dataError = typeof res.data?.error === 'string' ? res.data.error.trim() : ''
  const message = topError || dataError
  return message ? { message } : { key: fallbackKey }
}

function exceptionError(err: unknown): AsyncError {
  const message = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : ''
  return message ? { message } : { key: 'common.actionError' }
}

/** Enables the momai-code skill for a chat thread (host API when available, HTTP fallback). */
export async function activateCodeSkill(client: MomAISDK, threadId: string): Promise<void> {
  const chat = client.chat
  if (chat && typeof chat.activateSkill === 'function') {
    const activated = await chat.activateSkill(EXTENSION_ID, threadId)
    if (activated === false) throw new Error('Skill activation failed')
    return
  }
  const res = await client.api.post<{ ok?: boolean }>(CHAT_SKILL_ACTIVATE_ROUTE, {
    thread_id: threadId,
    skill_id: EXTENSION_ID
  })
  if (res.ok === false || res.data?.ok === false) {
    throw new Error(res.error || 'Skill activation failed')
  }
}

export default function ChatProjectSelector({
  threadId = 'default',
  sdk: sdkProp,
  containerPosition
}: ChatProjectProps) {
  const client = useMemo(() => sdkProp ?? getSDK(), [sdkProp])
  const { t } = useI18n(sdkProp)
  // Inside the composer toolbar only the project fits; the git branch stays in
  // the full row below the input, shown while the conversation is empty.
  const compact = containerPosition === 'input_actions'
  const [activeProject, setActiveProject] = useState<Project | null>(null)
  const [gitBranch, setGitBranch] = useState<string | null>(null)
  const [projects, setProjects] = useState<Project[]>([])
  const [isOpen, setIsOpen] = useState(false)
  const [isAdding, setIsAdding] = useState(false)
  const [error, setError] = useState<AsyncError>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [menuPos, setMenuPos] = useState<MenuPosition | null>(null)

  const dropdownRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const loadSeqRef = useRef(0)
  const previousThreadRef = useRef(threadId)
  const threadIdRef = useRef(threadId)
  threadIdRef.current = threadId
  const menuId = useId()

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current
    try {
      const res = await client.api.post<ChatProjectData>(SETTINGS_ROUTE, {
        action: 'get_chat_project',
        threadId
      })
      if (seq !== loadSeqRef.current) return
      if (res.ok && res.data && res.data.ok !== false) {
        setLoadFailed(false)
        setActiveProject(res.data.activeProject ?? null)
        setGitBranch(res.data.gitBranch ?? null)
        setProjects(Array.isArray(res.data.projects) ? res.data.projects : [])

        // New session inherited the last selected project: enable the skill too.
        if (res.data.inherited && res.data.activeProject) {
          try {
            await activateCodeSkill(client, threadId)
          } catch {
            if (seq === loadSeqRef.current) setError({ key: 'common.actionError' })
          }
        }
      } else {
        setLoadFailed(true)
      }
    } catch {
      if (seq === loadSeqRef.current) setLoadFailed(true)
    }
  }, [client, threadId])

  useEffect(() => {
    if (previousThreadRef.current !== threadId) {
      previousThreadRef.current = threadId
      loadSeqRef.current += 1
      setActiveProject(null)
      setGitBranch(null)
      setIsOpen(false)
      setError(null)
      setLoadFailed(false)
    }
    void loadData()
    return () => {
      loadSeqRef.current += 1
    }
  }, [loadData, threadId])

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger || typeof window === 'undefined') return
    const rect = trigger.getBoundingClientRect()
    setMenuPos(
      computeMenuPosition(
        { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        { width: 240, height: 220 },
        { width: window.innerWidth, height: window.innerHeight },
        { gap: 6, margin: 8, prefer: 'top' }
      )
    )
  }, [])

  const openMenu = () => {
    updateMenuPosition()
    setIsOpen(true)
    if (loadFailed) void loadData()
  }

  const getMenuItems = (): HTMLElement[] => {
    const nodes = menuRef.current?.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"]'
    )
    return nodes ? Array.from(nodes).filter((node) => !node.hasAttribute('disabled')) : []
  }

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      setIsOpen(false)
      return
    }
    const items = getMenuItems()
    const currentIndex = items.indexOf(document.activeElement as HTMLElement)
    const next = nextMenuIndex(event.key, currentIndex, items.length)
    if (next === null) return
    event.preventDefault()
    items[next]?.focus()
  }

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    if (!isOpen) {
      openMenu()
      return
    }
    const items = getMenuItems()
    if (items.length === 0) return
    items[event.key === 'ArrowDown' ? 0 : items.length - 1]?.focus()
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
    const first = menuRef.current?.querySelector<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"]'
    )
    first?.focus()
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && (dropdownRef.current?.contains(target) || menuRef.current?.contains(target))) {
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

  const applyProjectData = (data: ChatProjectData) => {
    if (data.activeProject !== undefined) setActiveProject(data.activeProject ?? null)
    if (data.gitBranch !== undefined) setGitBranch(data.gitBranch ?? null)
    if (Array.isArray(data.projects)) setProjects(data.projects)
  }

  const tryActivateSkill = async (requestThread: string) => {
    try {
      await activateCodeSkill(client, requestThread)
    } catch {
      if (threadIdRef.current === requestThread) setError({ key: 'common.actionError' })
    }
  }

  const handleSelectProject = async (projectId: string | null) => {
    const requestThread = threadId
    setError(null)
    try {
      const res = await client.api.post<ChatProjectData>(SETTINGS_ROUTE, {
        action: 'set_chat_project',
        threadId: requestThread,
        projectId: projectId || 'home'
      })
      if (threadIdRef.current !== requestThread) return
      if (!res.ok || !res.data || res.data.ok === false) {
        setError(responseError(res, 'common.actionError'))
        return
      }
      applyProjectData(res.data)
      setIsOpen(false)
      if (projectId && projectId !== 'home') {
        await tryActivateSkill(requestThread)
      }
    } catch (err) {
      if (threadIdRef.current === requestThread) setError(exceptionError(err))
    }
  }

  const handleAddProject = async () => {
    const requestThread = threadId
    setIsAdding(true)
    setError(null)
    try {
      const pick = await selectDirectorySafely(client.dialog, {
        title: t('projects.dialogTitle')
      })
      if (threadIdRef.current !== requestThread) return
      if (pick.status === 'canceled') return

      if (pick.status === 'picked') {
        const res = await client.api.post<ChatProjectData>(SETTINGS_ROUTE, {
          action: 'add_project',
          path: pick.path,
          threadId: requestThread
        })
        if (threadIdRef.current !== requestThread) return
        if (!res.ok || !res.data || res.data.ok === false) {
          setError(responseError(res, 'projects.errAdd'))
          return
        }
        applyProjectData(res.data)
        setIsOpen(false)
        await tryActivateSkill(requestThread)
        await loadData()
        return
      }

      // SDK dialog unavailable: fall back to the extension backend picker.
      const res = await client.api.post<ChatProjectData>(SETTINGS_ROUTE, {
        action: 'pick_project',
        threadId: requestThread
      })
      if (threadIdRef.current !== requestThread) return
      if (!res.ok || !res.data || res.data.ok === false) {
        setError(responseError(res, 'projects.errPick'))
        return
      }
      if (res.data.canceled) return
      applyProjectData(res.data)
      setIsOpen(false)
      await tryActivateSkill(requestThread)
      await loadData()
    } catch (err) {
      if (threadIdRef.current === requestThread) setError(exceptionError(err))
    } finally {
      setIsAdding(false)
    }
  }

  const noProjectLabel = t('projects.noProject')
  const noGitLabel = t('chat.noGit')
  const errorLabel = error
    ? error.message || (error.key ? t(error.key) : t('common.actionError'))
    : loadFailed
      ? t('common.loadError')
      : ''
  const portalRoot =
    isOpen && typeof document !== 'undefined' ? resolveOverlayRoot(client) : null

  return (
    <div
      ref={dropdownRef}
      className={`relative inline-flex items-center text-xs text-text-muted select-none ${
        compact ? 'gap-1 min-w-0 max-w-full' : 'gap-1.5'
      }`}
    >
      {/* Botão Dropdown sem fundo */}
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (isOpen ? setIsOpen(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        className={`flex items-center gap-1.5 bg-transparent hover:bg-input/60 active:bg-input rounded-md px-1.5 py-1 text-xs text-text-muted hover:text-text transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 border-none ${
          compact ? 'min-w-0' : ''
        }`}
        title={activeProject ? activeProject.name : noProjectLabel}
      >
        {/* Ícone de código/projeto */}
        <div
          aria-hidden="true"
          className={`w-4 h-4 rounded flex items-center justify-center border shrink-0 transition-colors ${
            activeProject
              ? 'bg-input border-border/70 text-text'
              : 'bg-input/60 border-border/40 text-text-muted'
          }`}
        >
          <svg
            className="w-2.5 h-2.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <polyline points="16 18 22 12 16 6" />
            <polyline points="8 6 2 12 8 18" />
          </svg>
        </div>

        <span
          className={`font-medium truncate text-text ${
            compact ? 'max-w-[96px] min-w-0' : 'max-w-[150px]'
          }`}
        >
          {activeProject ? activeProject.name : noProjectLabel}
        </span>

        {/* Chevron down */}
        <svg
          className={`w-3 h-3 shrink-0 text-text-muted/60 transition-transform duration-200 ${isOpen ? 'rotate-180' : ''}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {!compact && (
        <>
          <span className="text-text-muted/40 font-light select-none" aria-hidden="true">/</span>

          <div
            className="flex items-center gap-1 text-xs text-text-muted/80 max-w-[180px] truncate"
            title={gitBranch ? t('chat.branch', { name: gitBranch }) : noGitLabel}
          >
            <svg
              className="w-3.5 h-3.5 text-text-muted/60 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            <span className="truncate">{gitBranch || noGitLabel}</span>
          </div>
        </>
      )}

      {errorLabel ? (
        <span role="alert" title={errorLabel} className="truncate max-w-[140px] text-[10px] text-error">
          {errorLabel}
        </span>
      ) : null}

      {isOpen && portalRoot && menuPos
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              role="menu"
              aria-label={t('projects.title')}
              onKeyDown={handleMenuKeyDown}
              style={{
                position: 'fixed',
                left: menuPos.left,
                top: menuPos.top ?? undefined,
                bottom: menuPos.bottom ?? undefined,
                maxHeight: menuPos.maxHeight,
                zIndex: 50
              }}
              className="pointer-events-auto min-w-[180px] max-w-[240px] overflow-y-auto bg-card border border-border/60 rounded shadow-xl text-xs flex flex-col custom-scrollbar animate-in fade-in slide-in-from-bottom-2 duration-200"
            >
              {/* Opção: Sem Projeto */}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!activeProject}
                onClick={() => void handleSelectProject(null)}
                className={`w-full flex items-center gap-2 px-3.5 py-2 text-left text-xs font-semibold transition-colors cursor-pointer border-none rounded-t focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
                  !activeProject
                    ? 'bg-input text-text font-bold'
                    : 'text-text hover:bg-input/50'
                }`}
              >
                <svg
                  className="w-3.5 h-3.5 shrink-0 opacity-70"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  <polyline points="9 22 9 12 15 12 15 22" />
                </svg>
                <span className="truncate flex-1">{noProjectLabel}</span>
                {!activeProject && (
                  <span className="w-1.5 h-1.5 rounded-full bg-text-muted shrink-0" aria-hidden="true" />
                )}
              </button>

              {/* Lista de Projetos Cadastrados */}
              {projects.length > 0 && <div role="separator" className="border-t border-border/30" />}

              {projects.map((proj) => {
                const isSelected = activeProject?.id === proj.id
                const initial = (proj.name || 'P').charAt(0).toUpperCase()
                return (
                  <button
                    key={proj.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    onClick={() => void handleSelectProject(proj.id)}
                    className={`w-full flex items-center gap-2 px-3.5 py-2 text-left text-xs font-semibold transition-colors cursor-pointer border-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
                      isSelected
                        ? 'bg-input text-text font-bold'
                        : 'text-text hover:bg-input/50'
                    }`}
                    title={proj.path}
                  >
                    <div
                      aria-hidden="true"
                      className={`w-4 h-4 rounded border flex items-center justify-center text-[10px] font-semibold shrink-0 ${
                        isSelected
                          ? 'bg-card border-border/70 text-text'
                          : 'bg-input/80 border-border/40 text-text-muted'
                      }`}
                    >
                      {initial}
                    </div>
                    <span className="truncate flex-1">{proj.name}</span>
                    {isSelected && (
                      <span className="w-1.5 h-1.5 rounded-full bg-text-muted shrink-0" aria-hidden="true" />
                    )}
                  </button>
                )
              })}

              {/* Divisor antes de adicionar */}
              <div role="separator" className="border-t border-border/30" />

              {/* Opção "+ Adicionar projeto" abaixo de tudo */}
              <button
                type="button"
                role="menuitem"
                disabled={isAdding}
                onClick={() => void handleAddProject()}
                className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-xs font-semibold text-text hover:bg-input/50 active:bg-input transition-colors cursor-pointer border-none rounded-b disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                <svg
                  className="w-3.5 h-3.5 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                <span className="truncate flex-1">
                  {isAdding ? t('projects.openingFolder') : t('projects.addBtn')}
                </span>
              </button>
            </div>,
            portalRoot
          )
        : null}
    </div>
  )
}
