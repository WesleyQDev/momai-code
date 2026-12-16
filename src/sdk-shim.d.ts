export interface SDKResponse<T = unknown> {
  ok: boolean
  data?: T
  error?: string
  errorCode?: string
  message?: string
}

export interface OpenDirectoryOptions {
  title?: string
  buttonLabel?: string
  defaultPath?: string
}

export interface OpenDirectoryResult {
  canceled: boolean
  path?: string | null
}

export interface I18nModule {
  getLocale?(): string
  onLocaleChange?(handler: (locale: string) => void): (() => void) | void
  t?(
    key: string,
    fallbackOrVars?: string | Record<string, string | number>,
    vars?: Record<string, string | number>
  ): string
}

export interface MomAISDK {
  api: {
    get<T = unknown>(path: string, params?: Record<string, unknown>): Promise<SDKResponse<T>>
    post<T = unknown>(path: string, body?: unknown): Promise<SDKResponse<T>>
    put<T = unknown>(path: string, body?: unknown): Promise<SDKResponse<T>>
    delete<T = unknown>(path: string): Promise<SDKResponse<T>>
  }
  events: {
    subscribe<T = unknown>(type: string, handler: (data: T) => void): () => void
    unsubscribe(type: string, handler: (...args: unknown[]) => void): void
    once?<T = unknown>(type: string, handler: (data: T) => void): void
  }
  registry: {
    registerRenderer(type: string, component: unknown): void
    getRenderer?(type: string): unknown
    hasRenderer?(type: string): boolean
    listRendererTypes?(): string[]
    registerChatElement?(id: string, component: unknown, options?: Record<string, unknown>): void
  }
  chat?: {
    activateSkill?(skillId: string, threadId?: string): Promise<boolean>
    deactivateSkill?(skillId: string, threadId?: string): Promise<boolean>
  }
  ui?: {
    overlayRoot?(): HTMLElement | null
  }
  i18n?: I18nModule
  clipboard?: {
    read?(): Promise<unknown>
    writeText?(text: string): Promise<{ ok: boolean; error?: string }>
  }
  dialog?: {
    selectDirectory(options?: OpenDirectoryOptions): Promise<OpenDirectoryResult>
  }
  has?(method: string): boolean
}

export declare function getSDK(): MomAISDK
declare const sdk: MomAISDK
export default sdk

declare global {
  interface Window {
    api?: { getApiBaseUrl?: () => string }
    momaiAPI?: { getApiBaseUrl?: () => string }
  }
}
