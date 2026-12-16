import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import { BrowserDeckError } from '../errors.js'
import { defaultIsProcessAlive, normalizeLockTargetKey } from './profile-lock.js'

const execFileAsync = promisify(execFile)

const DEFAULT_CACHE_TTL_MS = 5_000
const DEFAULT_QUERY_TIMEOUT_MS = 15_000
const DEFAULT_KILL_TIMEOUT_MS = 10_000
const DEFAULT_CDP_CLOSE_TIMEOUT_MS = 2_000
const MAX_QUERY_BUFFER_BYTES = 16 * 1024 * 1024

const STALE_PROFILE_ARTIFACTS = [
  'DevToolsActivePort',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
] as const

const USER_DATA_DIR_PATTERN =
  /(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(.+?))(?=\s--|\s(?:about:|https?:\/\/|chrome:|file:)|$)/

/** Normalized OS process record inspected by `OrphanReaper`. */
export interface ProcessEntry {
  readonly pid: number
  readonly commandLine: string
  readonly executableName: string
}

/** Callback returning a snapshot of running OS processes. */
export type ProcessQueryRunner = () => Promise<readonly ProcessEntry[]>

/** Callback terminating a target process ID (gracefully or forcefully). */
export type ProcessKiller = (pid: number, force?: boolean) => Promise<void>

/** Configuration options for `OrphanReaper`. */
export interface OrphanReaperOptions {
  readonly queryProcesses?: ProcessQueryRunner | undefined
  readonly killProcess?: ProcessKiller | undefined
  readonly allowedExecutables?: readonly string[] | undefined
  readonly cacheTtlMs?: number | undefined
  readonly cdpGracefulClose?: ((port: number, wsPath: string) => Promise<boolean>) | undefined
  readonly logger?: Logger | undefined
  readonly now?: (() => number) | undefined
  readonly platform?: NodeJS.Platform | undefined
}

/** Options controlling a single `killOrphanByProfile` invocation. */
export interface KillOrphanOptions {
  readonly bypassCache?: boolean | undefined
}

/** Result summary returned by `OrphanReaper.killOrphanByProfile`. */
export interface KillOrphanResult {
  readonly killedPids: readonly number[]
  readonly usedCdpClose: boolean
}

/** Default allowlist of browser executable names eligible for orphan termination. */
export const DEFAULT_ALLOWED_EXECUTABLES: readonly string[] = Object.freeze([
  'chrome',
  'chrome.exe',
  'chromium',
  'chromium.exe',
  'msedge',
  'msedge.exe',
  'brave',
  'brave.exe',
  'opera',
  'opera.exe',
  'google-chrome',
  'google chrome',
  'brave browser',
  'microsoft edge',
  'chromium-browser',
  'electron',
  'electron.exe',
])

interface CachedProcessSnapshot {
  readonly timestamp: number
  readonly entries: readonly ProcessEntry[]
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined
  }
  return undefined
}

