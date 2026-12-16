import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import type { BrowserLaunchConfig } from '../contracts/types.js'
import { BrowserDeckError, isBrowserDeckError } from '../errors.js'
import { defaultKillProcess } from './orphan-reaper.js'
import type { OrphanReaper, ProcessKiller } from './orphan-reaper.js'
import type { ShutdownController } from './shutdown.js'

const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000
const DEFAULT_GRACEFUL_QUIT_TIMEOUT_MS = 5_000
const DEFAULT_FORCE_EXIT_WAIT_MS = 1_500
const DEFAULT_RETRY_DELAY_MS = 100
const MAX_LAUNCH_RETRIES = 1
const MAX_STDERR_PREVIEW_LINES = 20
const DEVTOOLS_WS_PATTERN = /DevTools listening on (ws:\/\/[^\s]+)/

/** Runtime metadata for an active managed browser process. */
export interface ManagedProcessInfo {
  readonly profileId: string
  readonly pid: number
  readonly debugPort: number
  readonly wsEndpoint?: string | undefined
  readonly startedAt: number
}

/** Configuration options for `ProcessManager` / `ProcessLauncher`. */
export interface ProcessLauncherOptions {
  readonly spawnFn?: typeof spawn | undefined
  readonly killProcess?: ProcessKiller | undefined
  readonly orphanReaper?: OrphanReaper | undefined
  readonly shutdown?: ShutdownController | undefined
  readonly logger?: Logger | undefined
  readonly retryDelayMs?: number | undefined
}

interface ActiveProcessEntry {
  readonly info: ManagedProcessInfo
  readonly child: ChildProcess
  readonly exitPromise: Promise<void>
}

class RetryableConnectFailure {
  constructor(readonly error: BrowserDeckError) {}
}

function isChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function launchErr(
  profileId: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  cause?: unknown,
): BrowserDeckError {
  return new BrowserDeckError('PROCESS_LAUNCH_FAILED', message, {
    profileId,
    phase: 'launch',
    details,
    cause,
  })
}

function abortErr(signal: AbortSignal, profileId: string, message: string): BrowserDeckError {
  return isBrowserDeckError(signal.reason)
    ? signal.reason
    : launchErr(profileId, message, undefined, signal.reason)
}

function linkAbortSignals(
  first?: AbortSignal,
  second?: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController()
  const sources = [first, second].filter((sig): sig is AbortSignal => sig !== undefined)
  for (const source of sources) {
    if (source.aborted) {
      controller.abort(source.reason)
      return { signal: controller.signal, dispose: () => undefined }
    }
  }
  const listeners = sources.map((source) => {
    const handler = (): void => controller.abort(source.reason)
    source.addEventListener('abort', handler, { once: true })
    return { source, handler }
  })
  return {
    signal: controller.signal,
    dispose: (): void => {
      for (const item of listeners) {
        item.source.removeEventListener('abort', item.handler)
      }
    },
  }
}

function isTransientCdpRaceError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return (
    msg.includes('1006') ||
    msg.includes('target closed') ||
    msg.includes('session closed') ||
    msg.includes('browser has been closed')
  )
}

function abortableDelay(ms: number, signal: AbortSignal, profileId: string): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(abortErr(signal, profileId, 'Process launch aborted'))
  }
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortErr(signal, profileId, 'Process launch aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(ok)
      }
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    promise.then(() => finish(true), () => finish(false))
  })
}

