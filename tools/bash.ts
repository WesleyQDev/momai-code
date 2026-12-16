import type { ToolContext, CodeStateManager } from '../core/types.ts'
const { resolveCommandRoot, getCommandAllowedRoots } = require('../core/perimeter.ts')
const { evaluateCommandPolicy } = require('../core/rules-engine.ts')
const { runProcess, buildRunEnv } = require('../core/process-runner.ts')
const { startBackgroundProcess } = require('../core/processes.ts')

interface BashToolResult {
  ok: boolean
  error?: string
  instruction?: string
}

interface StartedProcessInfo {
  id: string
  pid: number
  file: string
  shell: string
}

interface RunProcessResult {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  cwd: string
  timedOut: boolean
  shell: string
  background?: StartedProcessInfo
}

/**
 * Runs a shell command in the active project root.
 *
 * Dangerous commands are handled by the host permission gate before this code
 * runs: `code_bash` declares `permission.policyTool = code_command_policy`, the
 * host asks the user when a terminal rule matches and only then executes the
 * call. As defense in depth the executor re-evaluates the command and refuses
 * any hard `deny` (block rules, whole-tree deletes) even if the gate was
 * bypassed or the state changed after approval.
 *
 * `background: true` starts the command detached and returns at once with a
 * shellID; `code_process` lists, reads and stops those processes.
 */
async function executeCodeBash(
  args: Record<string, unknown>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<BashToolResult> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'Argumentos inválidos.' }
  }
  const rawCommand = (args as Record<string, unknown>).command
  const command = typeof rawCommand === 'string' ? rawCommand.trim() : ''
  if (!command) {
    return {
      ok: false,
      error: 'Parâmetro obrigatório ausente: command.'
    }
  }

  const rawTimeout = (args as Record<string, unknown>).timeoutMs
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : undefined
  const background = (args as Record<string, unknown>).background === true
  const threadId = context?.threadId

  const state = await stateManager.load()
  const baseRoot = resolveCommandRoot(state, args, threadId)

  // Defense in depth: never execute a hard-denied command even if the host
  // gate was skipped or the state changed between policy and execution.
  const policy = evaluateCommandPolicy(command, state, {
    cwd: baseRoot.path,
    allowedRoots: getCommandAllowedRoots(state, baseRoot),
    shell: state?.settings?.shell
  })
  if (policy.policy === 'deny') {
    return {
      ok: false,
      error: policy.reason || 'Comando bloqueado pelas regras de segurança do terminal.'
    }
  }

  // Update lastUsedAt if running inside a defined project (throttle save to once every 5 minutes)
  if (!baseRoot.isHome) {
    const proj = (state.projects || []).find((p) => p.id === baseRoot.id)
    if (proj) {
      const lastUsedMs = proj.lastUsedAt ? new Date(proj.lastUsedAt).getTime() : 0
      if (Date.now() - lastUsedMs > 5 * 60 * 1000) {
        proj.lastUsedAt = new Date().toISOString()
        await stateManager.save(state)
      }
    }
  }

  if (background) {
    const started: StartedProcessInfo = startBackgroundProcess(command, baseRoot.path, {
      shellPreference: state.settings.shell,
      threadId,
      env: buildRunEnv(process.env)
    })

    const payload = {
      ok: true,
      status: 'running',
      shellID: started.id,
      pid: started.pid,
      base: baseRoot.name,
      cwd: baseRoot.path,
      shell: started.shell,
      outputFile: started.file,
      hint:
        'Rodando em segundo plano. Não fique consultando; siga a conversa. ' +
        'Use code_process com action "list", "output" ou "stop" quando precisar.'
    }

    return { ok: true, instruction: JSON.stringify(payload) }
  }

  const result: RunProcessResult = await runProcess(command, baseRoot.path, {
    timeoutMs: timeoutMs || state.settings.defaultTimeoutMs,
    shellPreference: state.settings.shell,
    threadId
  })

  const responsePayload: Record<string, unknown> = {
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    base: baseRoot.name,
    cwd: result.cwd,
    platform: process.platform,
    shell: result.shell,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    stdout: result.stdout,
    stderr: result.stderr
  }

  // A command that outlived its timeout keeps running instead of dying: report
  // it as a background process so the agent never assumes it was killed.
  if (result.background) {
    responsePayload.status = 'running'
    responsePayload.shellID = result.background.id
    responsePayload.pid = result.background.pid
    responsePayload.outputFile = result.background.file
    responsePayload.hint =
      'Passou do tempo limite e continua rodando em segundo plano. ' +
      'Use code_process para ver a saída ou encerrar.'
  }

  return {
    ok: result.exitCode === 0,
    instruction: JSON.stringify(responsePayload)
  }
}

module.exports = {
  executeCodeBash
}
