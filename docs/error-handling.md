# Error Handling & Troubleshooting

Every failure across `browserdeck` and its four optional subpaths is normalized into `BrowserDeckError`, carrying a machine-readable `code`, optional `profileId` and `phase`, a `retryable` flag, credential-redacted messages, and cross-subpath `instanceof` identity across both ESM and CJS builds.

---

## 1. `BrowserDeckError` Anatomy

```ts
class BrowserDeckError extends Error {
  readonly code: BrowserDeckErrorCode
  readonly profileId?: string
  readonly phase?: string
  readonly retryable: boolean
  readonly details?: Readonly<Record<string, unknown>>
  getDetailedMessage(): string
  static wrap(
    error: unknown,
    fallbackCode: BrowserDeckErrorCode,
    options?: BrowserDeckErrorOptions,
  ): BrowserDeckError
}
```

Key guarantees:

- **Cross-subpath identity:** `error instanceof BrowserDeckError` and `isBrowserDeckError(error)` return `true` even when an error is thrown inside `browserdeck/playwright`, `browserdeck/fingerprint`, `browserdeck/provision`, or `browserdeck/sqlite` and caught using `BrowserDeckError` imported from root `browserdeck`.
- **Credential redaction:** `error.message` and `error.getDetailedMessage()` pass through `redactProxyCredentials` so proxy usernames and passwords never leak into logs.
- **Primary error preservation during rollback:** When `StandardBrowserSession.start()` fails midway, it rolls back browser, tunnels, window slot, and profile lock in reverse order. Any secondary rollback failure is attached under `error.details?.cleanupErrors` while preserving the original `code`, `message`, and `stack`.

---

## 2. Complete 28-Code Error Matrix

### Configuration, Lifecycle & Policy

| Code | Retryable Default | Typical Cause | Recommended Action |
| --- | --- | --- | --- |
| `INVALID_CONFIG` | `false` | Empty `profileId`/`executablePath`/`userDataDir`, `verifyProxy: true` without proxy-aware `fetcher`, string expression passed to `SmartLocator.evaluate` | Fix caller configuration before retrying |
| `SHUTDOWN_IN_PROGRESS` | `false` | `launch()`, `acquire()`, or provisioning invoked after `deck.shutdown.initiate()` | Stop scheduling work and exit cleanly |
| `ARG_POLICY_VIOLATION` | `false` | Blocked flag, duplicate `--user-data-dir`, invalid `--remote-debugging-port`, control characters, or credentialed `--proxy-server` | Fix custom `launchOptions.args` or `BrowserArgPolicy` rules |
| `INTERNAL_ERROR` | `false` | Unexpected invariant failure | Log `error.getDetailedMessage()` and `error.stack` |

### Locking, Process, CDP & Pages

| Code | Retryable Default | Typical Cause | Recommended Action |
| --- | --- | --- | --- |
| `LOCK_TIMEOUT` | `true` | Another worker holds the active profile lock beyond `timeoutMs` | Back off or route to a different profile |
| `LOCK_ERROR` | `false` | Filesystem permission error or invalid lock directory | Check `lockDir` permissions and disk space |
| `PORT_ALLOCATION_FAILED` | `true` | Requested `debugPort` already bound or ephemeral port probe failed | Omit explicit `debugPort` or retry |
| `PROCESS_LAUNCH_FAILED` | `false` | Missing binary, `EACCES`, or Chromium exited immediately on startup | Verify `executablePath`, flags, and OS permissions |
| `PROCESS_TERMINATION_FAILED` | `false` | OS failed to kill tracked browser PID | Inspect OS permissions or run `OrphanReaper` |
| `ORPHAN_CLEANUP_FAILED` | `false` | Failed to query or reap orphaned Chromium processes | Verify process query permissions and clean stale lock files |
| `CDP_CONNECTION_FAILED` | `true` | DevTools WebSocket unreachable or closed (`1006`) after launch | Retry launch; inspect Chromium stderr logs |
| `PAGE_ACQUISITION_FAILED` | `true` | No open page appeared within `pagePollAttempts * pagePollIntervalMs` | Increase `pagePollAttempts` or retry |
| `PAGE_CLOSED` | `false` | Playwright page closed while an action was running | Stop page automation and restart the session if needed |
| `ACTION_FAILED` | `false` | Locator/action/upload failure inside `browserdeck/playwright` | Check selector, timeout, or file path |

### Network, Proxies, Tunnels & Exit IP

| Code | Retryable Default | Typical Cause | Recommended Action |
| --- | --- | --- | --- |
| `PROXY_INVALID` | `false` | Malformed proxy URL, invalid port, or unsupported protocol | Fix proxy input before calling `launch()` |
| `PROXY_UNREACHABLE` | `true` | Upstream proxy refused TCP connection or timed out | Rotate proxy or retry with backoff |
| `TUNNEL_FAILED` | `true` | Local HTTP auth or SOCKS5 loopback tunnel failed to bind or connect | Retry launch; check upstream proxy credentials |
| `TUNNEL_CIRCUIT_OPEN` | `true` | Shared SOCKS5 tunnel tripped its circuit breaker after consecutive upstream failures | Wait for half-open cooldown or switch upstream proxy |
| `SSRF_BLOCKED` | `false` | Exit-IP or GeoIP endpoint targeted non-HTTPS (without `allowHttp`) or a private/loopback/reserved IP | Use an HTTPS public endpoint |
| `EXIT_IP_FAILED` | `true` | Exit-IP or GeoIP provider returned HTTP error or malformed payload | Retry or configure fallback `endpoints` |

