import type { BrowserSession, ProfileStore } from './contracts/adapter.js'
import { NOOP_LOGGER } from './contracts/logger.js'
import type { Logger } from './contracts/logger.js'
import type {
  BrowserEngineKind,
  BrowserSessionConfig,
  MonitorConfig,
} from './contracts/types.js'
import { BrowserArgPolicy } from './core/arg-policy.js'
import {
  MAX_CONCURRENT_SHUTDOWNS,
  StandardBrowserSession,
  StopSemaphore,
  validateSessionConfig,
} from './core/launch-pipeline.js'
import { MemoryProfileStore } from './core/profile-store.js'
import { ProviderRegistry } from './core/registry.js'
import type { ProviderFactory, RegisterProviderOptions } from './core/registry.js'
import { BrowserDeckError } from './errors.js'
import { PositionManager } from './layout/position-pool.js'
import { ExitIpResolver } from './network/exit-ip.js'
import type { ExitIpResolverOptions } from './network/exit-ip.js'
import { HttpAuthTunnelRegistry } from './network/http-auth-tunnel.js'
import { SocksTunnelManager } from './network/socks-tunnel.js'
import { ProcessManager } from './process/launcher.js'
import { OrphanReaper } from './process/orphan-reaper.js'
import { ShutdownController } from './process/shutdown.js'

/** Configuration options for `BrowserDeck` and `createBrowserDeck`. */
export interface BrowserDeckOptions {
  readonly logger?: Logger | undefined
  readonly argPolicy?: BrowserArgPolicy | undefined
  readonly lockDir?: string | undefined
  readonly monitors?: readonly MonitorConfig[] | undefined
  readonly exitIpOptions?: ExitIpResolverOptions | undefined
  readonly profileStore?: ProfileStore | undefined
  readonly processManager?: ProcessManager | undefined
  readonly orphanReaper?: OrphanReaper | undefined
}

/** Result returned by `BrowserDeck.launch`. */
export interface BrowserDeckLaunchResult<TBrowser = unknown, TPage = unknown> {
  readonly session: BrowserSession<TBrowser, TPage>
  readonly browser: TBrowser
  readonly page: TPage
  readonly debugPort: number
}

/** Read-only view exposing the deck's HTTP auth and SOCKS5 tunnel registries. */
export interface BrowserDeckTunnels {
  readonly http: HttpAuthTunnelRegistry
  readonly socks: SocksTunnelManager
}

/**
 * Top-level BrowserDeck SDK facade coordinating sessions, tunnels, process lifecycle,
 * window layout, profile storage, provider registry, and graceful global shutdown.
 * Stores all internal state strictly in ES `#private` fields.
 */
export class BrowserDeck {
  readonly #logger: Logger
  readonly #shutdown: ShutdownController
  readonly #httpTunnelRegistry: HttpAuthTunnelRegistry
  readonly #socksTunnelManager: SocksTunnelManager
  readonly #orphanReaper: OrphanReaper
  readonly #processManager: ProcessManager
  readonly #positionManager: PositionManager | undefined
  readonly #exitIpResolver: ExitIpResolver
  readonly #argPolicy: BrowserArgPolicy
  readonly #profileStore: ProfileStore
  readonly #registry: ProviderRegistry
  readonly #stopSemaphore: StopSemaphore
  readonly #lockDir: string | undefined
  readonly #sessions = new Map<string, BrowserSession>()
  readonly #launchingProfiles = new Set<string>()
  readonly #tunnelsView: BrowserDeckTunnels

