/**
 * Shared host bridge and pure UI helpers: renderer registration, extension
 * routes, directory picker fallback and popover positioning/keyboard math.
 */
import { getSDK } from 'momai:sdk'
import type { OpenDirectoryOptions, OpenDirectoryResult } from 'momai:sdk'

export const EXTENSION_ID = 'momai-code'
export const CHANGES_RENDERER_TYPE = 'momai-code-changes'

export function extensionRoute(path: string, extensionId: string = EXTENSION_ID): string {
  const id = String(extensionId || EXTENSION_ID).replace(/^\/+|\/+$/g, '')
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `/extensions/${id}${suffix}`
}

interface RendererShim {
  registerRenderer?: (type: string, component: unknown) => void
}

interface RegistryGlobal {
  __skillRendererRegistry?: RendererShim
  __momaiCodeRegisteredComponents?: WeakMap<object, Set<string>>
}

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

function registeredComponents(): WeakMap<object, Set<string>> {
  const g = globalThis as unknown as RegistryGlobal
  if (!g.__momaiCodeRegisteredComponents) {
    g.__momaiCodeRegisteredComponents = new WeakMap<object, Set<string>>()
  }
  return g.__momaiCodeRegisteredComponents
}

function alreadyRegistered(type: string, component: unknown): boolean {
  if (!isObject(component)) return false
  return registeredComponents().get(component)?.has(type) === true
}

function markRegistered(type: string, component: unknown): void {
  if (!isObject(component)) return
  const map = registeredComponents()
  let types = map.get(component)
  if (!types) {
    types = new Set<string>()
    map.set(component, types)
  }
  types.add(type)
}

/**
 * Registers a chat-card renderer once per component instance. Registering the
 * same component twice (for example when both chat positions load the same
 * bundle) is a no-op; failures are logged instead of silently swallowed.
 */
export function registerRenderer(type: string, component: unknown): boolean {
  if (alreadyRegistered(type, component)) return true
  let lastError: unknown = null

  try {
    const registry = getSDK()?.registry
    if (registry && typeof registry.registerRenderer === 'function') {
      registry.registerRenderer(type, component)
      markRegistered(type, component)
      return true
    }
  } catch (error) {
    lastError = error
  }

  try {
    const shim = (globalThis as unknown as RegistryGlobal).__skillRendererRegistry
    if (typeof shim?.registerRenderer === 'function') {
      shim.registerRenderer(type, component)
      markRegistered(type, component)
      return true
    }
  } catch (error) {
    lastError = error
  }

  console.warn(`[${EXTENSION_ID}] failed to register renderer "${type}"`, lastError)
  return false
}

export interface DirectoryDialogLike {
  selectDirectory?: (options?: OpenDirectoryOptions) => Promise<OpenDirectoryResult>
}

export type DirectoryPickResult =
  | { status: 'picked'; path: string }
  | { status: 'canceled' }
  | { status: 'unavailable' }

/**
 * Uses the SDK directory dialog when available. A canceled dialog stays
 * canceled; the backend picker fallback is only reported when the SDK dialog
 * is missing or throws.
 */
export async function selectDirectorySafely(
  dialog: DirectoryDialogLike | null | undefined,
  options: OpenDirectoryOptions
): Promise<DirectoryPickResult> {
  if (!dialog || typeof dialog.selectDirectory !== 'function') {
    return { status: 'unavailable' }
  }
  try {
    const picked = await dialog.selectDirectory(options)
    if (!picked || picked.canceled) return { status: 'canceled' }
    const path = typeof picked.path === 'string' ? picked.path.trim() : ''
    return path ? { status: 'picked', path } : { status: 'canceled' }
  } catch {
    return { status: 'unavailable' }
  }
}

export interface AnchorRectLike {
  top: number
  bottom: number
  left: number
  right: number
}

export interface MenuSize {
  width: number
  height: number
}

export interface ViewportSize {
  width: number
  height: number
}

export interface MenuPositionOptions {
  gap?: number
  margin?: number
  prefer?: 'top' | 'bottom'
}

export interface MenuPosition {
  left: number
  top: number | null
  bottom: number | null
  maxHeight: number
  placement: 'top' | 'bottom'
}

/**
 * Positions a clamped popover relative to its trigger. Top placement anchors
 * with `bottom` and bottom placement with `top` so the content can grow
 * without measuring before layout.
 */
export function computeMenuPosition(
  anchor: AnchorRectLike,
  menu: MenuSize,
  viewport: ViewportSize,
  options: MenuPositionOptions = {}
): MenuPosition {
  const gap = options.gap ?? 6
  const margin = options.margin ?? 8
  const prefer = options.prefer ?? 'top'

  const spaceAbove = Math.max(0, anchor.top - gap - margin)
  const spaceBelow = Math.max(0, viewport.height - anchor.bottom - gap - margin)
  let placement: 'top' | 'bottom'
  if (prefer === 'top') {
    placement = menu.height <= spaceAbove || spaceAbove >= spaceBelow ? 'top' : 'bottom'
  } else {
    placement = menu.height <= spaceBelow || spaceBelow >= spaceAbove ? 'bottom' : 'top'
  }

  const available = placement === 'top' ? spaceAbove : spaceBelow
  const maxHeight = Math.max(0, Math.round(Math.min(menu.height, available)))

  let top: number | null = null
  let bottom: number | null = null
  if (placement === 'top') {
    bottom = Math.max(margin, Math.round(viewport.height - anchor.top + gap))
  } else {
    const rawTop = Math.min(
      Math.max(margin, anchor.bottom + gap),
      Math.max(margin, viewport.height - margin)
    )
    top = Math.round(rawTop)
  }

  const maxLeft = Math.max(margin, viewport.width - margin - menu.width)
  const left = Math.round(Math.min(Math.max(margin, anchor.left), maxLeft))

  return { left, top, bottom, maxHeight, placement }
}

/** Roving focus index for menu Arrow/Home/End navigation. */
export function nextMenuIndex(key: string, currentIndex: number, count: number): number | null {
  if (count <= 0) return null
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key === 'ArrowDown') return currentIndex < 0 ? 0 : (currentIndex + 1) % count
  if (key === 'ArrowUp') return currentIndex <= 0 ? count - 1 : currentIndex - 1
  return null
}

export interface OverlayHostLike {
  ui?: {
    overlayRoot?: () => HTMLElement | null
  }
}

/**
 * Prefers the host-provided overlay root; falls back to document.body only
 * when the host returns null or throws (no document in SSR/workers).
 */
export function resolveOverlayRoot(client?: OverlayHostLike | null): HTMLElement | null {
  try {
    const hostRoot = client?.ui?.overlayRoot?.()
    if (hostRoot) return hostRoot
  } catch {
    // Older hosts or mocked SDKs may not expose ui.overlayRoot.
  }
  const doc = (globalThis as { document?: { body?: HTMLElement } }).document
  return doc?.body ?? null
}