### Layout, Storage, Fingerprints & Provisioning

| Code | Retryable Default | Typical Cause | Recommended Action |
| --- | --- | --- | --- |
| `LAYOUT_UNAVAILABLE` | `false` | `autoPosition: true` used without `monitors` configured on `BrowserDeck` | Pass `monitors` to `createBrowserDeck` or pass explicit `windowRect` |
| `LAYOUT_TIMEOUT` | `true` | All monitor slots remained leased until `acquire` timeout expired | Increase grid capacity, reduce concurrency, or retry |
| `PROFILE_STORE_ERROR` | `false` | Invalid record, corrupt JSON/SQLite column, closed store, or write into `readonly: true` SQLite store | Validate record fields, initialize store before use, check file permissions |
| `REMOTE_SYNC_FAILED` | `true` | Remote profile API failed, timed out, or is currently inside failure backoff window | Check remote API health and retry after backoff |
| `FINGERPRINT_ERROR` | `false` | Cross-OS fingerprint mismatch (e.g., Windows `os` with macOS platform/WebGL) | Generate fingerprints via `generateFingerprintProfile({ os })` |
| `DOWNLOAD_FAILED` | `true` | HTTP failure, timeout, or cancellation while downloading a binary/extension archive | Retry download (respect `retryable === false` on explicit abort) |
| `INTEGRITY_CHECK_FAILED` | `false` | Downloaded archive SHA-512 digest did not match `spec.sha512` (or invalid 128-hex digest) | Verify expected SHA-512 hash and artifact URL; never skip verification |
| `ARCHIVE_SECURITY_ERROR` | `false` | ZIP archive contained `..` traversal, absolute/drive path, NUL byte, or symlink entry | Reject archive and inspect upstream build pipeline |

---

## 3. Production Recovery Pattern

Branch on `isBrowserDeckError(error)` and `error.code` so transient infrastructure issues back off while configuration or integrity defects fail immediately:

```ts
import {
  BrowserDeckError,
  isBrowserDeckError,
  type BrowserDeck,
  type BrowserSessionConfig,
} from 'browserdeck'

export async function launchWithRetry<TBrowser, TPage>(
  deck: BrowserDeck,
  config: BrowserSessionConfig<TBrowser, TPage>,
  maxAttempts = 3,
) {
  let attempt = 0
  while (true) {
    attempt += 1
    try {
      return await deck.launch(config)
    } catch (error: unknown) {
      if (!isBrowserDeckError(error)) {
        throw error
      }

      if (error.code === 'SHUTDOWN_IN_PROGRESS' || !error.retryable || attempt >= maxAttempts) {
        throw BrowserDeckError.wrap(error, 'PROCESS_LAUNCH_FAILED', {
          profileId: config.launchOptions.profileId,
          phase: 'launch-retry',
        })
      }

      // Exponential backoff for retryable codes (LOCK_TIMEOUT, TUNNEL_CIRCUIT_OPEN, CDP_CONNECTION_FAILED, etc.)
      const delayMs = 500 * 2 ** (attempt - 1)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}
```

---

## 4. Troubleshooting Checklist

### `INVALID_CONFIG` when `verifyProxy: true` is set
`ExitIpResolver` blocks direct host-network calls whenever a `proxy` is attached so it never leaks your machine's real IP. Pass a proxy-aware `exitIpOptions.fetcher` to `createBrowserDeck`, or set `verifyProxy: false` if proxy connectivity is checked upstream.

### `LAYOUT_UNAVAILABLE` when `autoPosition: true` is set
`BrowserDeck` creates `deck.positions` only when `monitors` is provided in `createBrowserDeck({ monitors: [...] })`. Either supply at least one `MonitorConfig` or pass an explicit `windowRect` on `launchOptions`.

### `LOCK_TIMEOUT` after a hard process crash
A crashed worker may leave behind a lock file if the OS immediately reused its PID or before `staleMs` elapses. Run `OrphanReaper.killOrphanByProfile(userDataDir)` and `cleanupStaleArtifacts(userDataDir)` during startup recovery, and ensure `SIGINT`/`SIGTERM` call `deck.shutdownAll()`.

### `ARG_POLICY_VIOLATION` on `--proxy-server`
`BrowserArgPolicy` rejects raw `--proxy-server=http://user:pass@host:port` flags containing credentials. Pass credentials through `launchOptions.proxy` so `browserdeck` can route them safely via a credential-free local loopback tunnel.

### `PROFILE_STORE_ERROR` on `SqliteProfileStore`
Call `await profileStore.initialize()` before calling `get()`, `upsert()`, `list()`, or `delete()`, and ensure `readonly: true` is not set when performing writes.

### Strict TypeScript (`exactOptionalPropertyTypes: true`)
When forwarding optional environment variables or config fields, omit `undefined` keys or check `!== undefined` cleanly (for example, `...(proxy !== undefined ? { proxy } : {})`) to stay compatible with strict consumer builds.

---

[Prev: Fingerprints, Provisioning & Storage](./fingerprints-provision-and-storage.md) | [Next: API Reference](./api-reference.md)
