# Changelog

All notable changes to `browserdeck` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-16

### Added

- **Core Orchestration (`browserdeck`):**
  - `BrowserDeck` facade (`createBrowserDeck`) with ES `#private` encapsulation (`JSON.stringify(createBrowserDeck()) === '{}'`) and global teardown hooks wired to `ShutdownController`.
  - `StandardBrowserSession` implementing the 10-stage launch pipeline (`validate -> lock -> port -> layout -> proxy -> tunnel -> beforeMake -> buildArgs/policy -> launch/page -> post-hooks`), serialized `start()`/`stop()`, pre-strategy tunnel setup (`useLocalTunnel`), primary error preservation (`details.cleanupErrors`), and `MAX_CONCURRENT_SHUTDOWNS = 3` FIFO stop semaphore.
  - `BrowserArgPolicy` and `validateLaunchArgs` enforcing per-engine flag rules, quote/control-char sanitization, comma-merged feature/extension flags, last-wins deduplication, credential-free `--proxy-server`, single `--user-data-dir`, and valid `--remote-debugging-port` (`1..65535`).
  - `MemoryProfileStore`, atomic write-queued `JsonFileProfileStore`, and duplicate-protected `ProviderRegistry`.
  - `BrowserDeckError` (28 machine-readable codes, `RETRYABLE_ERROR_CODES`, credential-safe `getDetailedMessage()`, stack-preserving idempotent `BrowserDeckError.wrap()`).
  - `NOOP_LOGGER`, safe `emitProgress`, and multi-format `redactProxyCredentials` (URL, Chromium multi-scheme, colon, bare `user:pass@host:port`, and IPv6).
- **Network & Local Tunnels (`browserdeck`):**
  - Safe `parseProxyString`, `normalizeProxyConfig`, `toChromiumProxyScheme`, and `formatProxyHost` with zero plaintext credential leaks in thrown errors.
  - HTTPS-only, SSRF-hardened `ExitIpResolver` with bounded SWR cache (500 entries), in-flight deduplication, and `isPrivateOrReservedIp` guarding both literal and DNS-resolved addresses.
  - `HttpAuthTunnel` + `HttpAuthTunnelRegistry` (Basic `Proxy-Authorization` injection, upstream `407 -> 502` translation, `CONNECT` header/timeout caps, non-IP TLS SNI, and `cleanupGeneration` race guard).
  - `SocksTunnel` + refcounted `SocksTunnelManager` (remote DNS preservation, closed/open/half-open circuit breaker, `pendingByKey` dedupe, and `cleanupGeneration` shutdown safety).
- **Process Management & Multi-Monitor Layout (`browserdeck`):**
  - `ShutdownController` with `AbortSignal`, error-collecting hooks, and reversible `reset()`.
  - `acquireProfileLock` with SHA-256 normalized keys, atomic `'wx'` creation, 10s heartbeat, JSON schema + live-PID validation before stale lock reclaim, and owner-token verified release.
  - `OrphanReaper` with `DevToolsActivePort` graceful close fallback, executable allowlist, newest-seq cache, and `shell: false` OS queries.
  - `ProcessManager` / `ProcessLauncher` with `shell: false`, stderr DevTools scraping, dead-on-arrival guard, single transient CDP `1006` retry, and `getAvailableTcpPort`.
  - `MultiMonitorCalculator`, `PositionPool`, and `PositionManager` supporting positive/negative monitor origins, DPI scale factor, taskbar subtraction, enforced `minWidth`/`minHeight`, bounded multi-layer rollover, priority queueing, zero-orphan duplicate waiter coalescing, and defensive `WindowRect` clones.
- **Optional Subpaths:**
  - `browserdeck/playwright`: `PlaywrightCdpAdapter`, `createManagedPage`, `ActionExecutionTracker`, zero-eval `SmartActions`/`SmartLocator`, `uploadFilesViaCdp`, and `CompatPageActions`.
  - `browserdeck/fingerprint`: OS-segregated `FINGERPRINT_CATALOG`, deterministic `generateFingerprintProfile`, `ExtendedParamsStrategy`, and `RemoteSyncStrategy`.
  - `browserdeck/provision`: Fail-closed SHA-512 `BinaryProvisioner`, `ExtensionProvisioner`, and zip-slip-safe `extractArchiveSafely`.
  - `browserdeck/sqlite`: Parameterized WAL-mode `SqliteProfileStore` with `busy_timeout`, transactions, and bounded pagination.
- **Tooling, CI & Hygiene:**
  - Dual ESM/CJS `tsup` build across 5 isolated subpaths (20 artifacts, zero `.map` files).
  - Automated `test/core/package-hygiene.test.ts` invariants and GitHub Actions CI + tag-triggered release workflows.
