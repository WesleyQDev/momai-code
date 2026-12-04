const fs = require('node:fs')
const path = require('node:path')
import type { CodeStateManager, ToolContext } from '../core/types.ts'
const { getCheckpoints, getCheckpointById } = require('../core/checkpoints.ts')
const {
  getAllAllowedRoots,
  isInsideOrEqual,
  resolveTargetRoot
} = require('../core/perimeter.ts')
const { countChangedLines, buildUnifiedDiff } = require('../core/diff.ts')

/** A turn that touches more files than this shows the first ones and a counter. */
const MAX_CARD_FILES = 100

interface ChangeFile {
  checkpointId: string
  path: string
  relativePath: string
  name: string
  added: number
  removed: number
  status: 'created' | 'modified' | 'deleted'
}

function relativeToRoot(root: { path: string }, filePath: string): string {
  try {
    return path.relative(root.path, filePath).split(path.sep).join('/')
  } catch {
    return path.basename(filePath)
  }
}

function resolveFileRoot(
  roots: Array<{ id: string; name: string; path: string; isHome: boolean }>,
  filePath: string,
  fallback: { id: string; name: string; path: string; isHome: boolean }
) {
  return roots.find((root) => isInsideOrEqual(filePath, root.path)) || fallback
}

/**
 * Host-only `chatHooks.onTurnEnd` tool: summarizes the files edited during the
 * turn window and returns a card the host attaches to the assistant message.
 * It never reaches the model tool surface.
 */
async function executeCodeTurnChanges(
  _args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const threadId = context?.threadId || 'default'
  const turnStartedAt = Number(context?.turnStartedAt)
  if (!Number.isFinite(turnStartedAt) || turnStartedAt <= 0) {
    return { ok: true, instruction: JSON.stringify({ changedFiles: 0, reason: 'no_turn_window' }) }
  }

  const checkpoints = getCheckpoints(threadId).filter(
    (checkpoint: { timestamp: number }) => checkpoint.timestamp >= turnStartedAt
  )
  if (checkpoints.length === 0) {
    return { ok: true, instruction: JSON.stringify({ changedFiles: 0 }) }
  }

  const state = await stateManager.load()
  const fallbackRoot = resolveTargetRoot(state, undefined, threadId)
  const roots = getAllAllowedRoots(state)

  // The first edit of each file in this turn holds the content from before the
  // turn; the file on disk now is the after state. Later edits in the turn are
  // already reflected there, so only the earliest checkpoint matters.
  const firstByFile = new Map<string, any>()
  for (const checkpoint of checkpoints) {
    const existing = firstByFile.get(checkpoint.filePath)
    if (!existing || checkpoint.timestamp < existing.timestamp) {
      firstByFile.set(checkpoint.filePath, checkpoint)
    }
  }

  const files: ChangeFile[] = []
  let totalAdded = 0
  let totalRemoved = 0

  for (const [filePath, checkpoint] of firstByFile) {
    let current: string | null = null
    try {
      if (fs.existsSync(filePath)) current = fs.readFileSync(filePath, 'utf-8')
    } catch {
      continue
    }

    const before: string | null =
      typeof checkpoint.previousContent === 'string' ? checkpoint.previousContent : null
    if (before === null && current === null) continue

    const changes = countChangedLines(before ?? '', current ?? '')
    if (changes.added === 0 && changes.removed === 0) continue

    const root = resolveFileRoot(roots, filePath, fallbackRoot)
    const relativePath = relativeToRoot(root, filePath) || path.basename(filePath)
    files.push({
      checkpointId: checkpoint.id,
      path: filePath,
      relativePath,
      name: path.basename(filePath),
      added: changes.added,
      removed: changes.removed,
      status:
        before === null ? 'created' : current === null ? 'deleted' : 'modified'
    })
    totalAdded += changes.added
    totalRemoved += changes.removed
  }

  if (files.length === 0) {
    return { ok: true, instruction: JSON.stringify({ changedFiles: 0 }) }
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  const shown = files.slice(0, MAX_CARD_FILES)
  const truncatedFiles = Math.max(0, files.length - shown.length)

  return {
    ok: true,
    structuredResponse: {
      type: 'momai-code-changes',
      data: {
        files: shown,
        totalAdded,
        totalRemoved,
        changedFiles: files.length,
        truncatedFiles,
        project: fallbackRoot.isHome
          ? null
          : { id: fallbackRoot.id, name: fallbackRoot.name, path: fallbackRoot.path },
        threadId
      }
    },
    instruction: JSON.stringify({
      changedFiles: files.length,
      totalAdded,
      totalRemoved
    })
  }
}

/**
 * Route tool behind `/extensions/momai-code/changes`: builds the review diff of
 * one file edited in a past turn. Input is a checkpoint id, never a path, so the
 * renderer can only review files the extension itself recorded.
 */
async function executeCodeChanges(
  args: Record<string, any>,
  stateManager: CodeStateManager
): Promise<any> {
  const action = String(args?.action || 'diff')
  if (action !== 'diff') {
    return { ok: false, error: `Ação desconhecida para changes: '${action}'.` }
  }

  const checkpoint = getCheckpointById(String(args?.checkpointId || ''))
  if (!checkpoint) {
    return { ok: false, error: 'Checkpoint de alteração não encontrado.' }
  }

  const state = await stateManager.load()
  const roots = getAllAllowedRoots(state)
  if (!roots.some((root: { path: string }) => isInsideOrEqual(checkpoint.filePath, root.path))) {
    return { ok: false, error: 'Arquivo fora do perímetro autorizado atual.' }
  }

  let current: string | null = null
  try {
    if (fs.existsSync(checkpoint.filePath)) {
      current = fs.readFileSync(checkpoint.filePath, 'utf-8')
    }
  } catch {
    return { ok: false, error: 'Não foi possível ler o arquivo para revisar.' }
  }

  const before: string =
    typeof checkpoint.previousContent === 'string' ? checkpoint.previousContent : ''
  const result = buildUnifiedDiff(before, current ?? '')
  return {
    ok: true,
    path: checkpoint.filePath,
    status:
      checkpoint.previousContent === null
        ? 'created'
        : current === null
          ? 'deleted'
          : 'modified',
    ...result
  }
}

module.exports = {
  executeCodeTurnChanges,
  executeCodeChanges
}
