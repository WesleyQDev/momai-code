const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const cp = require('node:child_process')
import type {
  ToolContext,
  ProjectDefinition,
  TerminalRule,
  TerminalRuleAction,
  CodeStateManager,
  MomAiCodeSettings
} from '../core/types.ts'
const { getHomeRoot } = require('../core/perimeter.ts')
const {
  DEFAULT_PRESET_RULES,
  MAX_TERMINAL_RULES,
  MAX_RULE_PATTERN_LENGTH,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS
} = require('../core/storage.ts')
const { resolveWindowsPowerShell } = require('../core/shell.ts')
const {
  MAX_PROJECTS,
  errorMessage,
  inspectProjectDirectory,
  pathKey,
  getHomeInfo,
  findProjectByPath,
  validateExplicitProjectName,
  nextUniqueProjectName,
  createProjectRecord,
  persistState,
  tryAttachProjectInstructions,
  logTolerant
} = require('../tools/projects.ts')

const MAX_RULE_ID_LENGTH = 128
const RULE_GROUPS = ['delete', 'disk', 'git', 'database', 'system', 'publish', 'infra', 'custom']
const RULE_SOURCES = ['preset', 'learned', 'user']

interface AddProjectResult {
  ok: boolean
  message?: string
  error?: string
  project?: ProjectDefinition
}

interface RuleListValidation {
  ok: boolean
  rules?: TerminalRule[]
  error?: string
}

function addProjectToState(
  rawPath: unknown,
  rawName: unknown,
  state: any
): AddProjectResult {
  const inspected = inspectProjectDirectory(rawPath)
  if (!inspected.ok) {
    switch (inspected.code) {
      case 'empty':
        return { ok: false, error: 'Caminho do projeto é obrigatório.' }
      case 'relative':
        return { ok: false, error: 'O caminho do projeto deve ser absoluto.' }
      case 'missing':
        return {
          ok: false,
          error: `O caminho informado não existe no sistema: '${inspected.input}'.`
        }
      case 'not-directory':
        return {
          ok: false,
          error: `O caminho informado não é um diretório: '${inspected.input}'.`
        }
      case 'system-directory':
        return {
          ok: false,
          error: `Por segurança, '${inspected.input}' não pode ser adicionado como projeto (${inspected.detail || 'diretório do sistema'}).`
        }
      default:
        return {
          ok: false,
          error: `Não foi possível validar o caminho informado: '${inspected.input}'. ${
            inspected.detail || ''
          }`.trim()
        }
    }
  }

  if (!Array.isArray(state.projects)) state.projects = []

  const homeInfo = getHomeInfo()
  if (pathKey(inspected.canonical) === pathKey(homeInfo.canonical)) {
    return { ok: false, error: 'A pasta pessoal (Home) já é a base padrão da extensão.' }
  }

  const existing = findProjectByPath(state.projects, inspected.canonical)
  if (existing) {
    return {
      ok: true,
      message: `Projeto '${existing.name}' selecionado com sucesso!`,
      project: existing
    }
  }

  if (state.projects.length >= MAX_PROJECTS) {
    return {
      ok: false,
      error: `Limite de ${MAX_PROJECTS} projetos cadastrados atingido. Remova um projeto antes de adicionar outro.`
    }
  }

  const explicit = validateExplicitProjectName(rawName)
  if (explicit.error) return { ok: false, error: explicit.error }

  let name: string
  if (explicit.provided) {
    const duplicate = state.projects.some(
      (project: any) =>
        String(project?.name || '').toLowerCase() === explicit.name.toLowerCase()
    )
    if (duplicate) {
      return { ok: false, error: `Já existe um projeto cadastrado com o nome '${explicit.name}'.` }
    }
    name = explicit.name
  } else {
    const fallbackBase = path.basename(inspected.canonical) || 'Projeto'
    name = nextUniqueProjectName(state.projects, fallbackBase)
  }

  const newProj = createProjectRecord(inspected.canonical, name, 'page')
  state.projects.push(newProj)
  return {
    ok: true,
    message: `Projeto '${newProj.name}' adicionado com sucesso!`,
    project: newProj
  }
}

