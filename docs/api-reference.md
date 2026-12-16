# API Reference

Complete public API reference for all five `browserdeck` entrypoints.

---

## 1. Root Entrypoint (`browserdeck`)

### Facade (`src/client.ts`)

- `createBrowserDeck(options?: BrowserDeckOptions): BrowserDeck`
- `class BrowserDeck`
  - **Getters:** `shutdown: ShutdownController`, `processes: ProcessManager`, `positions: PositionManager | undefined`, `tunnels: BrowserDeckTunnels` (`{ http, socks }`), `exitIp: ExitIpResolver`, `registry: ProviderRegistry`, `profileStore: ProfileStore`
  - **Methods:**
    - `registerProvider<TBrowser, TPage>(engine, factory, options?)`
    - `createSession<TBrowser, TPage>(config: BrowserSessionConfig<TBrowser, TPage>): BrowserSession<TBrowser, TPage>` (dispatches to a registered `ProviderFactory` for `launchOptions.engine` when present, otherwise constructs `StandardBrowserSession`)
    - `launch<TBrowser, TPage>(config: BrowserSessionConfig<TBrowser, TPage>): Promise<BrowserDeckLaunchResult<TBrowser, TPage>>`
    - `stop(profileId: string): Promise<void>`
    - `stopAll(): Promise<void>`
    - `shutdownAll(): Promise<readonly Error[]>`
- **Types:** `BrowserDeckOptions`, `BrowserDeckLaunchResult`, `BrowserDeckTunnels`

### Errors (`src/errors.ts`)

- `class BrowserDeckError extends Error`
  - `readonly code: BrowserDeckErrorCode`
  - `readonly profileId?: string`
  - `readonly phase?: string`
  - `readonly retryable: boolean` (defaults to `RETRYABLE_ERROR_CODES.has(code)`)
  - `readonly details?: Readonly<Record<string, unknown>>`
  - `getDetailedMessage(): string` (credential-redacted single-line diagnostic summary)
  - `static wrap(error: unknown, fallbackCode: BrowserDeckErrorCode, options?: BrowserDeckErrorOptions): BrowserDeckError` (idempotent when unchanged; preserves original `code` and `stack` when enriching)
- `isBrowserDeckError(error: unknown): error is BrowserDeckError`
- `RETRYABLE_ERROR_CODES: ReadonlySet<BrowserDeckErrorCode>`
  - `LOCK_TIMEOUT`, `PORT_ALLOCATION_FAILED`, `CDP_CONNECTION_FAILED`, `PAGE_ACQUISITION_FAILED`, `PROXY_UNREACHABLE`, `TUNNEL_FAILED`, `TUNNEL_CIRCUIT_OPEN`, `EXIT_IP_FAILED`, `LAYOUT_TIMEOUT`, `REMOTE_SYNC_FAILED`, `DOWNLOAD_FAILED`
- `BrowserDeckErrorCode` (28 codes): `INVALID_CONFIG`, `SHUTDOWN_IN_PROGRESS`, `LOCK_TIMEOUT`, `LOCK_ERROR`, `PROCESS_LAUNCH_FAILED`, `PROCESS_TERMINATION_FAILED`, `ORPHAN_CLEANUP_FAILED`, `PORT_ALLOCATION_FAILED`, `CDP_CONNECTION_FAILED`, `PAGE_ACQUISITION_FAILED`, `PAGE_CLOSED`, `PROXY_INVALID`, `PROXY_UNREACHABLE`, `TUNNEL_FAILED`, `TUNNEL_CIRCUIT_OPEN`, `SSRF_BLOCKED`, `EXIT_IP_FAILED`, `LAYOUT_UNAVAILABLE`, `LAYOUT_TIMEOUT`, `ARG_POLICY_VIOLATION`, `PROFILE_STORE_ERROR`, `REMOTE_SYNC_FAILED`, `FINGERPRINT_ERROR`, `DOWNLOAD_FAILED`, `INTEGRITY_CHECK_FAILED`, `ARCHIVE_SECURITY_ERROR`, `ACTION_FAILED`, `INTERNAL_ERROR`.

