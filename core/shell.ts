const fs = require('node:fs')
const path = require('node:path')

let cachedWindowsShell: string | null = null

/**
 * Windows Store installs expose `pwsh.exe` through an app execution alias under
 * a `WindowsApps` directory. Spawning the alias goes through packaged-app
 * activation, whose console/visibility semantics differ from a plain
 * executable, so aliases are never used as the shell.
 */
function isWindowsAppsPath(executablePath: string): boolean {
  return /[\\/]windowsapps[\\/]/i.test(executablePath)
}

function isRealExecutableFile(executablePath: string): boolean {
  if (typeof executablePath !== 'string' || !executablePath) return false
  if (isWindowsAppsPath(executablePath)) return false
  try {
    return fs.statSync(executablePath).isFile()
  } catch {
    return false
  }
}

function normalizeSystemRoot(): string {
  const candidate = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  if (typeof candidate === 'string' && path.isAbsolute(candidate)) {
    return candidate
  }
  return 'C:\\Windows'
}

function isUnderDirectory(candidate: string, directory: string): boolean {
  if (!candidate || !path.isAbsolute(candidate)) return false
  if (!directory || !path.isAbsolute(directory)) return false
  const relative = path.relative(path.resolve(directory), path.resolve(candidate))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Only binaries under the OS-managed SystemRoot / Program Files directories
 * are trusted as Windows shells. A planted `pwsh.exe` earlier in PATH or any
 * Store execution alias is ignored.
 */
function isTrustedWindowsShellPath(candidate: string, systemRoot: string, driveRoot: string): boolean {
  if (!isRealExecutableFile(candidate)) return false
  const trustedDirectories = [
    path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    path.join(driveRoot, 'Program Files', 'PowerShell'),
    path.join(driveRoot, 'Program Files (x86)', 'PowerShell')
  ]
  return trustedDirectories.some((directory) => isUnderDirectory(candidate, directory))
}

function resolveWindowsPowerShell(): string {
  if (cachedWindowsShell) return cachedWindowsShell

  const systemRoot = normalizeSystemRoot()
  const driveRoot = path.parse(systemRoot).root || 'C:\\'

  // Genuine PowerShell 7 MSI installs first (never the Store execution alias
  // and never a PATH lookup).
  const pwshCandidates = [
    path.join(driveRoot, 'Program Files', 'PowerShell', '7', 'pwsh.exe'),
    path.join(driveRoot, 'Program Files', 'PowerShell', '7-preview', 'pwsh.exe'),
    path.join(driveRoot, 'Program Files (x86)', 'PowerShell', '7', 'pwsh.exe')
  ]
  for (const candidate of pwshCandidates) {
    if (isTrustedWindowsShellPath(candidate, systemRoot, driveRoot)) {
      cachedWindowsShell = candidate
      return cachedWindowsShell
    }
  }

  // Windows PowerShell 5.1 ships with the OS under SystemRoot.
  const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (isTrustedWindowsShellPath(powershellPath, systemRoot, driveRoot)) {
    cachedWindowsShell = powershellPath
    return cachedWindowsShell
  }

  // Absolute fallback (never a bare PATH lookup); spawn will fail clearly if
  // the OS install is incomplete.
  cachedWindowsShell = powershellPath
  return cachedWindowsShell
}

function resolveWindowsCmd(): string {
  const systemRoot = normalizeSystemRoot()
  const candidate = path.join(systemRoot, 'System32', 'cmd.exe')
  if (isRealExecutableFile(candidate) && isUnderDirectory(candidate, path.join(systemRoot, 'System32'))) {
    return candidate
  }
  return candidate
}

export interface ShellInvocation {
  executable: string
  args: string[]
  name: string
}

function isExecutableFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function resolvePosixShell(preference?: string): { executable: string; name: string } {
  const candidates: string[] = []
  if (preference === 'sh') candidates.push('/bin/sh')
  else if (preference === 'bash') candidates.push('/bin/bash')

  candidates.push('/bin/bash')
  if (process.platform === 'darwin') candidates.push('/bin/zsh')
  const envShell = String(process.env.SHELL || '').trim()
  if (envShell && path.isAbsolute(envShell)) candidates.push(envShell)
  candidates.push('/bin/sh')

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return { executable: candidate, name: path.basename(candidate) }
    }
  }
  return { executable: '/bin/sh', name: 'sh' }
}

/** Shell binary and argv used to run one command line. */
function buildShellInvocation(
  command: string,
  preference?: 'auto' | 'powershell' | 'cmd' | 'bash' | 'sh' | string
): ShellInvocation {
  if (process.platform === 'win32') {
    if (preference === 'cmd') {
      return { executable: resolveWindowsCmd(), args: ['/c', command], name: 'cmd' }
    }
    return {
      executable: resolveWindowsPowerShell(),
      args: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        command
      ],
      name: 'powershell'
    }
  }

  const posix = resolvePosixShell(preference)
  return { executable: posix.executable, args: ['-c', command], name: posix.name }
}

module.exports = {
  resolveWindowsPowerShell,
  resolveWindowsCmd,
  buildShellInvocation
}