function snapshotState(state: any) {
  return {
    projects: (state.projects || []).map((project: any) => ({ ...project })),
    pendingRequests: (state.pendingRequests || []).map((request: any) => ({ ...request })),
    activeProjects: { ...(state.activeProjects || {}) },
    lastChatProjectId: state.lastChatProjectId,
    hasLastChatProjectId: Object.prototype.hasOwnProperty.call(state, 'lastChatProjectId'),
    terminalRules: (state.terminalRules || []).map((rule: any) => ({ ...rule })),
    settings: { ...(state.settings || {}) }
  }
}

function restoreState(state: any, snapshot: any): void {
  if (Array.isArray(state.projects)) {
    state.projects.splice(0, state.projects.length, ...snapshot.projects)
  } else {
    state.projects = snapshot.projects.slice()
  }
  if (Array.isArray(state.pendingRequests)) {
    state.pendingRequests.splice(0, state.pendingRequests.length, ...snapshot.pendingRequests)
  } else {
    state.pendingRequests = snapshot.pendingRequests.slice()
  }
  state.activeProjects = { ...snapshot.activeProjects }
  if (snapshot.hasLastChatProjectId) {
    state.lastChatProjectId = snapshot.lastChatProjectId
  } else {
    delete state.lastChatProjectId
  }
  if (Array.isArray(state.terminalRules)) {
    state.terminalRules.splice(0, state.terminalRules.length, ...snapshot.terminalRules)
  } else {
    state.terminalRules = snapshot.terminalRules.slice()
  }
  state.settings = { ...snapshot.settings }
}

async function persistWithRollback(
  stateManager: CodeStateManager,
  state: any,
  snapshot: any
): Promise<string | null> {
  const saveError = await persistState(stateManager, state)
  if (saveError) restoreState(state, snapshot)
  return saveError
}

function getGitBranch(projectPath: string): string | null {
  try {
    if (!projectPath || typeof projectPath !== 'string') return null
    if (!fs.existsSync(projectPath)) return null

    let gitDir = path.join(projectPath, '.git')
    if (!fs.existsSync(gitDir)) return null

    const stat = fs.statSync(gitDir)
    if (!stat.isDirectory()) {
      // Arquivo .git (submódulo ou worktree): "gitdir: <path>"
      const content = fs.readFileSync(gitDir, 'utf-8')
      const match = content.match(/gitdir:\s*(.+)/i)
      if (match) {
        let target = match[1].trim()
        if (!path.isAbsolute(target)) {
          target = path.resolve(projectPath, target)
        }
        gitDir = target
      } else {
        return null
      }
    }

    const headFile = path.join(gitDir, 'HEAD')
    if (!fs.existsSync(headFile)) return null

    const headContent = fs.readFileSync(headFile, 'utf-8').trim()
    const refMatch = headContent.match(/^ref:\s*refs\/heads\/(.+)$/)
    if (refMatch) {
      return refMatch[1].trim()
    }
    // detached head ou sha
    if (/^[0-9a-f]{7,40}$/i.test(headContent)) {
      return headContent.slice(0, 7)
    }
    return null
  } catch {
    // Not a readable git repository: report no branch.
    return null
  }
}

