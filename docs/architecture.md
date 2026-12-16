# Architecture

`browserdeck` is a clean-room Node.js TypeScript SDK built around narrow dependency-inverted contracts, five isolated entrypoints, private field encapsulation, and fail-closed security boundaries.

## 1. Five Isolated Subpaths

Each subpath compiles as an independent dual ESM/CJS bundle (`tsup`) with dedicated `.d.ts` and `.d.cts` declarations and zero source maps in `dist/`:

| Subpath | Responsibility | Runtime / Peer Dependencies |
| --- | --- | --- |
| `browserdeck` | Facade, contracts, errors, launch pipeline, arg policy, profile stores, proxy parser, exit-IP SWR cache, HTTP/SOCKS tunnels, process lifecycle, window layout | `socks` (sole runtime dependency); Node.js built-ins only |
| `browserdeck/playwright` | Playwright CDP adapter, `ManagedPage`, `ActionExecutionTracker`, zero-eval `SmartActions`, CDP file upload, compat actions | Optional peer: `playwright-core >= 1.50.0` |
| `browserdeck/fingerprint` | OS-segregated desktop GPU/screen/UA catalog, deterministic profile generator, `ExtendedParamsStrategy`, `RemoteSyncStrategy` | Node.js built-ins only |
| `browserdeck/provision` | Fail-closed SHA-512 `BinaryProvisioner`, `ExtensionProvisioner`, and zip-slip-safe `extractArchiveSafely` | Node.js built-ins only |
| `browserdeck/sqlite` | Parameterized WAL-mode `SqliteProfileStore` with `busy_timeout` and transactions | Optional peer: `better-sqlite3 >= 11.0.0` |

Consumers installing only `browserdeck` can import `browserdeck`, `browserdeck/fingerprint`, and `browserdeck/provision` under strict TypeScript (`lib: ["ES2022"]`, `skipLibCheck: false`) without installing `playwright-core` or `better-sqlite3`.

## 2. Narrow Contract Seams

Core orchestration in `src/core/launch-pipeline.ts` and `src/client.ts` depends strictly on interfaces in `src/contracts/`:

- `BrowserControlAdapter<TBrowser, TPage>` - Decouples browser launching, page acquisition, proxy auth, emulation, and shutdown from Playwright or custom CDP drivers.
- `LaunchStrategy` - Customizes pre-launch setup (`beforeMake`), Chromium argv generation (`buildArgs`), post-page hooks (`afterPageAcquisition`), and teardown (`beforeStop`, `afterStop`), with an explicit `useLocalTunnel` flag.
- `ProfileStore` - Unifies `MemoryProfileStore`, `JsonFileProfileStore`, and `SqliteProfileStore` behind one CRUD + bounded pagination (`1..50`) contract.
- `RemoteProfileSyncAdapter` - Allows `RemoteSyncStrategy` to synchronize versioned profiles with any external API without coupling the SDK to vendor HTTP clients.
- `Logger` & `ProgressCallback` - Injects structured host logging (`NOOP_LOGGER` default) and non-throwing lifecycle progress observation (`emitProgress`).

## 3. Ten-Stage Launch Pipeline & Audit Guarantees

`StandardBrowserSession.start()` executes stages in a fixed order:

```text
1. validateConfig + shutdown/abort check
2. acquireProfileLock (SHA-256 normalized key, atomic 'wx', 10s heartbeat)
3. allocatePort (explicit debugPort or ephemeral TCP probe)
4. acquire window position (PositionManager, when autoPosition && !windowRect)
5. normalizeProxyConfig + optional verifyProxy (ExitIpResolver)
6. setupLocalTunnel BEFORE strategy hooks (explicit strategy.useLocalTunnel)
7. strategy.beforeMake(ctx)  [sees both upstreamProxy and effectiveProxy]
8. strategy.buildArgs(ctx) + launchOptions.args
9. BrowserArgPolicy.apply(...) + validateLaunchArgs(...)
10. adapter.launch -> adapter.acquirePage -> proxyAuth/emulation -> afterPageAcquisition
```

