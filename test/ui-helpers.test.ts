import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sdkState = vi.hoisted(() => ({
  registry: { registerRenderer: vi.fn() } as
    | { registerRenderer: (type: string, component: unknown) => void }
    | undefined,
  sdkThrows: false
}))

vi.mock('momai:sdk', () => ({
  default: {},
  getSDK: () => {
    if (sdkState.sdkThrows) throw new Error('SDK unavailable')
    return {
      registry: sdkState.registry,
      i18n: {
        getLocale: () => 'pt-BR',
        onLocaleChange: () => () => {}
      }
    }
  }
}))

import {
  CHANGES_RENDERER_TYPE,
  EXTENSION_ID,
  computeMenuPosition,
  extensionRoute,
  nextMenuIndex,
  registerRenderer,
  resolveOverlayRoot,
  selectDirectorySafely
} from '../src/registry-bridge.ts'

type RegistryGlobal = typeof globalThis & {
  __skillRendererRegistry?: { registerRenderer?: (type: string, component: unknown) => void }
}

function setRendererShim(shim: RegistryGlobal['__skillRendererRegistry']): void {
  const g = globalThis as RegistryGlobal
  if (shim) g.__skillRendererRegistry = shim
  else delete g.__skillRendererRegistry
}

describe('registry bridge helpers', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    sdkState.registry = { registerRenderer: vi.fn() }
    sdkState.sdkThrows = false
    setRendererShim(undefined)
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    setRendererShim(undefined)
    warnSpy.mockRestore()
    vi.unstubAllGlobals()
  })

  it('exports the extension id and changes renderer type', () => {
    expect(EXTENSION_ID).toBe('momai-code')
    expect(CHANGES_RENDERER_TYPE).toBe('momai-code-changes')
  })

  it('builds extension routes from the shared id or an injected id', () => {
    expect(extensionRoute('/settings')).toBe('/extensions/momai-code/settings')
    expect(extensionRoute('changes')).toBe('/extensions/momai-code/changes')
    expect(extensionRoute('/processes', '/momai-code/')).toBe('/extensions/momai-code/processes')
    expect(extensionRoute('/processes', 'other-ext')).toBe('/extensions/other-ext/processes')
  })

  it('registers a renderer once per component instance', () => {
    const register = vi.fn()
    sdkState.registry = { registerRenderer: register }
    const component = () => null
    expect(registerRenderer('card', component)).toBe(true)
    expect(registerRenderer('card', component)).toBe(true)
    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith('card', component)

    expect(registerRenderer('other-card', component)).toBe(true)
    expect(register).toHaveBeenCalledTimes(2)

    const reloadedComponent = () => null
    expect(registerRenderer('card', reloadedComponent)).toBe(true)
    expect(register).toHaveBeenCalledTimes(3)
  })

  it('falls back to the global shim and logs when both registries fail', () => {
    const shimRegister = vi.fn()
    setRendererShim({ registerRenderer: shimRegister })
    sdkState.sdkThrows = true
    const component = () => null
    expect(registerRenderer('card', component)).toBe(true)
    expect(shimRegister).toHaveBeenCalledWith('card', component)

    setRendererShim(undefined)
    const failed = registerRenderer('missing', () => null)
    expect(failed).toBe(false)
    expect(warnSpy).toHaveBeenCalled()
  })

  it('distinguishes chosen, canceled and unavailable folder dialogs', async () => {
    expect(await selectDirectorySafely(undefined, {})).toEqual({ status: 'unavailable' })
    expect(
      await selectDirectorySafely(
        { selectDirectory: async () => ({ canceled: false, path: '  C:\\proj  ' }) },
        {}
      )
    ).toEqual({ status: 'picked', path: 'C:\\proj' })
    expect(
      await selectDirectorySafely(
        { selectDirectory: async () => ({ canceled: true, path: 'C:\\ignored' }) },
        {}
      )
    ).toEqual({ status: 'canceled' })
    expect(
      await selectDirectorySafely(
        { selectDirectory: async () => ({ canceled: false, path: null }) },
        {}
      )
    ).toEqual({ status: 'canceled' })
    expect(
      await selectDirectorySafely(
        {
          selectDirectory: async () => {
            throw new Error('unsupported')
          }
        },
        {}
      )
    ).toEqual({ status: 'unavailable' })
  })

  it('positions menus above or below and clamps them to the viewport', () => {
    const top = computeMenuPosition(
      { top: 500, bottom: 530, left: 100, right: 200 },
      { width: 220, height: 200 },
      { width: 1000, height: 800 },
      { prefer: 'top' }
    )
    expect(top).toMatchObject({ placement: 'top', left: 100, top: null, maxHeight: 200 })
    expect(top.bottom).toBe(306)

    const flipped = computeMenuPosition(
      { top: 120, bottom: 150, left: 950, right: 1000 },
      { width: 240, height: 220 },
      { width: 1000, height: 800 },
      { prefer: 'top' }
    )
    expect(flipped).toMatchObject({ placement: 'bottom', left: 752, top: 156, maxHeight: 220 })

    const clampedTop = computeMenuPosition(
      { top: 760, bottom: 790, left: 20, right: 80 },
      { width: 300, height: 320 },
      { width: 1000, height: 800 },
      { prefer: 'bottom' }
    )
    expect(clampedTop.placement).toBe('top')
    expect(clampedTop.top).toBeNull()
    expect(clampedTop.bottom).toBe(46)

    const shortViewport = computeMenuPosition(
      { top: 150, bottom: 170, left: 10, right: 60 },
      { width: 200, height: 200 },
      { width: 400, height: 300 },
      { prefer: 'top', gap: 6, margin: 8 }
    )
    expect(shortViewport.placement).toBe('top')
    expect(shortViewport.maxHeight).toBe(136)
  })

  it('navigates menu items with Arrow/Home/End keys', () => {
    expect(nextMenuIndex('ArrowDown', -1, 3)).toBe(0)
    expect(nextMenuIndex('ArrowDown', 0, 3)).toBe(1)
    expect(nextMenuIndex('ArrowDown', 2, 3)).toBe(0)
    expect(nextMenuIndex('ArrowUp', 0, 3)).toBe(2)
    expect(nextMenuIndex('ArrowUp', 2, 3)).toBe(1)
    expect(nextMenuIndex('Home', 2, 3)).toBe(0)
    expect(nextMenuIndex('End', 0, 3)).toBe(2)
    expect(nextMenuIndex('Enter', 0, 3)).toBeNull()
    expect(nextMenuIndex('ArrowDown', 0, 0)).toBeNull()
  })

  it('resolves the host overlay root and falls back to document.body', () => {
    const hostRoot = {} as HTMLElement
    expect(resolveOverlayRoot({ ui: { overlayRoot: () => hostRoot } })).toBe(hostRoot)
    expect(resolveOverlayRoot({ ui: { overlayRoot: () => null } })).toBeNull()

    const body = {} as HTMLElement
    vi.stubGlobal('document', { body })
    expect(resolveOverlayRoot({ ui: { overlayRoot: () => null } })).toBe(body)
    expect(
      resolveOverlayRoot({
        ui: {
          overlayRoot: () => {
            throw new Error('no overlay root')
          }
        }
      })
    ).toBe(body)
  })
})
