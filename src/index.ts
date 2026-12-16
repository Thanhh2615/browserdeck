export { BrowserDeck, createBrowserDeck } from './client.js'
export type {
  BrowserDeckLaunchResult,
  BrowserDeckOptions,
  BrowserDeckTunnels,
} from './client.js'

export { NOOP_LOGGER, emitProgress, redactProxyCredentials } from './contracts/index.js'
export type {
  BrowserControlAdapter,
  BrowserEngineKind,
  BrowserLaunchConfig,
  BrowserSession,
  BrowserSessionConfig,
  LaunchOptions,
  LaunchStrategy,
  LaunchStrategyContext,
  LaunchedBrowserHandle,
  Logger,
  MonitorConfig,
  ParsedProxy,
  ProfileListOptions,
  ProfileRecord,
  ProfileStore,
  ProgressCallback,
  ProgressEvent,
  ProxyConfig,
  ProxyProtocol,
  RemoteProfilePayload,
  RemoteProfileSyncAdapter,
  WindowRect,
} from './contracts/index.js'

export { BrowserArgPolicy, validateLaunchArgs } from './core/arg-policy.js'
export type { ArgPolicyContext, ArgPolicyRule } from './core/arg-policy.js'

export {
  MAX_CONCURRENT_SHUTDOWNS,
  StandardBrowserSession,
  StopSemaphore,
  validateSessionConfig,
} from './core/launch-pipeline.js'
export type {
  BrowserSessionStartResult,
  StandardBrowserSessionDeps,
} from './core/launch-pipeline.js'

export {
  DEFAULT_PROFILE_LIST_LIMIT,
  JsonFileProfileStore,
  MAX_PROFILE_LIST_LIMIT,
  MemoryProfileStore,
} from './core/profile-store.js'

export { ProviderRegistry } from './core/registry.js'
export type { ProviderFactory, RegisterProviderOptions } from './core/registry.js'

export { BrowserDeckError, RETRYABLE_ERROR_CODES, isBrowserDeckError } from './errors.js'
export type { BrowserDeckErrorCode, BrowserDeckErrorOptions } from './errors.js'

export { MultiMonitorCalculator } from './layout/monitor-grid.js'
export type { MonitorGridOptions, MonitorGridStats } from './layout/monitor-grid.js'

export { PositionManager, PositionPool } from './layout/position-pool.js'
export type {
  PositionAcquireOptions,
  PositionManagerConfig,
  PositionManagerStats,
  PositionPoolOptions,
  PositionPoolStats,
} from './layout/position-pool.js'

export { ExitIpResolver, isPrivateOrReservedIp } from './network/exit-ip.js'
export type {
  DnsLookupFn,
  ExitIpFetcher,
  ExitIpGeoInfo,
  ExitIpResolverOptions,
} from './network/exit-ip.js'

export { HttpAuthTunnel, HttpAuthTunnelRegistry } from './network/http-auth-tunnel.js'
export type {
  AcquiredHttpTunnel,
  HttpAuthTunnelOptions,
  HttpTunnelEndpoint,
} from './network/http-auth-tunnel.js'

export {
  formatProxyHost,
  normalizeProxyConfig,
  parseProxyString,
  toChromiumProxyScheme,
} from './network/proxy-parser.js'

export { SocksTunnel, SocksTunnelManager } from './network/socks-tunnel.js'
export type {
  SocksTunnelHealth,
  SocksTunnelOptions,
  TunnelCircuitState,
} from './network/socks-tunnel.js'

export { ProcessLauncher, ProcessManager, getAvailableTcpPort } from './process/launcher.js'
export type { ManagedProcessInfo, ProcessLauncherOptions } from './process/launcher.js'

export {
  DEFAULT_ALLOWED_EXECUTABLES,
  OrphanReaper,
  defaultKillProcess,
  defaultQueryProcesses,
} from './process/orphan-reaper.js'
export type {
  KillOrphanOptions,
  KillOrphanResult,
  OrphanReaperOptions,
  ProcessEntry,
  ProcessKiller,
  ProcessQueryRunner,
} from './process/orphan-reaper.js'

export {
  acquireProfileLock,
  defaultIsProcessAlive,
  normalizeLockTargetKey,
} from './process/profile-lock.js'
export type { ProfileLockHandle, ProfileLockOptions } from './process/profile-lock.js'

export { ShutdownController } from './process/shutdown.js'
export type { ShutdownHook, ShutdownResetOptions } from './process/shutdown.js'