function scrapeDevToolsEndpoint(
  child: ChildProcess,
  profileId: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (isChildExited(child)) {
    return Promise.reject(
      launchErr(profileId, 'Browser exited immediately on spawn', {
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      }),
    )
  }
  if (child.stderr === null) {
    return Promise.reject(launchErr(profileId, 'Browser stderr stream is unavailable'))
  }

  const rl = createInterface({ input: child.stderr })
  const preview: string[] = []

  return new Promise<string>((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | null = null

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      rl.off('line', onLine)
      rl.off('close', onClose)
      rl.close()
      child.off('exit', onExit)
      child.off('error', onError)
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (error: BrowserDeckError): void => {
      if (!settled) {
        settled = true
        cleanup()
        reject(error)
      }
    }

    const onLine = (line: string): void => {
      if (preview.length < MAX_STDERR_PREVIEW_LINES) {
        preview.push(line)
      }
      const wsEndpoint = DEVTOOLS_WS_PATTERN.exec(line)?.[1]
      if (wsEndpoint !== undefined && !settled) {
        settled = true
        cleanup()
        resolve(wsEndpoint)
      }
    }

    const previewText = (): string => redactProxyCredentials(preview.join('\n'))

    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null): void =>
      fail(
        launchErr(profileId, `Browser exited before DevTools endpoint (code=${String(code)})`, {
          exitCode: code,
          signalCode: exitSignal,
          stderrPreview: previewText(),
        }),
      )

    const onClose = (): void =>
      fail(launchErr(profileId, 'Browser stderr closed before DevTools endpoint', { stderrPreview: previewText() }))

    const onError = (error: Error): void =>
      fail(BrowserDeckError.wrap(error, 'PROCESS_LAUNCH_FAILED', { profileId, phase: 'launch' }))

    const onAbort = (): void =>
      fail(abortErr(signal, profileId, 'Browser launch aborted while waiting for DevTools'))

    timer = setTimeout(
      () => fail(launchErr(profileId, `Timed out after ${timeoutMs}ms waiting for DevTools endpoint`, { timeoutMs, stderrPreview: previewText() })),
      timeoutMs,
    )

    if (signal.aborted) {
      onAbort()
      return
    }
    rl.on('line', onLine)
    rl.once('close', onClose)
    child.once('exit', onExit)
    child.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Allocates a free ephemeral TCP port on `host` (default `127.0.0.1`) and closes the probe server. */
export function getAvailableTcpPort(host = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    const failPort = (error: unknown): void =>
      reject(BrowserDeckError.wrap(error, 'PORT_ALLOCATION_FAILED', { phase: 'port-allocation', details: { host } }))

    server.once('error', failPort)
    server.listen(0, host, () => {
      const address = server.address()
      const port = address !== null && typeof address !== 'string' && address.port > 0 ? address.port : null
      server.close((closeError?: Error) => {
        if (closeError !== undefined) {
          failPort(closeError)
        } else if (port === null) {
          failPort(new BrowserDeckError('PORT_ALLOCATION_FAILED', 'Failed to allocate ephemeral TCP port'))
        } else {
          resolve(port)
        }
      })
    })
  })
}

/**
 * Manages browser child process spawning, stderr DevTools endpoint discovery,
 * dead-on-arrival guards, single transient CDP `1006` retry, exit cleanup, and termination.
 */
export class ProcessManager {
  readonly #spawnFn: typeof spawn
  readonly #killProcess: ProcessKiller
  readonly #orphanReaper?: OrphanReaper | undefined
  readonly #shutdown?: ShutdownController | undefined
  readonly #logger: Logger
  readonly #retryDelayMs: number
  readonly #activeProcesses = new Map<string, ActiveProcessEntry>()
  readonly #launchingIds = new Set<string>()