function normalizeExecutableName(name: string): string {
  const segments = name.trim().replace(/^["']|["']$/g, '').split(/[\\/]/)
  return (segments[segments.length - 1] ?? '').toLowerCase()
}

function extractUserDataDir(commandLine: string): string | null {
  const match = USER_DATA_DIR_PATTERN.exec(commandLine)
  const raw = match?.[1] ?? match?.[2] ?? match?.[3]
  const trimmed = raw?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : null
}

function parseWindowsPipeOutput(stdout: string): readonly ProcessEntry[] {
  const entries: ProcessEntry[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    const firstSep = trimmed.indexOf('|')
    const secondSep = firstSep > 0 ? trimmed.indexOf('|', firstSep + 1) : -1
    if (firstSep <= 0 || secondSep <= firstSep + 1) {
      continue
    }
    const pid = Number.parseInt(trimmed.slice(0, firstSep), 10)
    const executableName = trimmed.slice(firstSep + 1, secondSep).trim()
    if (Number.isInteger(pid) && pid > 0 && executableName.length > 0) {
      entries.push({ pid, executableName, commandLine: trimmed.slice(secondSep + 1).trim() })
    }
  }
  return entries
}

function parseWmicCsvOutput(stdout: string): readonly ProcessEntry[] {
  const entries: ProcessEntry[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('Node,')) {
      continue
    }
    const firstComma = trimmed.indexOf(',')
    const lastComma = trimmed.lastIndexOf(',')
    const middle = firstComma !== -1 && lastComma > firstComma ? trimmed.slice(firstComma + 1, lastComma) : ''
    const secondLastComma = middle.lastIndexOf(',')
    if (secondLastComma === -1) {
      continue
    }
    const pid = Number.parseInt(trimmed.slice(lastComma + 1).trim(), 10)
    const executableName = middle.slice(secondLastComma + 1).trim()
    if (Number.isInteger(pid) && pid > 0 && executableName.length > 0) {
      entries.push({ pid, executableName, commandLine: middle.slice(0, secondLastComma).trim() })
    }
  }
  return entries
}

const MACOS_APP_EXECUTABLE_PATTERN =
  /^(\/(?:(?!\s+\/|\s+-)[^\r\n])*?\.app\/Contents\/MacOS\/(.+?))(?=\s+-|\s+(?:about:|https?:\/\/|chrome:|file:)|$)/i

function extractPosixExecutable(commandLine: string): string {
  const quoted = /^"([^"]+)"|^'([^']+)'/.exec(commandLine)
  const quotedPath = quoted?.[1] ?? quoted?.[2]
  if (quotedPath !== undefined && quotedPath.length > 0) {
    return normalizeExecutableName(quotedPath)
  }
  const macAppMatch = MACOS_APP_EXECUTABLE_PATTERN.exec(commandLine)
  if (macAppMatch?.[2] !== undefined && macAppMatch[2].trim().length > 0) {
    return normalizeExecutableName(macAppMatch[2])
  }
  const firstToken = /^(\S+)/.exec(commandLine)?.[1] ?? ''
  return normalizeExecutableName(firstToken)
}

/** Parses `ps -eo pid=,args=` output into normalized `ProcessEntry` records (including macOS `.app` paths). */
export function parsePosixPsOutput(stdout: string): readonly ProcessEntry[] {
  const entries: ProcessEntry[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\d+)\s+(.+)$/.exec(line.trim())
    if (match?.[1] === undefined || match[2] === undefined) {
      continue
    }
    const pid = Number.parseInt(match[1], 10)
    const commandLine = match[2].trim()
    const executableName = extractPosixExecutable(commandLine)
    if (Number.isInteger(pid) && pid > 0 && executableName.length > 0) {
      entries.push({ pid, executableName, commandLine })
    }
  }
  return entries
}

async function queryProcessesWindows(): Promise<readonly ProcessEntry[]> {
  const script = [
    "$ErrorActionPreference='Stop'",
    'Get-CimInstance Win32_Process -OperationTimeoutSec 10 |',
    "  Where-Object { $_.CommandLine -like '*--user-data-dir*' } |",
    "  ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name + '|' + $_.CommandLine }",
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const execOpts = {
    shell: false,
    encoding: 'utf8' as const,
    timeout: DEFAULT_QUERY_TIMEOUT_MS,
    maxBuffer: MAX_QUERY_BUFFER_BYTES,
    windowsHide: true,
  }

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      execOpts,
    )
    return parseWindowsPipeOutput(stdout)
  } catch {
    try {
      const wmicArgs = ['process', 'where', "CommandLine like '%--user-data-dir%'", 'get', 'CommandLine,Name,ProcessId', '/format:csv']
      const { stdout } = await execFileAsync('wmic', wmicArgs, execOpts)
      return parseWmicCsvOutput(stdout)
    } catch {
      return []
    }
  }
}

async function queryProcessesPosix(): Promise<readonly ProcessEntry[]> {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], {
      shell: false,
      encoding: 'utf8',
      timeout: DEFAULT_QUERY_TIMEOUT_MS,
      maxBuffer: MAX_QUERY_BUFFER_BYTES,
    })
    return parsePosixPsOutput(stdout)
  } catch {
    return []
  }
}

/** Default OS process scanner using `execFile` with `shell: false`. */
export async function defaultQueryProcesses(): Promise<readonly ProcessEntry[]> {
  return process.platform === 'win32' ? queryProcessesWindows() : queryProcessesPosix()
}