### Contracts & Logging (`src/contracts/`)

- `NOOP_LOGGER: Logger`
- `emitProgress(callback: ProgressCallback | undefined, event: ProgressEvent, logger?: Logger): void`
- `redactProxyCredentials(input: string): string`
- **Types:** `Logger`, `ProgressEvent`, `ProgressCallback`, `BrowserEngineKind`, `ProxyProtocol`, `ProxyConfig`, `ParsedProxy`, `WindowRect`, `MonitorConfig`, `ProfileRecord`, `BrowserLaunchConfig`, `LaunchOptions`, `BrowserSessionConfig`, `LaunchedBrowserHandle`, `BrowserControlAdapter`, `LaunchStrategyContext`, `LaunchStrategy`, `ProfileListOptions`, `ProfileStore`, `RemoteProfilePayload`, `RemoteProfileSyncAdapter`, `BrowserSession`.

### Core Engine (`src/core/`)

- **Argument Policy (`arg-policy.ts`):**
  - `class BrowserArgPolicy` (`constructor(rules?)`, `apply(context: ArgPolicyContext): readonly string[]`)
  - `validateLaunchArgs(args: readonly string[]): readonly string[]`
  - Types: `ArgPolicyRule`, `ArgPolicyContext`
- **Launch Pipeline (`launch-pipeline.ts`):**
  - `MAX_CONCURRENT_SHUTDOWNS = 3`
  - `class StopSemaphore` (`acquire(): Promise<() => void>`)
  - `validateSessionConfig(config)`
  - `class StandardBrowserSession<TBrowser, TPage>` (`profileId`, `isRunning`, `start()`, `stop()`)
  - Types: `StandardBrowserSessionDeps`, `BrowserSessionStartResult`
- **Profile Stores (`profile-store.ts`):**
  - `DEFAULT_PROFILE_LIST_LIMIT = 20`, `MAX_PROFILE_LIST_LIMIT = 50`
  - `class MemoryProfileStore implements ProfileStore`
  - `class JsonFileProfileStore implements ProfileStore` (`constructor(filePath: string)`)
- **Provider Registry (`registry.ts`):**
  - `class ProviderRegistry` (`register`, `get`, `has`, `unregister`, `listEngines`)
  - Types: `ProviderFactory`, `RegisterProviderOptions`

### Network & Tunnels (`src/network/`)

- **Proxy Parser (`proxy-parser.ts`):**
  - `parseProxyString(raw: string): ParsedProxy`
  - `normalizeProxyConfig(input: ProxyConfig | string): ParsedProxy`
  - `toChromiumProxyScheme(protocol: ProxyProtocol | string): string`
  - `formatProxyHost(host: string): string`
- **Exit IP & GeoIP (`exit-ip.ts`):**
  - `isPrivateOrReservedIp(ip: string): boolean`
  - `class ExitIpResolver` (`resolveExitIp(options?)`, `lookupGeo(ip, options?)`, `clearCache()`, `getCacheSize()`) - when `proxy` is passed (including via `LaunchOptions.verifyProxy: true` or `ExtendedParamsStrategy`), fails closed with `INVALID_CONFIG` unless a proxy-aware `fetcher` is configured so the host's direct IP is never leaked.
  - Types: `ExitIpResolverOptions`, `ExitIpGeoInfo`, `ExitIpFetcher`, `DnsLookupFn`
- **HTTP Auth Tunnel (`http-auth-tunnel.ts`):**
  - `class HttpAuthTunnel` (`localHost`, `localPort`, `isRunning`, `start()`, `stop()`)
  - `class HttpAuthTunnelRegistry` (`acquire(profileId, options)`, `release(profileId)`, `getActiveCount()`, `has(profileId)`, `cleanupAll()`)
  - Types: `HttpAuthTunnelOptions`, `HttpTunnelEndpoint`, `AcquiredHttpTunnel`