  constructor(options?: ProcessLauncherOptions) {
    this.#spawnFn = options?.spawnFn ?? spawn
    this.#killProcess = options?.killProcess ?? defaultKillProcess
    this.#orphanReaper = options?.orphanReaper
    this.#shutdown = options?.shutdown
    this.#logger = options?.logger ?? NOOP_LOGGER
    this.#retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  }

  /** Launches a managed browser process with DOA guards and at most 1 retry on CDP `1006`. */
  async launch(
    config: BrowserLaunchConfig,
    connectFn?: (info: ManagedProcessInfo) => Promise<void>,
  ): Promise<ManagedProcessInfo> {
    this.#shutdown?.throwIfShuttingDown('process launch')
    if (config.executablePath.trim().length === 0) {
      throw new BrowserDeckError('INVALID_CONFIG', 'executablePath must not be empty', {
        profileId: config.profileId,
        phase: 'launch',
      })
    }
    if (this.#activeProcesses.has(config.profileId) || this.#launchingIds.has(config.profileId)) {
      throw launchErr(config.profileId, `Process already active or launching for "${config.profileId}"`)
    }

    this.#launchingIds.add(config.profileId)
    const linked = linkAbortSignals(config.signal, this.#shutdown?.signal)
    try {
      return await this.#launchWithRetry(config, linked.signal, connectFn)
    } finally {
      linked.dispose()
      this.#launchingIds.delete(config.profileId)
    }
  }

  /** Returns active process metadata for `profileId`, if currently tracked. */
  getProcess(profileId: string): ManagedProcessInfo | undefined {
    return this.#activeProcesses.get(profileId)?.info
  }

  /** Lists all currently active managed profile IDs. */
  listActiveIds(): readonly string[] {
    return Array.from(this.#activeProcesses.keys())
  }

  /** Requests non-force termination and waits up to `timeoutMs` for process exit. */
  async requestGracefulQuit(profileId: string, timeoutMs = DEFAULT_GRACEFUL_QUIT_TIMEOUT_MS): Promise<boolean> {
    const entry = this.#activeProcesses.get(profileId)
    if (entry === undefined) {
      return false
    }
    if (isChildExited(entry.child)) {
      return true
    }
    try {
      await this.#killProcess(entry.info.pid, false)
    } catch {
      try {
        entry.child.kill('SIGTERM')
      } catch {
        // Best-effort fallback when OS non-force kill is unavailable
      }
    }
    return waitWithTimeout(entry.exitPromise, timeoutMs)
  }

  /** Terminates a single managed process (graceful first unless `force: true`). */
  async terminateById(profileId: string, force = false): Promise<void> {
    const entry = this.#activeProcesses.get(profileId)
    if (entry === undefined) {
      return
    }
    if (!force && (await this.requestGracefulQuit(profileId, DEFAULT_GRACEFUL_QUIT_TIMEOUT_MS))) {
      return
    }
    if (!isChildExited(entry.child)) {
      await this.#forceKillChild(entry.child, entry.info.pid)
      await waitWithTimeout(entry.exitPromise, DEFAULT_FORCE_EXIT_WAIT_MS)
    }
    if (this.#activeProcesses.get(profileId)?.child === entry.child) {
      this.#activeProcesses.delete(profileId)
    }
  }

  /** Terminates all active managed processes in parallel. */
  async terminateAll(force = false): Promise<void> {
    await Promise.allSettled(this.listActiveIds().map((id) => this.terminateById(id, force)))
  }

  async #launchWithRetry(
    config: BrowserLaunchConfig,
    signal: AbortSignal,
    connectFn?: (info: ManagedProcessInfo) => Promise<void>,
  ): Promise<ManagedProcessInfo> {
    for (let attempt = 0; attempt <= MAX_LAUNCH_RETRIES; attempt += 1) {
      this.#shutdown?.throwIfShuttingDown('process launch')
      if (signal.aborted) {
        throw abortErr(signal, config.profileId, 'Process launch aborted before spawn')
      }
      try {
        return await this.#attemptSingleLaunch(config, signal, connectFn)
      } catch (error: unknown) {
        if (!(error instanceof RetryableConnectFailure)) {
          throw error
        }
        if (attempt >= MAX_LAUNCH_RETRIES || signal.aborted) {
          throw error.error
        }
        this.#logger.warn('Transient CDP failure during launch; retrying once', {
          profileId: config.profileId,
          attempt: attempt + 1,
          error: redactProxyCredentials(error.error.message),
        })
        if (this.#orphanReaper !== undefined) {
          await this.#orphanReaper.killOrphanByProfile(config.userDataDir, { bypassCache: true }).catch(() => undefined)
          await this.#orphanReaper.cleanupStaleArtifacts(config.userDataDir).catch(() => undefined)
        }
        await abortableDelay(this.#retryDelayMs, signal, config.profileId)
      }
    }
    throw launchErr(config.profileId, 'Exhausted process launch retries')
  }

  async #attemptSingleLaunch(
    config: BrowserLaunchConfig,
    signal: AbortSignal,
    connectFn?: (info: ManagedProcessInfo) => Promise<void>,
  ): Promise<ManagedProcessInfo> {
    const child = this.#spawnChild(config)
    let earlyError: Error | undefined
    const onGuardError = (error: Error): void => {
      earlyError = error
    }
    child.on('error', onGuardError)

    try {
      if (child.pid === undefined) {
        await new Promise<void>((resolve) => process.nextTick(resolve))
        throw launchErr(config.profileId, 'Spawned browser process has no PID', undefined, earlyError)
      }
      const pid = child.pid
      const wsEndpoint = await this.#awaitEndpoint(child, pid, config, signal)
      child.stdout?.resume()
      child.stderr?.resume()
      this.#assertAlive(child, pid, config.profileId, 'before becoming ready')

      const info: ManagedProcessInfo = {
        profileId: config.profileId,
        pid,
        debugPort: config.debugPort,
        wsEndpoint,
        startedAt: Date.now(),
      }
      if (connectFn !== undefined) {
        await this.#runConnect(child, info, connectFn)
        this.#assertAlive(child, pid, config.profileId, 'immediately after connect')
      }
      if (signal.aborted) {
        await this.#forceKillChild(child, pid)
        throw abortErr(signal, config.profileId, 'Process launch aborted before registration')
      }
      this.#registerActiveProcess(info, child, config.userDataDir)
      return info
    } finally {
      child.off('error', onGuardError)
    }
  }

