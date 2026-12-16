import type { Logger } from './logger.js'
import type {
  BrowserLaunchConfig,
  LaunchOptions,
  ParsedProxy,
  ProfileRecord,
  ProxyConfig,
  WindowRect,
} from './types.js'

/** Handle returned when a `BrowserControlAdapter` launches or attaches to a browser. */
export interface LaunchedBrowserHandle<TBrowser = unknown> {
  readonly browser: TBrowser
  readonly wsEndpoint?: string | undefined
  readonly pid?: number | undefined
  readonly debugPort: number
}

/** Pluggable automation backend seam isolating drivers such as Playwright CDP. */
export interface BrowserControlAdapter<TBrowser = unknown, TPage = unknown> {
  readonly name: string
  launch(config: BrowserLaunchConfig): Promise<LaunchedBrowserHandle<TBrowser>>
  acquirePage(
    browser: TBrowser,
    options?: {
      readonly timeoutMs?: number | undefined
      readonly signal?: AbortSignal | undefined
    },
  ): Promise<TPage>
  applyProxyAuth?(
    page: TPage,
    credentials: { readonly username: string; readonly password: string },
  ): Promise<void>
  applyEmulation?(
    page: TPage,
    options: {
      readonly timezone?: string | undefined
      readonly locale?: string | undefined
    },
  ): Promise<void>
  close(browser: TBrowser): Promise<void>
  quit?(browser: TBrowser, profileId: string): Promise<void>
}

/** Context passed into `LaunchStrategy` hooks during session start and teardown. */
export interface LaunchStrategyContext {
  readonly launchOptions: LaunchOptions
  readonly debugPort: number
  readonly upstreamProxy?: ParsedProxy | undefined
  readonly effectiveProxy?: ParsedProxy | undefined
  readonly windowRect?: WindowRect | undefined
  readonly logger: Logger
  readonly signal?: AbortSignal | undefined
}

/** Pluggable strategy customizing Chromium launch flags and lifecycle hooks. */
export interface LaunchStrategy {
  readonly name: string
  readonly useLocalTunnel?: boolean | undefined
  beforeMake?(ctx: LaunchStrategyContext): Promise<void>
  buildArgs(ctx: LaunchStrategyContext): Promise<readonly string[]> | readonly string[]
  afterPageAcquisition?<TPage>(page: TPage, ctx: LaunchStrategyContext): Promise<void>
  beforeStop?(ctx: LaunchStrategyContext): Promise<void>
  afterStop?(ctx: LaunchStrategyContext): Promise<void>
}

/** Pagination bounds for `ProfileStore.list`. */
export interface ProfileListOptions {
  readonly limit?: number | undefined
  readonly offset?: number | undefined
}

/** Pluggable persistence seam for browser profile metadata. */
export interface ProfileStore {
  initialize?(): Promise<void>
  get(profileId: string): Promise<ProfileRecord | undefined>
  upsert(record: ProfileRecord): Promise<ProfileRecord>
  list(options?: ProfileListOptions): Promise<readonly ProfileRecord[]>
  delete(profileId: string): Promise<boolean>
  close?(): Promise<void>
}

/** Versioned remote profile payload exchanged via `RemoteProfileSyncAdapter`. */
export interface RemoteProfilePayload {
  readonly profileId: string
  readonly version: number
  readonly fingerprint?: Readonly<Record<string, unknown>> | undefined
  readonly proxy?: ProxyConfig | string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

/** Pluggable remote synchronization backend for profile configurations. */
export interface RemoteProfileSyncAdapter {
  fetchProfile(profileId: string, signal?: AbortSignal): Promise<RemoteProfilePayload | null>
  createProfile(
    payload: RemoteProfilePayload,
    signal?: AbortSignal,
  ): Promise<RemoteProfilePayload>
  updateProfile(
    payload: RemoteProfilePayload,
    signal?: AbortSignal,
  ): Promise<RemoteProfilePayload>
  deleteProfile?(profileId: string, signal?: AbortSignal): Promise<void>
}

/** Active lifecycle handle for a single managed browser profile session. */
export interface BrowserSession<TBrowser = unknown, TPage = unknown> {
  readonly profileId: string
  readonly isRunning: boolean
  start(): Promise<{
    readonly browser: TBrowser
    readonly page: TPage
    readonly debugPort: number
  }>
  stop(): Promise<void>
}
