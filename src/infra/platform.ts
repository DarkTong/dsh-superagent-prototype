/**
 * Platform differences between POSIX and Windows, in one place.
 * Windows cannot exec `.cmd`/`.bat` files directly, resolves command names through `PATHEXT`, and git helpers run through
 * Git for Windows' `sh`, which needs forward slashes.
 */
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

export const isWindows = process.platform === 'win32'
/** Extensions Windows appends when resolving a bare command name, longest-match order as `PATHEXT` lists them. */
const WINDOWS_EXTENSIONS = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim()).filter(Boolean)
/** Lines a generated wrapper uses for its own bookkeeping, not for the command it forwards to. */
const WRAPPER_NOISE = /^(?:@?echo|@?rem|@?set|@?setlocal|@?exit|@?goto|@?call|@?if|@?for|:)/i
const TOKEN = /"([^"]*)"|(\S+)/g

/** True for a path Windows must launch through a shell because CreateProcess cannot start batch files. */
export const isBatch = (program: string): boolean => isWindows && /\.(cmd|bat)$/i.test(program)
const powerShellLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`
/**
 * PowerShell arguments that run `command` verbatim.
 * `-EncodedCommand` carries the command as base64 of UTF-16LE, so no layer — Node's argv escaping, `cmd.exe`, or
 * PowerShell's own parser — ever sees its quotes.
 */
const powerShellArgs = (command: string): string[] =>
  ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]
/**
 * Reads the command a wrapper `.cmd` forwards to, so host calls reach the real program instead of going through
 * `cmd.exe`. That detour is lossy: `cmd` re-parses the command line and drops the double quotes of a JSON argument.
 * The wrapper's literal `set` lines come along as environment overrides, because skipping `cmd.exe` would otherwise
 * skip them too — that is how the bot CLI gets its own configuration directory.
 * Returns undefined when no single forwarding line is recognisable, and the caller falls back to the shell.
 */
function batchForward(program: string): { program: string; args: string[]; env: Record<string, string> } | undefined {
  let text: string
  try { text = readFileSync(program, 'utf8') } catch { return undefined }
  const env: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    // A `set` with a literal value is part of what the wrapper does for its target; one with `%` or `!` computes a value
    // this parser cannot evaluate, so the whole wrapper is left to the shell.
    const assignment = /^@?set\s+"([A-Za-z_][A-Za-z0-9_]*)=(.*)"$/i.exec(line)
    if (assignment) {
      const [, name, value] = assignment
      if (/[%!^]/.test(value!)) return undefined
      env[name!] = value!
      continue
    }
    if (WRAPPER_NOISE.test(line) && !assignment) continue
    const tokens = [...line.matchAll(TOKEN)].map(match => match[1] ?? match[2]!)
    const [target, ...rest] = tokens
    // Only a line that ends in `%*` forwards its own arguments; anything else is setup this parser must not skip.
    if (!target || !/\.[A-Za-z0-9]+$/.test(target) || !rest.includes('%*')) continue
    const prefix = rest.filter(token => token !== '%*')
    if ([target, ...prefix].some(token => token.includes('%'))) return undefined
    return { program: target, args: prefix, env }
  }
  return undefined
}
/**
 * Rewrites a program and its arguments into something the OS can launch. A wrapper `.cmd` is followed to the program it
 * forwards to, along with the environment it sets; if that is not recognisable, it runs through PowerShell's call
 * operator over single-quoted literals. `cmd.exe /c` is never used because Node quotes each argument and `cmd` then
 * strips the wrong quotes.
 */
export function launchable(program: string, args: readonly string[]): { program: string; args: string[]; env?: Record<string, string> } {
  if (!isBatch(program)) return { program, args: [...args] }
  const forward = batchForward(program)
  if (forward) return { program: forward.program, args: [...forward.args, ...args], env: forward.env }
  const line = [program, ...args].map(powerShellLiteral).join(' ')
  return { program: 'powershell', args: powerShellArgs(`& ${line}`) }
}
/** Forward slashes for values read by Git for Windows' `sh` (a credential helper) and by `git config`, which treats `\` as an escape. */
export const posixPath = (path: string): string => isWindows ? path.replaceAll('\\', '/') : path
/** Candidate file names for an executable lookup: the name itself, then each `PATHEXT` suffix on Windows. */
export function executableNames(name: string): string[] {
  if (!isWindows) return [name]
  return [name, ...WINDOWS_EXTENSIONS.map(ext => name + ext.toLowerCase())]
}
/** argv that runs a shell command line in the platform's shell; Windows has no `/bin/sh`, so a prepare command runs in PowerShell. */
export const shellArgv = (command: string): string[] => isWindows
  ? ['powershell', ...powerShellArgs(command)]
  : ['sh', '-c', command]

/** New Windows directories inherit the parent's ACL even with mode 0700. Create with a protected ACL and
 * check it again on reuse, without ever resetting permissions on an existing directory. */
const privateDirectoryScript = `
$ErrorActionPreference = 'Stop'
$path = $env:DSH_PRIVATE_DIRECTORY
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [System.Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
$dir = [System.IO.Directory]::CreateDirectory($path, $acl)
if ($dir.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
$actual = $dir.GetAccessControl()
$rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
if (!$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].InheritanceFlags -ne 'ContainerInherit,ObjectInherit' -or $rules[0].PropagationFlags -ne 'None') {
  throw 'Unexpected directory permissions'
}
`

const privateDirectoryCommand = (path: string) => ({
  executable: join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  args: powerShellArgs(privateDirectoryScript),
  options: { env: { ...process.env, DSH_PRIVATE_DIRECTORY: resolve(path) }, timeout: 15_000, windowsHide: true },
})

/** Startup and offline Store tools open the database synchronously. Preserve existing installations' access rules. */
export function createStateDirectory(path: string): void {
  if (!isWindows) return void mkdirSync(path, { recursive: true, mode: 0o700 })
  if (existsSync(path)) return
  mkdirSync(dirname(path), { recursive: true })
  const { executable, args, options } = privateDirectoryCommand(path)
  execFileSync(executable, args, options)
}

/** The parent is already present. Refuse a shared directory instead of changing its permissions. */
export async function ensurePrivateDirectory(path: string): Promise<void> {
  if (isWindows) {
    const { executable, args, options } = privateDirectoryCommand(path)
    await promisify(execFile)(executable, args, options)
      .catch(cause => { throw new Error('Cannot verify a private Windows report directory', { cause }) })
  } else {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const info = await lstat(path)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error('Expected a private report directory')
  }
}
