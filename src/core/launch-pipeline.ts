import { resolve } from 'node:path'
import type {
  BrowserControlAdapter,
  BrowserSession,
  LaunchStrategy,
  LaunchStrategyContext,
} from '../contracts/adapter.js'
import { NOOP_LOGGER, emitProgress, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger, ProgressCallback } from '../contracts/logger.js'
import type { BrowserSessionConfig, ParsedProxy, WindowRect } from '../contracts/types.js'
import { BrowserDeckError, isBrowserDeckError } from '../errors.js'
import type { PositionManager } from '../layout/position-pool.js'
import type { ExitIpResolver } from '../network/exit-ip.js'
import type { HttpAuthTunnelRegistry } from '../network/http-auth-tunnel.js'
import { normalizeProxyConfig } from '../network/proxy-parser.js'
import type { SocksTunnelManager } from '../network/socks-tunnel.js'
import { getAvailableTcpPort } from '../process/launcher.js'
import { acquireProfileLock } from '../process/profile-lock.js'
import type { ProfileLockHandle } from '../process/profile-lock.js'
import type { ShutdownController } from '../process/shutdown.js'
import { BrowserArgPolicy, validateLaunchArgs } from './arg-policy.js'

/** Maximum number of concurrent browser session teardowns allowed per shared semaphore. */
export const MAX_CONCURRENT_SHUTDOWNS = 3

/** FIFO async semaphore capping concurrent browser teardowns without counter race gaps. */
export class StopSemaphore {
  readonly #maxConcurrency: number
  #active = 0
  readonly #queue: Array<() => void> = []

  constructor(maxConcurrency = MAX_CONCURRENT_SHUTDOWNS) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0) {
      throw new BrowserDeckError('INVALID_CONFIG', 'maxConcurrency must be a positive integer', {
        phase: 'shutdown',
      })
    }
    this.#maxConcurrency = maxConcurrency
  }

  /** Acquires a teardown slot in strict FIFO order and returns an idempotent release callback. */
  async acquire(): Promise<() => void> {
    if (this.#active < this.#maxConcurrency) {
      this.#active += 1
    } else {
      await new Promise<void>((resolve) => {
        this.#queue.push(resolve)
      })
    }

    let released = false
    return (): void => {
      if (released) return
      released = true
      const next = this.#queue.shift()
      if (next !== undefined) {
        next()
        return
      }
      this.#active = Math.max(0, this.#active - 1)
    }
  }
}

/** Result payload resolved by `StandardBrowserSession.start`. */
export interface BrowserSessionStartResult<TBrowser = unknown, TPage = unknown> {
  readonly browser: TBrowser
  readonly page: TPage
  readonly debugPort: number
}

/** Shared subsystem dependencies injected into `StandardBrowserSession`. */
export interface StandardBrowserSessionDeps {
  readonly httpTunnelRegistry: HttpAuthTunnelRegistry
  readonly socksTunnelManager: SocksTunnelManager
  readonly shutdown: ShutdownController
  readonly positionManager?: PositionManager | undefined
  readonly exitIpResolver?: ExitIpResolver | undefined
  readonly argPolicy?: BrowserArgPolicy | undefined
  readonly lockDir?: string | undefined
  readonly allocatePort?: (() => Promise<number>) | undefined
  readonly stopSemaphore?: StopSemaphore | undefined
  readonly onStopped?: (() => void) | undefined
}

interface SessionResourceState<TBrowser> {
  lockHandle: ProfileLockHandle | null
  positionAcquired: boolean
  httpTunnelStarted: boolean
  socksTunnelStarted: boolean
  browser: TBrowser | undefined
  strategyCtx: LaunchStrategyContext | undefined
}

function isObjectRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object'
}