- **SOCKS5 Tunnel (`socks-tunnel.ts`):**
  - `class SocksTunnel` (`localHost`, `localPort`, `isRunning`, `start()`, `stop()`, `getHealth(refCount?)`)
  - `class SocksTunnelManager` (`startTunnel(profileId, config)`, `stopTunnel(profileId)`, `getHealth(profileId)`, `getActiveTunnelCount()`, `cleanupAll()`)
  - Types: `SocksTunnelOptions`, `SocksTunnelHealth`, `TunnelCircuitState`

### Process Lifecycle (`src/process/`)

- **Shutdown (`shutdown.ts`):** `class ShutdownController` (`isShuttingDown`, `signal`, `onShutdown(hook)`, `initiate()`, `reset(options?)`, `throwIfShuttingDown(context?)`), types `ShutdownHook`, `ShutdownResetOptions`.
- **Profile Lock (`profile-lock.ts`):** `acquireProfileLock(targetKey, options?)`, `normalizeLockTargetKey(target, platform?)`, `defaultIsProcessAlive(pid)`, types `ProfileLockOptions`, `ProfileLockHandle`.
- **Orphan Reaper (`orphan-reaper.ts`):** `DEFAULT_ALLOWED_EXECUTABLES`, `defaultQueryProcesses()`, `defaultKillProcess(pid, force?)`, `class OrphanReaper` (`killOrphanByProfile`, `cleanupStaleArtifacts`), types `ProcessEntry`, `ProcessQueryRunner`, `ProcessKiller`, `OrphanReaperOptions`, `KillOrphanOptions`, `KillOrphanResult`.
- **Process Manager (`launcher.ts`):** `getAvailableTcpPort(host?)`, `class ProcessManager` (alias `ProcessLauncher`: `launch`, `getProcess`, `listActiveIds`, `requestGracefulQuit`, `terminateById`, `terminateAll`), types `ManagedProcessInfo`, `ProcessLauncherOptions`.

### Multi-Monitor Layout (`src/layout/`)

- **Grid (`monitor-grid.ts`):** `class MultiMonitorCalculator` (`calculateAllPositions(limit)`, `getPositionsPerLayer()`, `getStats()`), types `MonitorGridOptions`, `MonitorGridStats`.
- **Pool & Manager (`position-pool.ts`):**
  - `class PositionPool` (`acquire(key, options?)`, `release(key)`, `releaseAll()`, `getStats()`, `destroy()`)
  - `class PositionManager` (`configure(config)`, `acquire(key, options?)`, `release(key)`, `releaseAll()`, `destroy()`, `getStats()`)
  - Types: `PositionAcquireOptions`, `PositionPoolOptions`, `PositionPoolStats`, `PositionManagerConfig`, `PositionManagerStats`.

---

## 2. Playwright Subpath (`browserdeck/playwright`)

Requires optional peer dependency `playwright-core >= 1.50.0`.

- `DEFAULT_PAGE_POLL_ATTEMPTS`, `DEFAULT_PAGE_POLL_INTERVAL_MS`
- `class PlaywrightCdpAdapter implements BrowserControlAdapter<Browser, ManagedPage>`
  - `name`, `launch(config)`, `acquirePage(browser, options?)`, `applyProxyAuth(page, credentials)`, `applyEmulation(page, options)`, `close(browser)`, `quit(browser, profileId)`
