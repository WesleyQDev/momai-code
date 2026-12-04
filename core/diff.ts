/**
 * Line-level diff helpers shared by edit feedback and the turn change card.
 *
 * The counts are intentionally cheap (common prefix/suffix plus an LCS on the
 * remaining window) because every edit reports them. The unified diff is only
 * built on demand for a file the user asked to review.
 */

interface ChangeCount {
  added: number
  removed: number
}

interface UnifiedDiffResult {
  diff: string
  added: number
  removed: number
  tooLarge: boolean
  truncated: boolean
}

type DiffOpType = 'same' | 'add' | 'del'

interface DiffOp {
  type: DiffOpType
  text: string
}

/** Beyond this many DP cells a diff is refused instead of freezing the worker. */
const MAX_DP_CELLS = 2_000_000
/** Review payload cap: enough for a normal file, never a whole generated bundle. */
const MAX_DIFF_CHARS = 120_000
const CONTEXT_LINES = 3

function splitLines(text: string): string[] {
  const normalized = String(text || '').replace(/\r\n/g, '\n')
  if (normalized === '') return []
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

interface CommonWindow {
  prefix: number
  endA: number
  endB: number
}

function commonWindow(a: string[], b: string[]): CommonWindow {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++

  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= prefix && endB >= prefix && a[endA] === b[endB]) {
    endA--
    endB--
  }

  return { prefix, endA, endB }
}

function countChangedLines(before: string, after: string): ChangeCount {
  const a = splitLines(before)
  const b = splitLines(after)
  if (a.length === 0) return { added: b.length, removed: 0 }
  if (b.length === 0) return { added: 0, removed: a.length }

  const { prefix, endA, endB } = commonWindow(a, b)
  const rows = endA - prefix + 1
  const cols = endB - prefix + 1
  if (rows <= 0) return { added: cols, removed: 0 }
  if (cols <= 0) return { added: 0, removed: rows }

  if (rows * cols > MAX_DP_CELLS) {
    return { added: cols, removed: rows }
  }

  let previous = new Uint32Array(cols + 1)
  for (let i = rows - 1; i >= 0; i--) {
    const current = new Uint32Array(cols + 1)
    const rowA = a[prefix + i]
    for (let j = cols - 1; j >= 0; j--) {
      current[j] =
        rowA === b[prefix + j]
          ? previous[j + 1] + 1
          : Math.max(previous[j], current[j + 1])
    }
    previous = current
  }

  const lcs = previous[0]
  return { added: cols - lcs, removed: rows - lcs }
}

function buildOps(a: string[], b: string[]): DiffOp[] {
  const rows = a.length
  const cols = b.length
  const dp: Uint32Array[] = new Array(rows + 1)
  for (let i = rows; i >= 0; i--) dp[i] = new Uint32Array(cols + 1)

  for (let i = rows - 1; i >= 0; i--) {
    const row = dp[i]
    const next = dp[i + 1]
    const rowA = a[i]
    for (let j = cols - 1; j >= 0; j--) {
      row[j] =
        rowA === b[j] ? next[j + 1] + 1 : Math.max(next[j], row[j + 1])
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (a[i] === b[j]) {
      ops.push({ type: 'same', text: a[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', text: a[i] })
      i++
    } else {
      ops.push({ type: 'add', text: b[j] })
      j++
    }
  }
  while (i < rows) {
    ops.push({ type: 'del', text: a[i] })
    i++
  }
  while (j < cols) {
    ops.push({ type: 'add', text: b[j] })
    j++
  }
  return ops
}

function buildUnifiedDiff(before: string, after: string): UnifiedDiffResult {
  const a = splitLines(before)
  const b = splitLines(after)
  const counts = countChangedLines(before, after)
  const { prefix, endA, endB } = commonWindow(a, b)
  const middleA = a.slice(prefix, endA + 1)
  const middleB = b.slice(prefix, endB + 1)

  if (middleA.length * middleB.length > MAX_DP_CELLS) {
    return { diff: '', added: counts.added, removed: counts.removed, tooLarge: true, truncated: false }
  }

  // Equal prefix/suffix lines stay outside the DP; a large file with a local
  // edit still gets a small, reviewable hunk.
  const ops: DiffOp[] = []
  for (let index = 0; index < prefix; index++) {
    ops.push({ type: 'same', text: a[index] })
  }
  ops.push(...buildOps(middleA, middleB))
  for (let index = endA + 1; index < a.length; index++) {
    ops.push({ type: 'same', text: a[index] })
  }

  const changed: number[] = []
  for (let index = 0; index < ops.length; index++) {
    if (ops[index].type !== 'same') changed.push(index)
  }
  if (changed.length === 0) {
    return { diff: '', added: 0, removed: 0, tooLarge: false, truncated: false }
  }

  // Position before each op, so a hunk can report 1-based start lines.
  const oldBefore = new Array<number>(ops.length + 1)
  const newBefore = new Array<number>(ops.length + 1)
  let oldPos = 0
  let newPos = 0
  for (let index = 0; index < ops.length; index++) {
    oldBefore[index] = oldPos
    newBefore[index] = newPos
    if (ops[index].type !== 'add') oldPos++
    if (ops[index].type !== 'del') newPos++
  }
  oldBefore[ops.length] = oldPos
  newBefore[ops.length] = newPos

  const ranges: Array<[number, number]> = []
  for (const index of changed) {
    const start = Math.max(0, index - CONTEXT_LINES)
    const end = Math.min(ops.length, index + CONTEXT_LINES + 1)
    const last = ranges[ranges.length - 1]
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end)
    } else {
      ranges.push([start, end])
    }
  }

  const out: string[] = []
  let size = 0
  let truncated = false
  for (const [start, end] of ranges) {
    const oldCount = oldBefore[end] - oldBefore[start]
    const newCount = newBefore[end] - newBefore[start]
    const oldStart = oldCount === 0 ? oldBefore[start] : oldBefore[start] + 1
    const newStart = newCount === 0 ? newBefore[start] : newBefore[start] + 1
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let index = start; index < end; index++) {
      const op = ops[index]
      const prefix = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' '
      const line = `${prefix}${op.text}`
      out.push(line)
      size += line.length + 1
      if (size > MAX_DIFF_CHARS) {
        truncated = true
        break
      }
    }
    if (truncated) break
  }

  return {
    diff: out.join('\n'),
    added: counts.added,
    removed: counts.removed,
    tooLarge: false,
    truncated
  }
}

module.exports = {
  splitLines,
  countChangedLines,
  buildUnifiedDiff
}
