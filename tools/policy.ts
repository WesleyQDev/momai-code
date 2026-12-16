import type { ToolContext, CodeStateManager } from '../core/types.ts'
const { evaluateCommandPolicy } = require('../core/rules-engine.ts')
const { resolveCommandRoot, getCommandAllowedRoots } = require('../core/perimeter.ts')

interface PolicyInstruction {
  policy: 'allow' | 'ask' | 'deny'
  ruleId?: string
  reason?: string
}

interface PolicyToolResult {
  ok: boolean
  instruction: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function respond(decision: PolicyInstruction): PolicyToolResult {
  return { ok: true, instruction: JSON.stringify(decision) }
}

function deny(reason: string): PolicyToolResult {
  return respond({ policy: 'deny', reason })
}

/**
 * Internal policy hook (`permission.policyTool` on `code_bash`): the host calls
 * it before executing a command and pauses for the user when the answer is
 * `ask`. The rules engine is this extension's domain; pausing, the approval
 * card and "allow always" grants belong to the host.
 *
 * The returned `ruleId` is the grant scope: the active project (or Home), the
 * matched rule/check class and, for baseline checks, the normalized target
 * class, so "allow always" never leaks across projects or across unrelated
 * commands. Malformed payloads and internal errors fail closed with `deny`.
 */
async function executeCodeCommandPolicy(
  args: unknown,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<PolicyToolResult> {
  try {
    if (!isPlainObject(args)) {
      return deny('Payload de política inválido.')
    }
    const tool = typeof args.tool === 'string' ? args.tool.trim() : ''
    if (!tool) {
      return deny('Campo tool ausente ou inválido no payload de política.')
    }
    if (!isPlainObject(args.args)) {
      return deny('Campo args ausente ou inválido no payload de política.')
    }
    const callArgs = args.args

    // Only the terminal tool is gated today; every other tool keeps the host
    // default (no permission declared).
    if (tool !== 'code_bash') {
      return respond({ policy: 'allow' })
    }

    if (callArgs.command !== undefined && typeof callArgs.command !== 'string') {
      return deny('Campo args.command inválido no payload de política.')
    }
    const command = typeof callArgs.command === 'string' ? callArgs.command.trim() : ''
    if (!command) {
      return respond({ policy: 'allow' })
    }

    const state = await stateManager.load()
    // Resolve the destination from the same call arguments the executor uses,
    // so the command is judged against the folder it will actually run in.
    const baseRoot = resolveCommandRoot(state, callArgs, context?.threadId)
    const result = evaluateCommandPolicy(command, state, {
      cwd: baseRoot.path,
      allowedRoots: getCommandAllowedRoots(state, baseRoot),
      shell: state?.settings?.shell
    })

    if (result.policy === 'allow') {
      return respond({ policy: 'allow' })
    }

    // A hard refusal (block rule or whole-tree delete) has no grant scope: no
    // card, no "allow always".
    if (result.policy === 'deny') {
      return respond({
        policy: 'deny',
        reason: result.reason || 'Comando bloqueado pelas regras do terminal'
      })
    }

    const scopeKey = result.grantScope || result.matchedRule?.id || 'ask:unscoped'
    return respond({
      policy: 'ask',
      ruleId: `${baseRoot.id}:${scopeKey}`,
      reason: result.reason || 'Comando sujeito a autorização'
    })
  } catch (err: unknown) {
    const message =
      err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message)
        : String(err)
    return deny(`Não foi possível avaliar a política do comando: ${message || 'erro interno'}`)
  }
}

module.exports = {
  executeCodeCommandPolicy
}