/** Default native OS process terminator using `taskkill` (Windows) or `process.kill` (POSIX). */
export async function defaultKillProcess(pid: number, force = false): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return
  }

  if (process.platform === 'win32') {
    const args = ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])]
    try {
      await execFileAsync('taskkill', args, {
        shell: false,
        windowsHide: true,
        timeout: DEFAULT_KILL_TIMEOUT_MS,
      })
    } catch (error: unknown) {
      if (!defaultIsProcessAlive(pid)) {
        return
      }
      throw BrowserDeckError.wrap(error, 'PROCESS_TERMINATION_FAILED', {
        phase: 'kill-process',
        details: { pid, force },
      })
    }
    return
  }

  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM')
  } catch (error: unknown) {
    if (getErrnoCode(error) === 'ESRCH') {
      return
    }
    throw BrowserDeckError.wrap(error, 'PROCESS_TERMINATION_FAILED', {
      phase: 'kill-process',
      details: { pid, force },
    })
  }
}

async function readDevToolsActivePort(
  profileDir: string,
): Promise<{ readonly port: number; readonly wsPath: string } | null> {
  let content: string
  try {
    content = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8')
  } catch {
    return null
  }
  const lines = content.split(/\r?\n/).map((line) => line.trim())
  const portLine = lines[0]
  const wsPath = lines[1]
  if (portLine === undefined || !/^\d+$/.test(portLine) || wsPath === undefined) {
    return null
  }
  const port = Number.parseInt(portLine, 10)
  return Number.isInteger(port) && port >= 1 && port <= 65535 && wsPath.startsWith('/')
    ? { port, wsPath }
    : null
}

/**
 * Discovers and terminates orphaned browser processes tied to a profile directory,
 * combining graceful `DevToolsActivePort` close, whitelisted OS scan, newest-seq caching,
 * and stale profile lock artifact cleanup.
 */