  constructor(options?: BrowserDeckOptions) {
    this.#logger = options?.logger ?? NOOP_LOGGER
    this.#shutdown = new ShutdownController(this.#logger)
    this.#httpTunnelRegistry = new HttpAuthTunnelRegistry(this.#logger)
    this.#socksTunnelManager = new SocksTunnelManager(this.#logger)
    this.#orphanReaper = options?.orphanReaper ?? new OrphanReaper({ logger: this.#logger })
    this.#processManager =
      options?.processManager ??
      new ProcessManager({
        shutdown: this.#shutdown,
        orphanReaper: this.#orphanReaper,
        logger: this.#logger,
      })
    this.#positionManager =
      options?.monitors !== undefined
        ? new PositionManager({
            monitors: options.monitors,
            shutdown: this.#shutdown,
            logger: this.#logger,
          })
        : undefined
    this.#exitIpResolver = new ExitIpResolver({
      logger: this.#logger,
      ...options?.exitIpOptions,
    })
    this.#argPolicy = options?.argPolicy ?? new BrowserArgPolicy()
    this.#profileStore = options?.profileStore ?? new MemoryProfileStore()
    this.#registry = new ProviderRegistry()
    this.#stopSemaphore = new StopSemaphore(MAX_CONCURRENT_SHUTDOWNS)
    this.#lockDir = options?.lockDir
    this.#tunnelsView = Object.freeze({
      http: this.#httpTunnelRegistry,
      socks: this.#socksTunnelManager,
    })

    // Wire global resource teardown onto ShutdownController: stop sessions first, then subsystems.
    this.#shutdown.onShutdown(async () => {
      await this.stopAll()
    })
    this.#shutdown.onShutdown(async () => {
      await this.#httpTunnelRegistry.cleanupAll()
    })
    this.#shutdown.onShutdown(async () => {
      await this.#socksTunnelManager.cleanupAll()
    })
    this.#shutdown.onShutdown(async () => {
      await this.#processManager.terminateAll()
    })
    this.#shutdown.onShutdown(() => {
      this.#positionManager?.releaseAll()
    })
  }

  /** Shared shutdown coordinator for this deck instance. */
  get shutdown(): ShutdownController {
    return this.#shutdown
  }

  /** Shared process launcher/manager for this deck instance. */
  get processes(): ProcessManager {
    return this.#processManager
  }

  /** Optional multi-monitor window position manager when `monitors` was configured. */
  get positions(): PositionManager | undefined {
    return this.#positionManager
  }

  /** Local HTTP auth and SOCKS5 tunnel registries owned by this deck. */
  get tunnels(): BrowserDeckTunnels {
    return this.#tunnelsView
  }

  /** Shared SSRF-guarded exit IP and geo resolver. */
  get exitIp(): ExitIpResolver {
    return this.#exitIpResolver
  }

  /** Engine provider factory registry. */
  get registry(): ProviderRegistry {
    return this.#registry
  }

  /** Active profile persistence store. */
  get profileStore(): ProfileStore {
    return this.#profileStore
  }

  /** Registers a custom provider factory for `engine`. */
  registerProvider<TBrowser = unknown, TPage = unknown>(
    engine: BrowserEngineKind,
    factory: ProviderFactory<TBrowser, TPage>,
    options?: RegisterProviderOptions,
  ): void {
    this.#registry.register(engine, factory, options)
  }

  /**
   * Validates `config` at the boundary and constructs a managed session,
   * dispatching to a registered `ProviderFactory` for `launchOptions.engine` when present.
   */
  createSession<TBrowser = unknown, TPage = unknown>(
    config: BrowserSessionConfig<TBrowser, TPage>,
  ): BrowserSession<TBrowser, TPage> {
    validateSessionConfig(config)
    const effectiveConfig: BrowserSessionConfig<TBrowser, TPage> = {
      ...config,
      logger: config.logger ?? this.#logger,
    }
    const engine = config.launchOptions.engine ?? 'chromium'
    const registeredFactory = this.#registry.get<TBrowser, TPage>(engine)
    if (registeredFactory !== undefined) {
      return registeredFactory(effectiveConfig)
    }

    const profileId = config.launchOptions.profileId
    const created: StandardBrowserSession<TBrowser, TPage> = new StandardBrowserSession(
      effectiveConfig,
      {
        httpTunnelRegistry: this.#httpTunnelRegistry,
        socksTunnelManager: this.#socksTunnelManager,
        shutdown: this.#shutdown,
        positionManager: this.#positionManager,
        exitIpResolver: this.#exitIpResolver,
        argPolicy: this.#argPolicy,
        lockDir: this.#lockDir,
        stopSemaphore: this.#stopSemaphore,
        onStopped: (): void => {
          if (this.#sessions.get(profileId) === (created as unknown as BrowserSession)) {
            this.#sessions.delete(profileId)
          }
        },
      },
    )
    return created
  }

  /** Creates, starts, and tracks a browser session, rolling back partial state on failure. */
  async launch<TBrowser = unknown, TPage = unknown>(
    config: BrowserSessionConfig<TBrowser, TPage>,
  ): Promise<BrowserDeckLaunchResult<TBrowser, TPage>> {
    const session = this.createSession(config)
    const profileId = session.profileId
    const existing = this.#sessions.get(profileId)
    if (this.#launchingProfiles.has(profileId) || existing?.isRunning === true) {
      throw new BrowserDeckError(
        'INVALID_CONFIG',
        `Session already active for profile "${profileId}"`,
        { profileId, phase: 'launch' },
      )
    }

    const tracked = session as unknown as BrowserSession
    this.#launchingProfiles.add(profileId)
    this.#sessions.set(profileId, tracked)
    try {
      const started = await session.start()
      return {
        session,
        browser: started.browser,
        page: started.page,
        debugPort: started.debugPort,
      }
    } catch (error: unknown) {
      if (this.#sessions.get(profileId) === tracked) {
        this.#sessions.delete(profileId)
      }
      throw error
    } finally {
      this.#launchingProfiles.delete(profileId)
    }
  }

  /** Stops a tracked session by `profileId` idempotently. */
  async stop(profileId: string): Promise<void> {
    const session = this.#sessions.get(profileId)
    if (session === undefined) {
      return
    }
    this.#sessions.delete(profileId)
    await session.stop()
  }

  /** Stops all tracked sessions and tears down all active HTTP and SOCKS5 tunnels cleanly. */
  async stopAll(): Promise<void> {
    const active = Array.from(this.#sessions.values())
    this.#sessions.clear()
    await Promise.allSettled(active.map((session) => session.stop()))
    await Promise.allSettled([
      this.#httpTunnelRegistry.cleanupAll(),
      this.#socksTunnelManager.cleanupAll(),
    ])
  }

  /** Initiates global shutdown (aborting in-flight launches, stopping sessions, and tearing down resources). */
  async shutdownAll(): Promise<readonly Error[]> {
    return this.#shutdown.initiate()
  }
}

/** Factory creating a configured `BrowserDeck` facade instance. */
export function createBrowserDeck(options?: BrowserDeckOptions): BrowserDeck {
  return new BrowserDeck(options)
}
