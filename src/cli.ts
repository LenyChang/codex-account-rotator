// Runs Orca's own command-line tool. The plugin host API has no account-selection method, so this
// uses the same `orca account ...` commands the user could type. Fixed arguments only: no shell.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

function cliCandidates(): string[] {
  const win = process.platform === 'win32'
  const exe = win ? 'orca.exe' : process.platform === 'linux' ? 'orca-ide' : 'orca'
  const candidates: string[] = []

  const configured = process.env.ORCA_CLI_COMMAND?.trim()
  if (configured) return [configured]

  const here = dirname(process.execPath)
  candidates.push(join(here, 'resources', 'bin', exe))
  candidates.push(join(here, '..', 'Resources', 'bin', exe))
  if (process.platform === 'darwin') candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  if (win && process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', exe))
  }
  candidates.push(exe)

  return [...new Set(candidates)].filter((candidate) => candidate === exe || existsSync(candidate))
}

export async function runOrcaCli(args: readonly string[], timeoutMs = 15000): Promise<string> {
  let lastError: unknown = null
  for (const bin of cliCandidates()) {
    try {
      return await new Promise<string>((resolve, reject) => {
        execFile(
          bin,
          args,
          { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env } },
          (error, stdout) => {
            if (!error) return resolve(String(stdout))
            const err = error as Error & { code?: string }
            const code = typeof err.code === 'string' ? err.code : 'error'
            err.message = `${code}: ${String(err.message ?? '').split('\n')[0].slice(0, 300)}`
            reject(err)
          }
        )
      })
    } catch (error) {
      lastError = error
      if ((error as { code?: string }).code !== 'ENOENT') break
    }
  }
  throw lastError ?? new Error('orca CLI not found')
}