function validateRuleList(rules: unknown): RuleListValidation {
  if (!Array.isArray(rules)) return { ok: false, error: 'Lista de regras inválida.' }
  if (rules.length > MAX_TERMINAL_RULES) {
    return {
      ok: false,
      error: `Limite de ${MAX_TERMINAL_RULES} regras excedido.`
    }
  }

  const seenIds = new Set<string>()
  const sanitized: TerminalRule[] = []

  for (let index = 0; index < rules.length; index++) {
    const raw = rules[index]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `Regra inválida na posição ${index + 1}.` }
    }

    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!id || id.length > MAX_RULE_ID_LENGTH) {
      return { ok: false, error: `Regra inválida na posição ${index + 1}: id inválido.` }
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Regra duplicada na lista: '${id}'.` }
    }
    seenIds.add(id)

    const pattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : ''
    if (!pattern || pattern.length > MAX_RULE_PATTERN_LENGTH) {
      return {
        ok: false,
        error: `Regra inválida na posição ${index + 1}: padrão inválido.`
      }
    }

    const action = raw.action
    if (action !== 'allow' && action !== 'ask' && action !== 'block') {
      return {
        ok: false,
        error: `Regra inválida na posição ${index + 1}: ação inválida.`
      }
    }

    if (typeof raw.enabled !== 'boolean') {
      return {
        ok: false,
        error: `Regra inválida na posição ${index + 1}: enabled deve ser booleano.`
      }
    }

    const rule: TerminalRule = {
      id,
      pattern,
      action: action as TerminalRuleAction,
      enabled: raw.enabled
    }

    if (raw.group !== undefined) {
      if (typeof raw.group !== 'string' || !RULE_GROUPS.includes(raw.group)) {
        return {
          ok: false,
          error: `Regra inválida na posição ${index + 1}: grupo inválido.`
        }
      }
      rule.group = raw.group
    }

    if (raw.source !== undefined) {
      if (typeof raw.source !== 'string' || !RULE_SOURCES.includes(raw.source)) {
        return {
          ok: false,
          error: `Regra inválida na posição ${index + 1}: origem inválida.`
        }
      }
      rule.source = raw.source
    }

    sanitized.push(rule)
  }

  return { ok: true, rules: sanitized }
}

async function executeCodeSettings(
  args: Record<string, any>,
  stateManager: CodeStateManager,
  context?: ToolContext
): Promise<any> {
  const action = String(args.action || 'get').toLowerCase()
  const state = await stateManager.load()
  const home = getHomeRoot()
  const snapshot = snapshotState(state)

  if (action === 'get') {
    return {
      ok: true,
      home,
      projects: state.projects,
      terminalRules: state.terminalRules,
      settings: state.settings
    }
  }

  if (action === 'get_chat_project') {
    const threadId = String(args.threadId || 'default')
    if (!state.activeProjects) state.activeProjects = {}
    let activeId = state.activeProjects[threadId]
    let inherited = false
    let activeProject: ProjectDefinition | null = null
    let gitBranch: string | null = null

    // A session that has never picked a project inherits the last chat selection.
    if (!activeId && state.lastChatProjectId) {
      const last = (state.projects || []).find(
        (project: any) => project.id === state.lastChatProjectId
      )
      if (last) {
        state.activeProjects[threadId] = last.id
        const saveError = await persistWithRollback(stateManager, state, snapshot)
        if (saveError) return { ok: false, error: saveError }
        await tryAttachProjectInstructions(
          stateManager,
          state,
          { threadId, project: last, force: true },
          context
        )
        activeId = last.id
        inherited = true
      } else {
        delete state.lastChatProjectId
        const saveError = await persistWithRollback(stateManager, state, snapshot)
        if (saveError) return { ok: false, error: saveError }
      }
    }

    if (activeId && activeId !== 'home') {
      const found = (state.projects || []).find((project: any) => project.id === activeId)
      if (found) {
        activeProject = found
        gitBranch = getGitBranch(found.path)
      } else {
        // Dangling active id (project removed): treat as Home and clear it.
        delete state.activeProjects[threadId]
        if (state.lastChatProjectId === activeId) delete state.lastChatProjectId
        const saveError = await persistWithRollback(stateManager, state, snapshot)
        if (saveError) return { ok: false, error: saveError }
      }
    }

    return {
      ok: true,
      activeProject,
      gitBranch,
      inherited,
      projects: state.projects
    }
  }

  if (action === 'set_chat_project') {
    const threadId = String(args.threadId || 'default')
    const projectId = String(args.projectId || '').trim()

    if (!state.activeProjects) state.activeProjects = {}

    if (!projectId || projectId === 'home' || projectId === 'none') {
      delete state.activeProjects[threadId]
      delete state.lastChatProjectId
      const saveError = await persistWithRollback(stateManager, state, snapshot)
      if (saveError) return { ok: false, error: saveError }
      return {
        ok: true,
        activeProject: null,
        gitBranch: null,
        projects: state.projects
      }
    }

    const matched = (state.projects || []).find((project: any) => project.id === projectId)
    if (!matched) {
      return { ok: false, error: 'Projeto não encontrado.' }
    }

    state.activeProjects[threadId] = matched.id
    state.lastChatProjectId = matched.id
    matched.lastUsedAt = new Date().toISOString()
    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }

    await tryAttachProjectInstructions(
      stateManager,
      state,
      { threadId, project: matched, force: true },
      context
    )

    const gitBranch = getGitBranch(matched.path)
    return {
      ok: true,
      activeProject: matched,
      gitBranch,
      projects: state.projects
    }
  }

  if (action === 'add_project') {
    const res = addProjectToState(args.path, args.name, state)
    if (!res.ok || !res.project) return res

    const threadId = args.threadId ? String(args.threadId) : ''
    if (threadId) {
      if (!state.activeProjects) state.activeProjects = {}
      state.activeProjects[threadId] = res.project.id
      state.lastChatProjectId = res.project.id
    }

    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }

    if (threadId) {
      await tryAttachProjectInstructions(
        stateManager,
        state,
        { threadId, project: res.project, force: true },
        context
      )
      return {
        ...res,
        activeProject: res.project,
        gitBranch: getGitBranch(res.project.path),
        projects: state.projects
      }
    }
    return res
  }

  if (action === 'pick_project') {
    const rawTitle =
      typeof args.title === 'string'
        ? args.title.trim().replace(/[\r\n]+/g, ' ').slice(0, 120)
        : ''

    const handleChosen = async (chosenRaw: string, finish: (value: any) => void) => {
      const chosen = String(chosenRaw || '').trim()
      if (!chosen) {
        finish({ ok: true, canceled: true })
        return
      }

      const addResult = addProjectToState(chosen, undefined, state)
      if (!addResult.ok || !addResult.project) {
        finish(addResult)
        return
      }

      const threadId = args.threadId ? String(args.threadId) : ''
      if (threadId) {
        if (!state.activeProjects) state.activeProjects = {}
        state.activeProjects[threadId] = addResult.project.id
        state.lastChatProjectId = addResult.project.id
      }

      const saveError = await persistWithRollback(stateManager, state, snapshot)
      if (saveError) {
        finish({ ok: false, error: saveError })
        return
      }

      if (threadId) {
        await tryAttachProjectInstructions(
          stateManager,
          state,
          { threadId, project: addResult.project, force: true },
          context
        )
        finish({
          ...addResult,
          activeProject: addResult.project,
          gitBranch: getGitBranch(addResult.project.path),
          projects: state.projects
        })
        return
      }
      finish(addResult)
    }

    if (process.platform !== 'win32') {
      const safeTitle = rawTitle.replace(/["\\]/g, '') || 'Select project folder'
      const candidates: Array<{ executable: string; execArgs: string[] }> =
        process.platform === 'darwin'
          ? [
              {
                executable: 'osascript',
                execArgs: [
                  '-e',
                  `POSIX path of (choose folder with prompt "${safeTitle}")`
                ]
              }
            ]
          : [
              {
                executable: 'zenity',
                execArgs: ['--file-selection', '--directory', `--title=${safeTitle}`]
              },
              {
                executable: 'kdialog',
                execArgs: ['--getexistingdirectory', os.homedir(), '--title', safeTitle]
              }
            ]

      return new Promise((resolve) => {
        let settled = false
        const finish = (value: any) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        const tryNext = (index: number) => {
          if (index >= candidates.length) {
            finish({ ok: false, error: 'Seleção de pasta cancelada ou indisponível.' })
            return
          }
          const candidate = candidates[index]
          try {
            cp.execFile(
              candidate.executable,
              candidate.execArgs,
              { timeout: 120000 },
              async (error: any, stdout: string) => {
                if (error) {
                  if (error.code === 'ENOENT') {
                    tryNext(index + 1)
                    return
                  }
                  finish({ ok: true, canceled: true })
                  return
                }
                try {
                  await handleChosen(stdout, finish)
                } catch (err) {
                  finish({ ok: false, error: errorMessage(err) })
                }
              }
            )
          } catch {
            tryNext(index + 1)
          }
        }
        tryNext(0)
      })
    }

    const scriptPath = path.join(__dirname, '..', 'core', 'pick-folder.ps1')
    const execArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath]
    if (rawTitle) execArgs.push('-Title', rawTitle)

    let executable = 'powershell.exe'
    try {
      executable = resolveWindowsPowerShell() || executable
    } catch (err) {
      logTolerant(context, `[momai-code] Falha ao resolver PowerShell: ${errorMessage(err)}`)
    }

    return new Promise((resolve) => {
      let settled = false
      const finish = (value: any) => {
        if (settled) return
        settled = true
        resolve(value)
      }

      try {
        cp.execFile(
          executable,
          execArgs,
          { windowsHide: false, timeout: 120000 },
          async (error: any, stdout: string) => {
            try {
              if (error) {
                finish({ ok: false, error: 'Seleção de pasta cancelada ou indisponível.' })
                return
              }
              await handleChosen(stdout, finish)
            } catch (err) {
              finish({ ok: false, error: errorMessage(err) })
            }
          }
        )
      } catch (err) {
        finish({ ok: false, error: errorMessage(err) })
      }
    })
  }

  if (action === 'remove_project') {
    const id = String(args.id || '').trim()
    const index = (state.projects || []).findIndex((project: any) => project.id === id)
    if (index >= 0) {
      const removed = state.projects.splice(index, 1)[0]
      if (!state.activeProjects) state.activeProjects = {}
      // Clean active references
      for (const [thId, pId] of Object.entries(state.activeProjects || {})) {
        if (pId === id) delete state.activeProjects[thId]
      }
      if (state.lastChatProjectId === id) delete state.lastChatProjectId

      const saveError = await persistWithRollback(stateManager, state, snapshot)
      if (saveError) return { ok: false, error: saveError }
      return { ok: true, message: `Projeto '${removed.name}' removido.` }
    }
    return { ok: false, error: 'Projeto não encontrado.' }
  }

  if (action === 'rename_project') {
    const id = String(args.id || '').trim()
    const explicit = validateExplicitProjectName(args.name)
    if (!explicit.provided) return { ok: false, error: 'Novo nome é obrigatório.' }
    if (explicit.error) return { ok: false, error: explicit.error }

    const proj = (state.projects || []).find((project: any) => project.id === id)
    if (!proj) return { ok: false, error: 'Projeto não encontrado.' }

    if (
      state.projects.some(
        (project: any) =>
          project.id !== id &&
          String(project?.name || '').toLowerCase() === explicit.name.toLowerCase()
      )
    ) {
      return { ok: false, error: `Já existe um projeto com o nome '${explicit.name}'.` }
    }

    proj.name = explicit.name
    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }
    return { ok: true, message: `Projeto renomeado para '${explicit.name}'.` }
  }

  if (action === 'toggle_rule') {
    const id = String(args.id || '').trim()
    const rule = (state.terminalRules || []).find((candidate: any) => candidate.id === id)
    if (rule) {
      rule.enabled = !rule.enabled
      const saveError = await persistWithRollback(stateManager, state, snapshot)
      if (saveError) return { ok: false, error: saveError }
      return { ok: true, enabled: rule.enabled }
    }
    return { ok: false, error: 'Regra não encontrada.' }
  }

  if (action === 'add_rule') {
    const pattern = typeof args.pattern === 'string'
      ? args.pattern.trim()
      : String(args.pattern ?? '').trim()
    if (!pattern) return { ok: false, error: 'Padrão da regra é obrigatório.' }
    if (pattern.length > MAX_RULE_PATTERN_LENGTH) {
      return {
        ok: false,
        error: `Padrão da regra excede o limite de ${MAX_RULE_PATTERN_LENGTH} caracteres.`
      }
    }

    let ruleAction: TerminalRuleAction = 'ask'
    if (args.ruleAction !== undefined && args.ruleAction !== null && args.ruleAction !== '') {
      const requested = String(args.ruleAction).toLowerCase()
      if (requested !== 'allow' && requested !== 'ask' && requested !== 'block') {
        return {
          ok: false,
          error: `Ação de regra inválida: '${requested}'. Use allow, ask ou block.`
        }
      }
      ruleAction = requested
    }

    if (!Array.isArray(state.terminalRules)) state.terminalRules = []
    if (state.terminalRules.length >= MAX_TERMINAL_RULES) {
      return {
        ok: false,
        error: `Limite de ${MAX_TERMINAL_RULES} regras atingido. Remova uma regra antes de adicionar outra.`
      }
    }

    const newRule: TerminalRule = {
      id: `rule_usr_${crypto.randomUUID()}`,
      pattern,
      action: ruleAction,
      enabled: true,
      group: 'custom',
      source: 'user'
    }
    state.terminalRules.push(newRule)
    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }
    return { ok: true, message: 'Regra adicionada.', rule: newRule }
  }

  if (action === 'update_rule') {
    const id = String(args.id || '').trim()
    const rule = (state.terminalRules || []).find((candidate: any) => candidate.id === id)
    if (!rule) return { ok: false, error: 'Regra não encontrada.' }

    let nextAction: TerminalRuleAction = rule.action
    let nextPattern: string = rule.pattern

    if (args.ruleAction !== undefined) {
      const requested = String(args.ruleAction).toLowerCase()
      if (requested !== 'allow' && requested !== 'ask' && requested !== 'block') {
        return {
          ok: false,
          error: `Ação de regra inválida: '${requested}'. Use allow, ask ou block.`
        }
      }
      nextAction = requested
    }
    if (args.pattern !== undefined) {
      const pattern = String(args.pattern ?? '').trim()
      if (!pattern) return { ok: false, error: 'Padrão da regra é obrigatório.' }
      if (pattern.length > MAX_RULE_PATTERN_LENGTH) {
        return {
          ok: false,
          error: `Padrão da regra excede o limite de ${MAX_RULE_PATTERN_LENGTH} caracteres.`
        }
      }
      nextPattern = pattern
    }

    rule.action = nextAction
    rule.pattern = nextPattern
    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }
    return { ok: true, message: 'Regra atualizada.', rule }
  }

  if (action === 'remove_rule') {
    const id = String(args.id || '').trim()
    const index = (state.terminalRules || []).findIndex((candidate: any) => candidate.id === id)
    if (index >= 0) {
      state.terminalRules.splice(index, 1)
      const saveError = await persistWithRollback(stateManager, state, snapshot)
      if (saveError) return { ok: false, error: saveError }
      return { ok: true, message: 'Regra removida.' }
    }
    return { ok: false, error: 'Regra não encontrada.' }
  }

  if (action === 'reorder_rules') {
    const validated = validateRuleList(args.rules)
    if (!validated.ok || !validated.rules) {
      return { ok: false, error: validated.error || 'Lista de regras inválida.' }
    }
    if (!Array.isArray(state.terminalRules)) state.terminalRules = []
    state.terminalRules.splice(0, state.terminalRules.length, ...validated.rules)
    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }
    return { ok: true, message: 'Ordem das regras atualizada.' }
  }

  if (action === 'restore_presets') {
    // Preserve custom rules, restore default presets (cloned: presets are never
    // shared by reference with the stored state).
    const currentRules = Array.isArray(state.terminalRules) ? state.terminalRules : []
    const customRules = currentRules
      .filter((rule: any) => rule && (rule.source === 'user' || rule.source === 'learned'))
      .map((rule: any) => ({ ...rule }))
    const presets = DEFAULT_PRESET_RULES.map((rule: TerminalRule) => ({ ...rule }))
    const restored = [...presets, ...customRules]
    if (restored.length > MAX_TERMINAL_RULES) {
      return {
        ok: false,
        error: `Limite de ${MAX_TERMINAL_RULES} regras excedido ao restaurar presets.`
      }
    }
    if (!Array.isArray(state.terminalRules)) state.terminalRules = []
    state.terminalRules.splice(0, state.terminalRules.length, ...restored)
    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }
    return { ok: true, message: 'Presets de regras restaurados.', rules: state.terminalRules }
  }

  if (action === 'update_settings') {
    if (!state.settings || typeof state.settings !== 'object') {
      state.settings = { shell: 'powershell', defaultTimeoutMs: 30000 } as MomAiCodeSettings
    }

    let nextShell = state.settings.shell
    let nextTimeout = state.settings.defaultTimeoutMs

    if (args.shell !== undefined) {
      if (!['auto', 'powershell', 'cmd', 'bash', 'sh'].includes(args.shell)) {
        return {
          ok: false,
          error: `Shell inválido: '${String(args.shell)}'. Use auto, powershell, cmd, bash ou sh.`
        }
      }
      nextShell = args.shell
    }

    if (args.defaultTimeoutMs !== undefined) {
      if (typeof args.defaultTimeoutMs !== 'number' || !Number.isFinite(args.defaultTimeoutMs)) {
        return { ok: false, error: 'Timeout inválido: informe um número em milissegundos.' }
      }
      nextTimeout = Math.min(
        MAX_TIMEOUT_MS,
        Math.max(MIN_TIMEOUT_MS, Math.round(args.defaultTimeoutMs))
      )
    }

    state.settings.shell = nextShell
    state.settings.defaultTimeoutMs = nextTimeout
    // strictMode was removed (dead configuration); ignore legacy payload keys
    // and drop the legacy field if an old state still carries it.
    const settingsRecord = state.settings as unknown as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(settingsRecord, 'strictMode')) {
      delete settingsRecord.strictMode
    }

    const saveError = await persistWithRollback(stateManager, state, snapshot)
    if (saveError) return { ok: false, error: saveError }
    return { ok: true, message: 'Configurações atualizadas.', settings: state.settings }
  }

  return { ok: false, error: `Ação desconhecida: '${action}'.` }
}

module.exports = {
  executeCodeSettings
}