  #spawnChild(config: BrowserLaunchConfig): ChildProcess {
    const spawnOptions: SpawnOptions = {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      windowsHide: true,
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      ...(config.env !== undefined ? { env: { ...config.env } } : {}),
    }
    try {
      return this.#spawnFn(config.executablePath, [...config.args], spawnOptions)
    } catch (error: unknown) {
      throw BrowserDeckError.wrap(error, 'PROCESS_LAUNCH_FAILED', { profileId: config.profileId, phase: 'launch' })
    }
  }

  async #awaitEndpoint(child: ChildProcess, pid: number, config: BrowserLaunchConfig, signal: AbortSignal): Promise<string> {
    try {
      return await scrapeDevToolsEndpoint(child, config.profileId, config.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS, signal)
    } catch (error: unknown) {
      await this.#forceKillChild(child, pid)
      throw BrowserDeckError.wrap(error, 'PROCESS_LAUNCH_FAILED', { profileId: config.profileId, phase: 'launch' })
    }
  }

  async #runConnect(child: ChildProcess, info: ManagedProcessInfo, connectFn: (info: ManagedProcessInfo) => Promise<void>): Promise<void> {
    try {
      await connectFn(info)
    } catch (error: unknown) {
      await this.#forceKillChild(child, info.pid)
      const wrapped = BrowserDeckError.wrap(error, 'CDP_CONNECTION_FAILED', { profileId: info.profileId, phase: 'connect' })
      if (isTransientCdpRaceError(error)) {
        throw new RetryableConnectFailure(wrapped)
      }
      throw wrapped
    }
  }

  #assertAlive(child: ChildProcess, pid: number, profileId: string, stage: string): void {
    if (isChildExited(child)) {
      throw launchErr(profileId, `Browser process exited ${stage}`, {
        pid,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      })
    }
  }

  #registerActiveProcess(info: ManagedProcessInfo, child: ChildProcess, userDataDir: string): void {
    const onRuntimeError = (error: Error): void => {
      this.#logger.warn('Managed browser process emitted runtime error', {
        profileId: info.profileId,
        pid: info.pid,
        error: redactProxyCredentials(error.message),
      })
    }
    child.on('error', onRuntimeError)

    const exitPromise = new Promise<void>((resolve) => {
      child.once('exit', () => {
        child.off('error', onRuntimeError)
        if (this.#activeProcesses.get(info.profileId)?.child === child) {
          this.#activeProcesses.delete(info.profileId)
        }
        const cleanup =
          this.#orphanReaper !== undefined
            ? this.#orphanReaper.cleanupStaleArtifacts(userDataDir).catch(() => undefined)
            : Promise.resolve()
        void cleanup.finally(() => resolve())
      })
    })
    this.#activeProcesses.set(info.profileId, { info, child, exitPromise })
  }

  async #forceKillChild(child: ChildProcess, pid: number): Promise<void> {
    if (isChildExited(child)) {
      return
    }
    try {
      await this.#killProcess(pid, true)
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // Process already gone or inaccessible
      }
    }
  }
}

/** Alias for `ProcessManager` exposed for low-level launcher consumers. */
export { ProcessManager as ProcessLauncher }