- `MAX_ACTION_HISTORY = 200`
- `createManagedPage(page: Page): ManagedPage` (cached per `Page` via `WeakMap`; exposes `smartActions`, `actionMonitor`, `compatActions`, `cdpUpload`, `dispose`)
- `class ActionExecutionTracker` (`static forPage(page)`, `track(name, fn, options?)`, `subscribe(listener)`, `getSnapshot()`, `getHistory()`, `clearHistory()`, `dispose()`)
- `class SmartActions` & `class SmartLocator` (native Playwright locators, typed `fnFilters` preserved across chains and evaluated against final resolved candidates - use native `filter({ has, hasText })` for ancestor filtering, zero dynamic string evaluation)
- `uploadFilesViaCdp(page, selector, files, options?)` (CDP `DOM.setFileInputFiles` supporting large files; automatically unwraps `ManagedPage` proxies)
- `class CompatPageActions` (concise compatibility wrapper backed directly by Playwright `Page.locator`/`goto`, `ActionExecutionTracker`, and `uploadFilesViaCdp`)
- **Types:** `PlaywrightCdpAdapterOptions`, `PlaywrightProcessManager`, `ConnectOverCdpFn`, `AcquirePageOptions`, `ProxyAuthCredentials`, `EmulationOverrideOptions`, `ManagedPage`, `ManagedPageExtensions`, `ActionRecord`, `ActionRecordListener`, `ActionSnapshot`, `ActionStatus`, `TrackActionOptions`, `SmartClickOptions`, `SmartFillOptions`, `SmartFilterFn`, `SmartGotoOptions`, `SmartLocatorFilterOptions`, `SmartTypeOptions`, `SmartUploadOptions`, `SmartWaitForOptions`, `CdpUploadOptions`, `UploadFilesViaCdpOptions`, `CompatClickOptions`, `CompatFillOptions`, `CompatNavigateOptions`, `CompatPressOptions`, `CompatTypeOptions`, `CompatUploadOptions`.

---

## 3. Fingerprint Subpath (`browserdeck/fingerprint`)

- `FINGERPRINT_CATALOG` - OS-segregated desktop hardware, WebGL, screen, and User-Agent catalogs (`win`, `mac`, `linux`).
- `generateFingerprintProfile(options?: GenerateFingerprintOptions): FingerprintProfile`
- `class ExtendedParamsStrategy implements LaunchStrategy`
  - Emits `--extended-parameters=<base64>` and persists non-secret config files atomically while honoring `useLocalTunnel`.
- `class RemoteSyncStrategy implements LaunchStrategy`
  - Synchronizes remote profiles via `RemoteProfileSyncAdapter` with in-flight dedupe, failure backoff, 404 recovery, and version direction handling.
- **Types:** `FingerprintOs`, `OsFingerprintCatalog`, `ScreenProfile`, `WebGlProfile`, `FingerprintProfile`, `GenerateFingerprintOptions`, `ExitIpResolverLike`, `ExtendedParamsStrategyOptions`, `RemoteSyncStrategyOptions`.

---

## 4. Provision Subpath (`browserdeck/provision`)

- `extractArchiveSafely(archivePath, targetDir, options?): Promise<ExtractArchiveResult>` (rejects path traversal, absolute/drive paths, NUL bytes, and symlink entries).
- `verifyFileSha512(filePath, expectedSha512): Promise<string>`
- `parseExpectedSha512Buffer(expectedSha512): Buffer`
- `class BinaryProvisioner` (`ensureInstalled(spec, options?)`)
- `class ExtensionProvisioner` (`ensureInstalled(spec, options?)`, `ensureAll(specs, options?)`)
- **Types:** `ExtractArchiveOptions`, `ExtractArchiveResult`, `ProvisionArtifactSpec`, `ProvisionerOptions`, `ProvisionResult`, `EnsureInstalledOptions`, `EnsureExtensionOptions`.

---

## 5. SQLite Subpath (`browserdeck/sqlite`)

Requires optional peer dependency `better-sqlite3 >= 11.0.0`.

- `DEFAULT_SQLITE_LIST_LIMIT = 20`, `MAX_SQLITE_LIST_LIMIT = 50`
- `createSqliteProfileStore(options: SqliteProfileStoreOptions): SqliteProfileStore`
- `class SqliteProfileStore implements ProfileStore`
  - `initialize()`, `get(profileId)`, `upsert(record)`, `list(options?)`, `delete(profileId)`, `getJournalMode()`, `close()`
- **Types:** `SqliteProfileStoreOptions`.
