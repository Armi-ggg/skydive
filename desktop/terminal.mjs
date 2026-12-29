import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'

const MAX_OUTPUT_CHARS = 12_000
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000

function envValue(env, name) {
  if (env?.[name] !== undefined) return env[name]
  const key = Object.keys(env || {}).find((item) => item.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

function resolveExecutable(shell, env, exists) {
  if (shell === 'cmd') {
    const comspec = envValue(env, 'ComSpec')
    if (comspec && exists(comspec)) return comspec
    const root = envValue(env, 'SystemRoot') || envValue(env, 'WINDIR')
    const candidate = root ? win32.join(root, 'System32', 'cmd.exe') : ''
    return candidate && exists(candidate) ? candidate : 'cmd.exe'
  }
  const root = envValue(env, 'SystemRoot') || envValue(env, 'WINDIR')
  const candidate = root
    ? win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : ''
  return candidate && exists(candidate) ? candidate : 'powershell.exe'
}

export function buildTerminalInvocation(
  action,
  { platform = process.platform, env = process.env, exists = existsSync, home = homedir() } = {},
) {
  if (platform !== 'win32') throw Error('Direct CMD and PowerShell execution is available on Windows only')
  const shell = action?.shell === 'cmd' ? 'cmd' : 'powershell'
  const command = typeof action?.command === 'string' ? action.command : ''
  if (!command.trim() || command.length > 12_000 || /\u0000/.test(command)) {
    throw Error('Terminal command is empty or too long')
  }
  const timeoutMs = Math.max(1_000, Math.min(MAX_TIMEOUT_MS, Number(action?.timeoutMs) || DEFAULT_TIMEOUT_MS))
  const cwd = typeof action?.cwd === 'string' && action.cwd.trim() ? action.cwd.trim() : home
  if (cwd.length > 2_000 || /\u0000|[\r\n]/.test(cwd)) throw Error('Terminal working directory is invalid')
  const executable = resolveExecutable(shell, env, exists)
  const args = shell === 'cmd'
    ? ['/d', '/s', '/c', command]
    : ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-']
  return { shell, executable, args, cwd, timeoutMs, stdin: shell === 'powershell' ? command + '\n' : null }
}

function appendBounded(current, chunk) {
  const next = current + String(chunk)
  if (next.length <= MAX_OUTPUT_CHARS) return { value: next, truncated: false }
  return { value: next.slice(0, MAX_OUTPUT_CHARS), truncated: true }
}

export function runTerminalCommand(
  action,
  { signal, platform = process.platform, env = process.env, exists = existsSync, home = homedir(), spawnImpl = spawn } = {},
) {
  let spec
  try {
    spec = buildTerminalInvocation(action, { platform, env, exists, home })
  } catch (error) {
    return Promise.resolve({
      ok: false,
      shell: action?.shell === 'cmd' ? 'cmd' : 'powershell',
      exitCode: null,
      stdout: '',
      stderr: error?.message || 'Terminal is unavailable',
      spawnError: true,
    })
  }
  if (signal?.aborted) return Promise.reject(signal.reason || Error('Terminal command cancelled'))

  return new Promise((resolve, reject) => {
    let child
    let settled = false
    let timedOut = false
    let stdout = ''
    let stderr = ''
    let stdoutTruncated = false
    let stderrTruncated = false
    const finish = (result, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve({
        shell: spec.shell,
        cwd: spec.cwd,
        ...result,
        stdout: stdout + (stdoutTruncated ? '\n[output truncated]' : ''),
        stderr: stderr + (stderrTruncated ? '\n[output truncated]' : ''),
      })
    }
    const onAbort = () => {
      try { child?.kill() } catch {}
      finish(null, signal.reason || Error('Terminal command cancelled'))
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child?.kill() } catch {}
    }, spec.timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      child = spawnImpl(spec.executable, spec.args, {
        cwd: spec.cwd,
        env,
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ ok: false, exitCode: null, spawnError: true, error: error.message })
      return
    }

    child.stdout?.on('data', (chunk) => {
      const result = appendBounded(stdout, chunk)
      stdout = result.value
      stdoutTruncated ||= result.truncated
    })
    child.stderr?.on('data', (chunk) => {
      const result = appendBounded(stderr, chunk)
      stderr = result.value
      stderrTruncated ||= result.truncated
    })
    child.once('error', (error) => {
      finish({ ok: false, exitCode: null, spawnError: true, error: error.message })
    })
    child.once('close', (code, exitSignal) => {
      finish({
        ok: !timedOut && code === 0,
        exitCode: Number.isInteger(code) ? code : null,
        signal: exitSignal || null,
        timedOut,
        spawnError: false,
        ...(timedOut ? { error: 'Terminal command timed out' } : {}),
      })
    })

    if (spec.stdin != null) child.stdin?.end(spec.stdin)
    else child.stdin?.end()
  })
}

export const TERMINAL_LIMITS = Object.freeze({
  maxCommandChars: 12_000,
  maxOutputChars: MAX_OUTPUT_CHARS,
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  maxTimeoutMs: MAX_TIMEOUT_MS,
})