/** Sends a minimal RFC 6455 `Browser.close` CDP command over loopback without external deps. */
function defaultCdpGracefulClose(port: number, wsPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: wsPath.startsWith('/') ? wsPath : `/${wsPath}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    })
    const timer = setTimeout(() => {
      req.destroy()
      finish(false)
    }, DEFAULT_CDP_CLOSE_TIMEOUT_MS)
    timer.unref()

    req.once('upgrade', (_res, socket) => {
      const payload = Buffer.from('{"id":1,"method":"Browser.close"}', 'utf8')
      const mask = randomBytes(4)
      const frame = Buffer.alloc(6 + payload.length)
      frame[0] = 0x81
      frame[1] = 0x80 | payload.length
      mask.copy(frame, 2)
      for (let i = 0; i < payload.length; i += 1) {
        frame[6 + i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0)
      }
      socket.once('data', () => {
        socket.destroy()
        finish(true)
      })
      socket.once('end', () => finish(true))
      socket.once('close', () => finish(true))
      socket.once('error', () => finish(false))
      socket.write(frame)
    })
    req.once('response', (res) => {
      res.resume()
      finish(false)
    })
    req.once('error', () => finish(false))
    req.end()
  })
}

export class OrphanReaper {
  readonly #queryProcesses: ProcessQueryRunner
  readonly #killProcess: ProcessKiller
  readonly #allowedExecutables: ReadonlySet<string>
  readonly #cacheTtlMs: number
  readonly #cdpGracefulClose?: ((port: number, wsPath: string) => Promise<boolean>) | undefined
  readonly #logger: Logger
  readonly #now: () => number
  readonly #platform: NodeJS.Platform

  #querySeq = 0
  #cache: CachedProcessSnapshot | null = null
  #pendingQuery: Promise<readonly ProcessEntry[]> | null = null

  constructor(options?: OrphanReaperOptions) {
    this.#queryProcesses = options?.queryProcesses ?? defaultQueryProcesses
    this.#killProcess = options?.killProcess ?? defaultKillProcess
    this.#allowedExecutables = new Set(
      (options?.allowedExecutables ?? DEFAULT_ALLOWED_EXECUTABLES).map(normalizeExecutableName),
    )
    this.#cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.#cdpGracefulClose = options?.cdpGracefulClose ?? defaultCdpGracefulClose
    this.#logger = options?.logger ?? NOOP_LOGGER
    this.#now = options?.now ?? Date.now
    this.#platform = options?.platform ?? process.platform
  }

  /** Closes an orphaned browser holding `profileDir` via CDP or allowlisted OS scan. */
  async killOrphanByProfile(
    profileDir: string,
    options?: KillOrphanOptions,
  ): Promise<KillOrphanResult> {
    const bypassCache = options?.bypassCache === true
    if (
      !bypassCache &&
      this.#cdpGracefulClose !== undefined &&
      existsSync(join(profileDir, 'DevToolsActivePort'))
    ) {
      if (await this.#tryGracefulCdpClose(profileDir)) {
        await this.cleanupStaleArtifacts(profileDir).catch(() => undefined)
        return { killedPids: [], usedCdpClose: true }
      }
    }

    const targetKey = normalizeLockTargetKey(profileDir, this.#platform)
    if (targetKey.length === 0) {
      return { killedPids: [], usedCdpClose: false }
    }

    let entries: readonly ProcessEntry[]
    try {
      entries = await this.#getProcessSnapshot(bypassCache)
    } catch (error: unknown) {
      throw BrowserDeckError.wrap(error, 'ORPHAN_CLEANUP_FAILED', {
        phase: 'orphan-reap',
        details: { profileDir },
      })
    }

    const killedPids: number[] = []
    for (const pid of this.#matchProfilePids(entries, targetKey)) {
      try {
        await this.#killProcess(pid, true)
        killedPids.push(pid)
      } catch (error: unknown) {
        this.#logger.warn('Failed to kill orphan browser process', {
          pid,
          profileDir,
          error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
        })
      }
    }

    return { killedPids, usedCdpClose: false }
  }

  /** Removes stale Chromium singleton/DevTools lock files from `profileDir`, ignoring `ENOENT`. */
  async cleanupStaleArtifacts(profileDir: string): Promise<readonly string[]> {
    const removed: string[] = []
    for (const artifact of STALE_PROFILE_ARTIFACTS) {
      const artifactPath = join(profileDir, artifact)
      try {
        await unlink(artifactPath)
        removed.push(artifactPath)
      } catch (error: unknown) {
        if (getErrnoCode(error) !== 'ENOENT') {
          this.#logger.warn('Failed to remove stale profile artifact', {
            artifactPath,
            error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
          })
        }
      }
    }
    return removed
  }

  async #tryGracefulCdpClose(profileDir: string): Promise<boolean> {
    if (this.#cdpGracefulClose === undefined) {
      return false
    }
    const activePort = await readDevToolsActivePort(profileDir)
    if (activePort === null) {
      return false
    }
    try {
      return await this.#cdpGracefulClose(activePort.port, activePort.wsPath)
    } catch (error: unknown) {
      this.#logger.debug('Graceful CDP orphan close failed; falling back to process scan', {
        profileDir,
        port: activePort.port,
        error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
      })
      return false
    }
  }

  async #getProcessSnapshot(bypassCache: boolean): Promise<readonly ProcessEntry[]> {
    if (!bypassCache) {
      if (this.#cache !== null && this.#now() - this.#cache.timestamp < this.#cacheTtlMs) {
        return this.#cache.entries
      }
      if (this.#pendingQuery !== null) {
        return this.#pendingQuery
      }
    }

    const seq = ++this.#querySeq
    const pending = this.#queryProcesses()
    this.#pendingQuery = pending
    try {
      const entries = await pending
      if (seq === this.#querySeq) {
        this.#cache = { timestamp: this.#now(), entries }
      }
      return entries
    } finally {
      if (this.#pendingQuery === pending) {
        this.#pendingQuery = null
      }
    }
  }

  #matchProfilePids(entries: readonly ProcessEntry[], normalizedTarget: string): readonly number[] {
    const matched = new Set<number>()
    for (const entry of entries) {
      if (!Number.isInteger(entry.pid) || entry.pid <= 0 || entry.pid === process.pid) {
        continue
      }
      if (!this.#allowedExecutables.has(normalizeExecutableName(entry.executableName))) {
        continue
      }
      const extractedDir = extractUserDataDir(entry.commandLine)
      if (
        extractedDir !== null &&
        normalizeLockTargetKey(extractedDir, this.#platform) === normalizedTarget
      ) {
        matched.add(entry.pid)
      }
    }
    return Array.from(matched)
  }
}
