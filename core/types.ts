export interface ProjectDefinition {
  id: string
  name: string
  path: string
  addedBy: 'page' | 'chat'
  createdAt: string
  lastUsedAt?: string
}

export interface PendingProjectRequest {
  id: string
  name: string
  path: string
  createdAt: string
  expiresAt: string
}

/**
 * What a matching rule does to a command:
 * - `allow`: runs without asking;
 * - `ask`: the app pauses and asks the user (allow once / allow always / deny);
 * - `block`: refused outright, with no approval card.
 */
export type TerminalRuleAction = 'allow' | 'ask' | 'block'

export interface TerminalRule {
  id: string
  pattern: string
  action: TerminalRuleAction
  enabled: boolean
  group?: 'delete' | 'disk' | 'git' | 'database' | 'system' | 'publish' | 'infra' | 'custom'
  source?: 'preset' | 'learned' | 'user'
}

/**
 * Legacy single-use command grants. Approvals are now decided and remembered by
 * the host permission gate ("allow always" grants), so nothing new is written
 * here; the field stays so previously stored states keep loading cleanly.
 */
export interface SingleUseGrant {
  id: string
  exactCommand: string
  expiresAt: string
}

export interface MomAiCodeSettings {
  shell: 'auto' | 'powershell' | 'cmd' | 'bash' | 'sh'
  defaultTimeoutMs: number
}

export interface MomAiCodeStorageState {
  version: 4
  projects: ProjectDefinition[]
  pendingRequests: PendingProjectRequest[]
  activeProjects: Record<string, string> // threadId -> projectId
  /** Last project picked in the chat selector; new empty sessions inherit it. */
  lastChatProjectId?: string
  /** JSON `[threadId, projectId]` key -> epoch ms of the last AGENTS.md attachment. */
  instructionAttachments?: Record<string, number>
  terminalRules: TerminalRule[]
  /** Legacy (host-owned grants now); kept for stored-state compatibility. */
  singleUseGrants: SingleUseGrant[]
  settings: MomAiCodeSettings
}

export interface StorageBridge {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type StorageErrorCode =
  | 'storage_invalid_bridge'
  | 'storage_not_loaded'
  | 'storage_read_failed'
  | 'storage_write_failed'
  | 'storage_corrupt'
  | 'storage_future_version'
  | 'storage_write_blocked'

export interface CodeStateManager {
  load(forceRefresh?: boolean): Promise<MomAiCodeStorageState>
  save(state: MomAiCodeStorageState): Promise<void>
  mutate<T>(mutator: (draft: MomAiCodeStorageState) => T | Promise<T>): Promise<T>
  getState(): MomAiCodeStorageState
  setBridge(storageBridge: StorageBridge): void
}

export interface FileCheckpoint {
  id: string
  threadId: string
  messageId?: string
  timestamp: number
  filePath: string
  previousContent: string | null
  /** Project/root context captured when the edit was recorded (optional for legacy data). */
  projectId?: string
  projectPath?: string
  rootPath?: string
}

export interface CheckpointMetadata {
  projectId?: string
  projectPath?: string
  rootPath?: string
}

export interface RollbackOptions {
  messageId?: string
  timestamp?: string | number
  /** When provided, every restore target is revalidated against the current perimeter. */
  state?: MomAiCodeStorageState
}

export interface RollbackErrorInfo {
  filePath: string
  error: string
}

export interface RollbackResult {
  restoredCount: number
  restoredFiles: string[]
  failedCount: number
  failedFiles: string[]
  errors: RollbackErrorInfo[]
}

/**
 * Working copy of a file the user attached to the current message. The host
 * stages the attachment and hands these paths to every extension tool call;
 * they are read-only for the current turn and do not grant project access.
 */
export interface TurnAttachment {
  id?: string
  name?: string
  mimeType?: string
  size?: number
  /** Absolute path of the host-owned working copy. */
  path?: string
  kind?: 'image' | 'file'
}

export interface ToolContext {
  toolName: string
  args: Record<string, any>
  threadId?: string
  /** Trusted message id supplied by the host for the current turn, when available. */
  messageId?: string
  /** Epoch ms when the current chat turn started (turn-end hooks only). */
  turnStartedAt?: number
  /** Attachments of the current message, exposed as read-only source paths. */
  attachments?: TurnAttachment[]
  momai?: {
    storage?: StorageBridge
    attachments?: TurnAttachment[]
    log?: (msg: string) => void
    sendEvent?: (type: string, data: any) => void
    sendStructuredResponse?: (data: any) => void
  }
}