function invalidConfig(message: string, profileId?: string): BrowserDeckError {
  return new BrowserDeckError('INVALID_CONFIG', message, { profileId, phase: 'validate-config' })
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Validates `BrowserSessionConfig` at the facade/session boundary before any resource allocation. */
export function validateSessionConfig<TBrowser, TPage>(
  config: BrowserSessionConfig<TBrowser, TPage>,
): void {
  if (!isObjectRecord(config)) throw invalidConfig('BrowserSessionConfig must be an object')
  const launchOptions: unknown = config.launchOptions
  if (!isObjectRecord(launchOptions)) throw invalidConfig('launchOptions is required')

  const profileId = launchOptions['profileId']
  if (!isNonEmptyString(profileId)) {
    throw invalidConfig('launchOptions.profileId must be a non-empty string')
  }
  if (!isNonEmptyString(launchOptions['executablePath'])) {
    throw invalidConfig('launchOptions.executablePath must be a non-empty string', profileId)
  }
  if (!isNonEmptyString(launchOptions['userDataDir'])) {
    throw invalidConfig('launchOptions.userDataDir must be a non-empty string', profileId)
  }

  const debugPort = launchOptions['debugPort']
  if (
    debugPort !== undefined &&
    (typeof debugPort !== 'number' || !Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65535)
  ) {
    throw invalidConfig('launchOptions.debugPort must be an integer between 1 and 65535', profileId)
  }

  const adapter: unknown = config.adapter
  if (
    !isObjectRecord(adapter) ||
    typeof adapter['launch'] !== 'function' ||
    typeof adapter['acquirePage'] !== 'function' ||
    typeof adapter['close'] !== 'function'
  ) {
    throw invalidConfig('adapter must implement launch, acquirePage, and close', profileId)
  }
}

function isSocksProtocol(protocol: ParsedProxy['protocol']): boolean {
  return protocol === 'socks4' || protocol === 'socks4a' || protocol === 'socks5' || protocol === 'socks5h'
}

function formatErrorMessage(error: unknown): string {
  return redactProxyCredentials(error instanceof Error ? error.message : String(error))
}

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return AbortSignal.any([a, b])
}

function throwIfAborted(signal: AbortSignal | undefined, profileId: string, phase: string): void {
  if (signal?.aborted !== true) return
  if (isBrowserDeckError(signal.reason)) {
    throw BrowserDeckError.wrap(signal.reason, signal.reason.code, { profileId, phase })
  }
  throw new BrowserDeckError('PROCESS_LAUNCH_FAILED', `Launch aborted during ${phase}`, { profileId, phase, cause: signal.reason })
}

async function runCleanupStep(label: string, action: () => Promise<void> | void, errors: string[]): Promise<void> {
  try {
    await action()
  } catch (error: unknown) {
    errors.push(`${label}: ${formatErrorMessage(error)}`)
  }
}

/**
 * Staged browser session orchestrator with serialized `start()`/`stop()`,
 * explicit pre-strategy tunnel setup, full rollback preserving primary errors,
 * and a `MAX_CONCURRENT_SHUTDOWNS` FIFO stop semaphore.
 */
