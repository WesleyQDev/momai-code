import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)

function freshShellModule(): any {
  const resolved = require.resolve('../core/shell.ts')
  delete require.cache[resolved]
  return require('../core/shell.ts')
}

describe.runIf(process.platform === 'win32')('Windows shell resolution', () => {
  it('resolves PowerShell to a real trusted absolute executable outside WindowsApps', () => {
    const { resolveWindowsPowerShell } = freshShellModule()
    const shell = resolveWindowsPowerShell() as string
    expect(path.isAbsolute(shell)).toBe(true)
    expect(shell.toLowerCase()).not.toContain('windowsapps')
    expect(fs.statSync(shell).isFile()).toBe(true)
    expect(resolveWindowsPowerShell()).toBe(shell)
  })

  it('ignores a planted pwsh.exe earlier in PATH', () => {
    const { resolveWindowsPowerShell } = freshShellModule()
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-fake-pwsh-'))
    const previousPath = process.env.PATH
    try {
      const fakePwsh = path.join(fakeDir, 'pwsh.exe')
      fs.writeFileSync(fakePwsh, 'not a real shell')
      process.env.PATH = `${fakeDir};${previousPath || ''}`
      const shell = resolveWindowsPowerShell() as string
      expect(shell.toLowerCase()).not.toBe(fakePwsh.toLowerCase())
      expect(shell.toLowerCase().startsWith(fakeDir.toLowerCase())).toBe(false)
      expect(fs.statSync(shell).isFile()).toBe(true)
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      try {
        fs.rmSync(fakeDir, { recursive: true, force: true })
      } catch {}
    }
  })

  it('uses an absolute trusted cmd.exe for the cmd preference', () => {
    const { resolveWindowsCmd, buildShellInvocation } = freshShellModule()
    const cmd = resolveWindowsCmd() as string
    expect(path.isAbsolute(cmd)).toBe(true)
    expect(cmd.toLowerCase().endsWith('cmd.exe')).toBe(true)
    expect(fs.statSync(cmd).isFile()).toBe(true)

    const invocation = buildShellInvocation('echo hi', 'cmd')
    expect(invocation.name).toBe('cmd')
    expect(invocation.executable).toBe(cmd)
    expect(invocation.args).toEqual(['/c', 'echo hi'])
  })

  it('builds PowerShell invocations with absolute executable and safe flags', () => {
    const { buildShellInvocation } = freshShellModule()
    for (const preference of ['auto', 'powershell', undefined]) {
      const invocation = buildShellInvocation('echo hi', preference)
      expect(invocation.name).toBe('powershell')
      expect(path.isAbsolute(invocation.executable)).toBe(true)
      expect(invocation.executable.toLowerCase()).not.toContain('windowsapps')
      expect(invocation.args).toContain('-NoProfile')
      expect(invocation.args).toContain('-NonInteractive')
      expect(invocation.args.slice(-2)).toEqual(['-Command', 'echo hi'])
    }
  })
})

describe.runIf(process.platform !== 'win32')('POSIX shell invocation', () => {
  it('resolves an existing POSIX shell executable for any preference', () => {
    const { buildShellInvocation } = freshShellModule()
    for (const preference of ['auto', 'powershell', 'cmd', 'bash', 'sh', undefined]) {
      const invocation = buildShellInvocation('echo hi', preference)
      expect(path.isAbsolute(invocation.executable)).toBe(true)
      expect(fs.statSync(invocation.executable).isFile()).toBe(true)
      expect(invocation.args).toEqual(['-c', 'echo hi'])
      expect(['bash', 'zsh', 'sh', path.basename(invocation.executable)]).toContain(invocation.name)
    }
    const shInvocation = buildShellInvocation('echo hi', 'sh')
    if (fs.existsSync('/bin/sh')) {
      expect(shInvocation.executable).toBe('/bin/sh')
      expect(shInvocation.name).toBe('sh')
    }
  })
})