Key operational invariants enforced across the pipeline:

- **Pre-strategy tunnel ordering:** Local HTTP-auth or SOCKS5 tunnels start in Stage 6 before `beforeMake` and `buildArgs`, so strategies such as `ExtendedParamsStrategy` receive the local loopback `effectiveProxy` (`127.0.0.1:<port>`) when `useLocalTunnel !== false` and skip creating unused tunnels when `useLocalTunnel === false`.
- **Primary error preservation:** If any stage throws `primaryError`, rollback releases browser, tunnels, window slot, and profile lock in reverse order. Rollback failures are redacted and attached to `details.cleanupErrors` without replacing `primaryError.code`, `primaryError.message`, or `primaryError.stack`.
- **Serialized lifecycle & bounded teardown:** Concurrent `start()` calls share one `#startPromise`; `stop()` awaits any in-flight start before tearing down; concurrent `stop()` calls share one `#stopPromise`; teardown acquires a slot from the shared `StopSemaphore` (`MAX_CONCURRENT_SHUTDOWNS = 3`) using direct FIFO slot handoff.
- **Reversible global shutdown:** `BrowserDeck` wires teardown hooks for `HttpAuthTunnelRegistry.cleanupAll()`, `SocksTunnelManager.cleanupAll()`, `ProcessManager.terminateAll()`, and `PositionManager.destroy()` directly onto `ShutdownController`.

## 4. Network, Process & Layout Reliability

- **Local tunnels:**
  - `HttpAuthTunnelRegistry` injects `Basic Proxy-Authorization`, translates upstream `407` into `502`, enforces `CONNECT` header size and timeout limits, sets TLS SNI only for non-IP hostnames, and guards in-flight acquisitions with a `cleanupGeneration` counter.
  - `SocksTunnelManager` shares physical loopback SOCKS5 listeners across profiles using a canonical SHA-256 proxy key, deduplicates parallel starts via `pendingByKey`, protects against upstream outages with a closed/open/half-open circuit breaker, and prevents post-cleanup re-insertion via `cleanupGeneration`.
- **Process locking & orphan reaping:**
  - `acquireProfileLock` normalizes Windows paths (case-insensitive, unified slashes), validates v1 lock JSON schema, checks PID liveness (`process.kill(pid, 0)`) before reclaiming stale locks, and verifies the owner token before unlinking.
  - `OrphanReaper` tries graceful `DevToolsActivePort` close first, falls back to allowlisted OS process scanning via `execFile(..., { shell: false })` with newest-seq cache coherence, and removes stale Chromium singleton lock artifacts.
- **Origin-aware multi-monitor layout:**
  - `MultiMonitorCalculator` honors positive and negative monitor `originX`/`originY`, scales logical dimensions via `scaleFactor`, subtracts `taskBarHeight`, enforces `minWidth`/`minHeight` by clamping grid dimensions, and wraps multi-layer offsets inside usable monitor bounds.
  - `PositionPool` defensively clones `WindowRect` values on construction and every return, orders waiters by numeric priority (including negative priorities) with FIFO tie-breaking, and coalesces duplicate `acquire(sameKey)` requests onto a shared entry with per-subscriber timers and `AbortSignal` cleanup so no promise is ever orphaned.

## 5. Encapsulation & Security Boundaries

- All stateful classes use ES `#private` fields so `JSON.stringify(instance) === '{}'` and `Object.keys(instance).length === 0`.
- `redactProxyCredentials` sanitizes proxy credentials across URLs, Chromium multi-scheme flags, colon strings, bare `user:pass@host:port`, and IPv6 addresses.
- `ExitIpResolver` blocks non-HTTPS schemes by default and enforces `isPrivateOrReservedIp` on both literal and DNS-resolved addresses.
- `browserdeck/provision` verifies SHA-512 digests and zip-slip / symlink safety before writing to the install target, preserving any existing healthy installation on failure.
- `browserdeck/playwright` eliminates dynamic string evaluation completely: `SmartLocator.evaluate` and `SmartActions` accept typed JavaScript functions and native Playwright locators only.