export class StandardBrowserSession<TBrowser = unknown, TPage = unknown>
  implements BrowserSession<TBrowser, TPage>
{
  readonly #config: BrowserSessionConfig<TBrowser, TPage>
  readonly #deps: StandardBrowserSessionDeps
  readonly #logger: Logger
  readonly #onProgress: ProgressCallback | undefined
  readonly #argPolicy: BrowserArgPolicy
  readonly #stopSemaphore: StopSemaphore

  #running = false
  #page: TPage | undefined
  #debugPort: number | undefined
  #resources: SessionResourceState<TBrowser> | null = null
  #startPromise: Promise<BrowserSessionStartResult<TBrowser, TPage>> | null = null
  #stopPromise: Promise<void> | null = null

  constructor(config: BrowserSessionConfig<TBrowser, TPage>, deps: StandardBrowserSessionDeps) {
    validateSessionConfig(config)
    this.#config = config
    this.#deps = deps
    this.#logger = config.logger ?? NOOP_LOGGER
    this.#onProgress = config.onProgress
    this.#argPolicy = deps.argPolicy ?? new BrowserArgPolicy()
    this.#stopSemaphore = deps.stopSemaphore ?? new StopSemaphore(MAX_CONCURRENT_SHUTDOWNS)
  }

  /** Profile identifier owned by this session. */
  get profileId(): string {
    return this.#config.launchOptions.profileId
  }

  /** Whether the session has completed startup and is currently active. */
  get isRunning(): boolean {
    return this.#running
  }

  /** Starts the browser session through all 10 staged phases with serialized concurrency. */
  start(): Promise<BrowserSessionStartResult<TBrowser, TPage>> {
    if (this.#running && this.#resources?.browser !== undefined && this.#page !== undefined && this.#debugPort !== undefined) {
      return Promise.resolve({ browser: this.#resources.browser, page: this.#page, debugPort: this.#debugPort })
    }
    if (this.#startPromise !== null) return this.#startPromise
    const task = this.#runStart().finally(() => {
      if (this.#startPromise === task) this.#startPromise = null
    })
    this.#startPromise = task
    return task
  }

  /** Stops the browser session cleanly, waiting for any in-flight start and respecting the FIFO stop semaphore. */
  stop(): Promise<void> {
    if (this.#stopPromise !== null) return this.#stopPromise
    const task = this.#runStop().finally(() => {
      if (this.#stopPromise === task) this.#stopPromise = null
    })
    this.#stopPromise = task
    return task
  }

  async #runStart(): Promise<BrowserSessionStartResult<TBrowser, TPage>> {
    if (this.#stopPromise !== null) await this.#stopPromise.catch(() => undefined)

    const { launchOptions, adapter, strategy } = this.#config
    const { profileId } = launchOptions
    const effectiveSignal = combineSignals(launchOptions.signal, this.#deps.shutdown.signal)
    const resources: SessionResourceState<TBrowser> = {
      lockHandle: null,
      positionAcquired: false,
      httpTunnelStarted: false,
      socksTunnelStarted: false,
      browser: undefined,
      strategyCtx: undefined,
    }

    try {
      this.#emit('validate', 5, 'Validating launch configuration')
      this.#deps.shutdown.throwIfShuttingDown('session-start')
      throwIfAborted(effectiveSignal, profileId, 'validate')

      this.#emit('profile-lock', 15, 'Acquiring profile lock')
      resources.lockHandle = await acquireProfileLock(resolve(launchOptions.userDataDir), {
        lockDir: this.#deps.lockDir,
        signal: effectiveSignal,
        logger: this.#logger,
      })
      this.#deps.shutdown.throwIfShuttingDown('session-start')
      throwIfAborted(effectiveSignal, profileId, 'profile-lock')

      this.#emit('port', 25, 'Allocating debug port')
      const debugPort = launchOptions.debugPort ?? (await (this.#deps.allocatePort ?? getAvailableTcpPort)())
      if (!Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65535) {
        throw new BrowserDeckError('PORT_ALLOCATION_FAILED', `Invalid allocated port: ${debugPort}`, { profileId, phase: 'port' })
      }

      const windowRect = await this.#resolveWindowRect(profileId, resources, effectiveSignal)
      const upstreamProxy = await this.#resolveAndVerifyProxy(profileId, effectiveSignal)
      this.#deps.shutdown.throwIfShuttingDown('session-start')
      throwIfAborted(effectiveSignal, profileId, 'tunnel')
      const effectiveProxy = await this.#setupLocalTunnel(profileId, upstreamProxy, strategy, resources)
      const strategyCtx: LaunchStrategyContext = {
        launchOptions, debugPort, upstreamProxy, effectiveProxy, windowRect,
        logger: this.#logger, signal: effectiveSignal,
      }
      resources.strategyCtx = strategyCtx

      if (strategy?.beforeMake !== undefined) {
        this.#emit('strategy-before-make', 55, 'Running strategy beforeMake')
        await strategy.beforeMake(strategyCtx)
      }

      this.#emit('args', 65, 'Building and validating launch arguments')
      const strategyArgs = strategy !== undefined ? await strategy.buildArgs(strategyCtx) : []
      const finalArgs = validateLaunchArgs(
        this.#argPolicy.apply({
          engine: launchOptions.engine ?? 'chromium',
          args: [...strategyArgs, ...(launchOptions.args ?? [])],
          userDataDir: launchOptions.userDataDir,
          debugPort, windowRect, headless: launchOptions.headless, effectiveProxy,
        }),
      )

      this.#deps.shutdown.throwIfShuttingDown('session-start')
      throwIfAborted(effectiveSignal, profileId, 'launch')

      this.#emit('launch', 80, 'Launching browser via control adapter')
      const handle = await adapter.launch({
        profileId, executablePath: launchOptions.executablePath, args: finalArgs,
        userDataDir: launchOptions.userDataDir, debugPort,
        launchTimeoutMs: launchOptions.launchTimeoutMs, signal: effectiveSignal,
      })
      resources.browser = handle.browser

      this.#emit('page', 90, 'Acquiring initial browser page')
      const page = await adapter.acquirePage(handle.browser, {
        timeoutMs: launchOptions.launchTimeoutMs, signal: effectiveSignal,
      })

      await this.#applyPostPageHooks(adapter, page, upstreamProxy, strategy, strategyCtx)
      this.#deps.shutdown.throwIfShuttingDown('session-start')
      throwIfAborted(effectiveSignal, profileId, 'ready')
      this.#resources = resources
      this.#page = page
      this.#debugPort = handle.debugPort
      this.#running = true
      this.#emit('ready', 100, 'Browser session ready')
      return { browser: handle.browser, page, debugPort: handle.debugPort }
    } catch (primaryRaw: unknown) {
      const primary = BrowserDeckError.wrap(primaryRaw, 'PROCESS_LAUNCH_FAILED', { profileId, phase: 'start' })
      const cleanupErrors = await this.#rollbackResources(resources)
      this.#clearState()
      if (cleanupErrors.length > 0) {
        const existing = primary.details?.['cleanupErrors']
        const merged = Array.isArray(existing) ? [...existing, ...cleanupErrors] : cleanupErrors
        throw BrowserDeckError.wrap(primary, primary.code, { details: { cleanupErrors: merged } })
      }
      throw primary
    }
  }

  async #resolveWindowRect(
    profileId: string,
    resources: SessionResourceState<TBrowser>,
    signal: AbortSignal | undefined,
  ): Promise<WindowRect | undefined> {
    const { launchOptions } = this.#config
    if (launchOptions.windowRect !== undefined) return launchOptions.windowRect
    if (launchOptions.autoPosition === true && this.#deps.positionManager !== undefined) {
      this.#emit('layout', 32, 'Acquiring window position')
      const rect = await this.#deps.positionManager.acquire(profileId, {
        priority: launchOptions.positionPriority,
        signal,
      })
      resources.positionAcquired = true
      return rect
    }
    return undefined
  }

  async #resolveAndVerifyProxy(
    profileId: string,
    signal: AbortSignal | undefined,
  ): Promise<ParsedProxy | undefined> {
    const { launchOptions } = this.#config
    if (launchOptions.proxy === undefined) return undefined
    const upstreamProxy = normalizeProxyConfig(launchOptions.proxy)
    if (launchOptions.verifyProxy === true && this.#deps.exitIpResolver !== undefined) {
      this.#emit('verify-proxy', 40, 'Verifying upstream proxy exit IP')
      await this.#deps.exitIpResolver.resolveExitIp({
        cacheKey: `${upstreamProxy.protocol}://${upstreamProxy.host}:${upstreamProxy.port}`,
        proxy: upstreamProxy,
        ...(signal !== undefined ? { signal } : {}),
      })
      this.#logger.debug('Verified proxy exit IP', { profileId })
    }
    return upstreamProxy
  }

  async #setupLocalTunnel(
    profileId: string,
    upstreamProxy: ParsedProxy | undefined,
    strategy: LaunchStrategy | undefined,
    resources: SessionResourceState<TBrowser>,
  ): Promise<ParsedProxy | undefined> {
    if (upstreamProxy === undefined || strategy?.useLocalTunnel === false) return upstreamProxy
    if (isSocksProtocol(upstreamProxy.protocol)) {
      this.#emit('tunnel', 48, 'Starting local SOCKS5 tunnel')
      const acquired = await this.#deps.socksTunnelManager.startTunnel(profileId, upstreamProxy)
      resources.socksTunnelStarted = true
      return { protocol: 'socks5', host: acquired.host, port: acquired.port }
    }
    if (upstreamProxy.username !== undefined || upstreamProxy.password !== undefined) {
      this.#emit('tunnel', 48, 'Starting local HTTP auth tunnel')
      const acquired = await this.#deps.httpTunnelRegistry.acquire(profileId, {
        upstream: upstreamProxy,
        logger: this.#logger,
      })
      resources.httpTunnelStarted = true
      return { protocol: 'http', host: acquired.host, port: acquired.port }
    }
    return upstreamProxy
  }

  async #applyPostPageHooks(
    adapter: BrowserControlAdapter<TBrowser, TPage>,
    page: TPage,
    upstreamProxy: ParsedProxy | undefined,
    strategy: LaunchStrategy | undefined,
    strategyCtx: LaunchStrategyContext,
  ): Promise<void> {
    const { launchOptions } = this.#config
    const hasHttpAuth =
      upstreamProxy !== undefined &&
      !isSocksProtocol(upstreamProxy.protocol) &&
      (upstreamProxy.username !== undefined || upstreamProxy.password !== undefined)

    if (strategy?.useLocalTunnel === false && hasHttpAuth && adapter.applyProxyAuth !== undefined) {
      await adapter.applyProxyAuth(page, { username: upstreamProxy.username ?? '', password: upstreamProxy.password ?? '' })
    }
    if (adapter.applyEmulation !== undefined && (launchOptions.timezone !== undefined || launchOptions.locale !== undefined)) {
      await adapter.applyEmulation(page, { timezone: launchOptions.timezone, locale: launchOptions.locale })
    }
    if (strategy?.afterPageAcquisition !== undefined) {
      await strategy.afterPageAcquisition(page, strategyCtx)
    }
  }

  async #closeBrowser(browser: TBrowser, profileId: string): Promise<void> {
    const { adapter } = this.#config
    await (adapter.quit !== undefined ? adapter.quit(browser, profileId) : adapter.close(browser))
  }

  async #rollbackResources(resources: SessionResourceState<TBrowser>): Promise<string[]> {
    const errors: string[] = []
    const profileId = this.profileId
    if (resources.browser !== undefined) {
      const target = resources.browser
      await runCleanupStep('browser close failed', () => this.#closeBrowser(target, profileId), errors)
    }
    if (resources.httpTunnelStarted) {
      await runCleanupStep('http tunnel release failed', () => this.#deps.httpTunnelRegistry.release(profileId), errors)
    }
    if (resources.socksTunnelStarted) {
      await runCleanupStep('socks tunnel stop failed', () => this.#deps.socksTunnelManager.stopTunnel(profileId), errors)
    }
    if (resources.positionAcquired) {
      await runCleanupStep('position release failed', () => { this.#deps.positionManager?.release(profileId) }, errors)
    }
    if (resources.lockHandle !== null) {
      const lock = resources.lockHandle
      await runCleanupStep('profile lock release failed', () => lock.release(), errors)
    }
    return errors
  }

  async #runStop(): Promise<void> {
    if (this.#startPromise !== null) await this.#startPromise.catch(() => undefined)
    const resources = this.#resources
    if (!this.#running && resources === null) {
      this.#deps.onStopped?.()
      return
    }

    const releaseSlot = await this.#stopSemaphore.acquire()
    const { strategy } = this.#config
    const profileId = this.profileId
    this.#clearState()

    try {
      let primaryStopError: unknown
      const cleanupErrors: string[] = []

      if (strategy?.beforeStop !== undefined && resources?.strategyCtx !== undefined) {
        try {
          await strategy.beforeStop(resources.strategyCtx)
        } catch (error: unknown) {
          primaryStopError = error
        }
      }
      if (resources?.browser !== undefined) {
        try {
          await this.#closeBrowser(resources.browser, profileId)
        } catch (error: unknown) {
          if (primaryStopError === undefined) primaryStopError = error
          else cleanupErrors.push(`browser close failed: ${formatErrorMessage(error)}`)
        }
      }
      if (resources !== null) {
        cleanupErrors.push(...(await this.#rollbackResources({ ...resources, browser: undefined })))
      }
      if (strategy?.afterStop !== undefined && resources?.strategyCtx !== undefined) {
        const ctx = resources.strategyCtx
        await runCleanupStep('afterStop failed', () => strategy.afterStop?.(ctx), cleanupErrors)
      }

      if (primaryStopError !== undefined) {
        const wrapped = BrowserDeckError.wrap(primaryStopError, 'PROCESS_TERMINATION_FAILED', {
          profileId,
          phase: 'stop',
        })
        throw cleanupErrors.length > 0
          ? BrowserDeckError.wrap(wrapped, wrapped.code, { details: { cleanupErrors } })
          : wrapped
      }
      if (cleanupErrors.length > 0) {
        this.#logger.warn('Non-fatal cleanup warnings during session stop', { profileId, cleanupErrors })
      }
    } finally {
      releaseSlot()
      this.#deps.onStopped?.()
    }
  }

  #clearState(): void {
    this.#running = false
    this.#page = undefined
    this.#debugPort = undefined
    this.#resources = null
  }

  #emit(stage: string, progress: number, message: string): void {
    emitProgress(this.#onProgress, { stage, progress, message, profileId: this.profileId }, this.#logger)
  }
}
