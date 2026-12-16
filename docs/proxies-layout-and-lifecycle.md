# Proxies, Window Layout, and Process Lifecycle

This guide covers configuring upstream proxies, local loopback tunnels, SSRF-hardened exit-IP verification, multi-monitor window layout, cross-process profile locking, orphan cleanup, argument policies, custom providers, and graceful shutdown in root `browserdeck`.

---

## 1. Proxy Parsing, Normalization, and Credential Redaction

`browserdeck` accepts either a structured `ProxyConfig` object or a raw proxy string on `launchOptions.proxy`. Supported protocols are `http`, `https`, `socks4`, `socks4a`, `socks5`, and `socks5h`.

### Supported Input Formats

```ts
import {
  normalizeProxyConfig,
  parseProxyString,
  redactProxyCredentials,
  toChromiumProxyScheme,
} from 'browserdeck'

// 1. Standard URL with credentials (RFC 5737 documentation IP)
const socks = parseProxyString('socks5h://alice:secret@203.0.113.10:1080')
// -> { protocol: 'socks5h', host: '203.0.113.10', port: 1080, username: 'alice', password: 'secret' }

// 2. Colon-delimited host:port:user:pass (defaults to http)
const httpColon = parseProxyString('203.0.113.10:8080:alice:secret')

// 3. Bare user:pass@host:port
const bare = parseProxyString('alice:secret@203.0.113.10:8080')

// 4. Structured ProxyConfig object
const normalized = normalizeProxyConfig({
  protocol: 'socks5',
  host: '203.0.113.10',
  port: 1080,
  username: 'alice',
  password: 'secret',
})

// Map proxy protocol to Chromium --proxy-server scheme
const scheme = toChromiumProxyScheme(normalized.protocol) // 'socks5'

// Always redact before emitting to host logs
const safeLine = redactProxyCredentials(
  'Connecting via socks5h://alice:secret@203.0.113.10:1080',
)
// -> 'Connecting via socks5h://***:***@203.0.113.10:1080'

void socks
void httpColon
void bare
void scheme
void safeLine
```

If parsing fails, `parseProxyString` and `normalizeProxyConfig` throw `BrowserDeckError('PROXY_INVALID', ...)` with embedded credentials redacted automatically.

---

## 2. Automatic Local Loopback Tunnels

Chromium does not accept plaintext credentials inside `--proxy-server=...` for SOCKS5 proxies and shows interactive auth prompts for HTTP proxies. `StandardBrowserSession` solves this automatically during Stage 6 of the launch pipeline:

- **Authenticated HTTP/HTTPS proxy:** Acquires a local loopback listener from `deck.tunnels.http` (`HttpAuthTunnelRegistry`), which injects `Basic Proxy-Authorization` headers, translates upstream HTTP `407` into `502`, caps `CONNECT` header size and handshake timeout, and sets TLS SNI only for non-IP hostnames.
- **SOCKS4/SOCKS4a/SOCKS5/SOCKS5h proxy (authenticated or unauthenticated):** Acquires a refcounted shared loopback SOCKS5 listener from `deck.tunnels.socks` (`SocksTunnelManager`) keyed by a canonical SHA-256 proxy digest. Multiple profiles sharing the same upstream SOCKS proxy reuse one physical loopback server with a closed/open/half-open circuit breaker.
- **Credential-free Chromium flag:** `BrowserArgPolicy` injects `--proxy-server=http://127.0.0.1:<port>` or `--proxy-server=socks5://127.0.0.1:<port>` so upstream passwords never appear in OS process arguments (`ps` / Task Manager).

### Controlling Tunnel Creation With `useLocalTunnel`

- By default (`strategy?.useLocalTunnel !== false`), local tunnels start in Stage 6 **before** `strategy.beforeMake(ctx)` and `strategy.buildArgs(ctx)`. Strategies can read both `ctx.upstreamProxy` (original credentials) and `ctx.effectiveProxy` (the local loopback endpoint).
- Set `useLocalTunnel: false` on a `LaunchStrategy` when your browser binary or extension handles proxy authentication natively and you want to skip spawning local loopback listeners.

### Inspecting Tunnel Health Directly

```ts
import { createBrowserDeck } from 'browserdeck'

const deck = createBrowserDeck()

const httpCount = deck.tunnels.http.getActiveCount()
const socksCount = deck.tunnels.socks.getActiveTunnelCount()
const health = deck.tunnels.socks.getHealth('worker-01')

if (health !== undefined) {
  // Inspect health.circuitState ('closed' | 'open' | 'half-open'), health.refCount, health.localPort
  void health.circuitState
}

void httpCount
void socksCount
```

---

## 3. Exit-IP Verification & GeoIP Lookup (`ExitIpResolver`)

`ExitIpResolver` resolves the public exit IP and GeoIP metadata (timezone, locale, country) using an HTTPS-only, SSRF-hardened SWR cache (`500` entries max, in-flight deduplication).

### Fail-Closed Proxy Verification Rule

When `proxy` is supplied to `resolveExitIp({ proxy })` or `launchOptions.verifyProxy: true` is enabled, `ExitIpResolver` **fails closed** with `BrowserDeckError('INVALID_CONFIG')` unless you inject a proxy-aware `fetcher`. This prevents accidentally probing an IP endpoint directly from the host machine and leaking the host's real IP.

```ts
import { createBrowserDeck, type ExitIpFetcher } from 'browserdeck'

const proxyAwareFetcher: ExitIpFetcher = async (url, options) => {
  // Route `url` through your HTTP/SOCKS agent using `options.proxy` and `options.signal`
  const response = await fetch(url, {
    redirect: 'error',
    signal: options.signal,
  })
  return {
    status: response.status,
    text: await response.text(),
  }
}

const deck = createBrowserDeck({
  exitIpOptions: {
    fetcher: proxyAwareFetcher,
    cacheTtlMs: 5 * 60_000,
    timeoutMs: 10_000,
  },
})

const ip = await deck.exitIp.resolveExitIp({ cacheKey: 'proxy-us-1' })
const geo = await deck.exitIp.lookupGeo(ip)
void geo.timezone
```

### SSRF Protection Guarantees

- Non-HTTPS endpoints are rejected unless `allowHttp: true` is explicitly configured.
- Redirects are disabled (`redirect: 'error'`).
- Both literal IP endpoints and DNS-resolved host addresses are checked against `isPrivateOrReservedIp(ip)` (blocking RFC 1918 private networks, loopback, link-local, CGNAT, multicast, and IPv4-mapped IPv6 addresses), throwing `BrowserDeckError('SSRF_BLOCKED')`.

---

## 4. Multi-Monitor Window Layout

Pass `monitors` to `createBrowserDeck` to tile multiple Chromium windows cleanly across one or more displays, including secondary monitors with negative `originX`/`originY` coordinates and HiDPI `scaleFactor`.

```ts
import { createBrowserDeck } from 'browserdeck'

const deck = createBrowserDeck({
  monitors: [
    {
      width: 1920,
      height: 1080,
      originX: 0,
      originY: 0,
      taskBarHeight: 40,
      scaleFactor: 1,
      columns: 3,
      rows: 2,
    },
    {
      width: 2560,
      height: 1440,
      originX: -2560,
      originY: 0,
      taskBarHeight: 48,
      scaleFactor: 1.25,
      columns: 4,
      rows: 2,
    },
  ],
})
```

### Automatic vs Explicit Positioning

- **Automatic slot lease:** Set `autoPosition: true` in `launchOptions` (optionally with numeric `positionPriority` where higher numbers win earlier when slots are saturated; negative values are also supported). The slot is acquired in Stage 4 and automatically released when `session.stop()` runs or if startup fails.
- **Explicit rectangle:** Provide `windowRect: { x: 100, y: 80, width: 1280, height: 800 }` to bypass `PositionManager` for a single session.
- **Standalone pool control:** Access `deck.positions` or construct `MultiMonitorCalculator` / `PositionPool` directly to inspect capacity (`getStats()`) or pass an `AbortSignal` and `timeoutMs` when waiting for a free slot:

```ts
import { MultiMonitorCalculator, PositionPool } from 'browserdeck'

const calculator = new MultiMonitorCalculator(
  [{ width: 1920, height: 1080, originX: 0, originY: 0, taskBarHeight: 40 }],
  { minWidth: 480, minHeight: 360 },
)

const rects = calculator.calculateAllPositions(6)
const pool = new PositionPool(rects, { defaultAcquireTimeoutMs: 15_000 })

const slot = await pool.acquire('worker-01', { priority: 10 })
// Later, release the slot so waiting workers can proceed
pool.release('worker-01')
pool.destroy()
void slot
```

---

## 5. Cross-Process Profile Locks & Orphan Reaping

### Exclusive Profile Locking (`acquireProfileLock`)

`StandardBrowserSession` automatically acquires a cross-process filesystem lock keyed by SHA-256 of the normalized `userDataDir` (case-insensitive and slash-normalized on Windows). You can also use `acquireProfileLock` directly around offline maintenance jobs such as profile backups or cache pruning:

```ts
import { acquireProfileLock } from 'browserdeck'

const lock = await acquireProfileLock('./profiles/worker-01', {
  lockDir: './data/locks',
  timeoutMs: 15_000,
  staleMs: 60_000,
})

try {
  // Exclusive access to ./profiles/worker-01
  void lock.lockPath
} finally {
  await lock.release()
}
```

Locks refresh a 10-second heartbeat while active, verify lock JSON schema and PID liveness (`process.kill(pid, 0)`) before reclaiming stale files, and validate the owner token before unlinking.

### Reaping Orphan Chromium Processes (`OrphanReaper`)

If a previous Node.js host process crashed without calling `deck.shutdownAll()`, use `OrphanReaper` before relaunching profiles:

```ts
import { OrphanReaper } from 'browserdeck'

const reaper = new OrphanReaper()

// 1. Attempt graceful DevToolsActivePort close first, then OS process kill (shell: false)
const result = await reaper.killOrphanByProfile('./profiles/worker-01', {
  gracefulTimeoutMs: 3_000,
})

// 2. Remove stale Chromium SingletonLock / SingletonSocket / SingletonCookie files
await reaper.cleanupStaleArtifacts('./profiles/worker-01')
void result.killedPids
```

---

## 6. Custom Launch Argument Policies & Engine Providers

### `BrowserArgPolicy` & `validateLaunchArgs`

Every launch passes through `BrowserArgPolicy` and `validateLaunchArgs` (Stage 9) to prevent duplicate `--user-data-dir`, invalid `--remote-debugging-port` values, control-character injection, and credentialed `--proxy-server` flags.

```ts
import { BrowserArgPolicy, createBrowserDeck, validateLaunchArgs } from 'browserdeck'

const argPolicy = new BrowserArgPolicy({
  chromium: {
    defaultArgs: ['--disable-background-networking', '--mute-audio'],
    blockedFlags: ['--no-sandbox'],
  },
})

const deck = createBrowserDeck({ argPolicy })

// Standalone validation check for custom launchers
const verified = validateLaunchArgs([
  '--user-data-dir=./profiles/worker-01',
  '--remote-debugging-port=9222',
])
void deck
void verified
```

### Registering Custom Engine Providers (`ProviderRegistry`)

By default, `deck.createSession()` and `deck.launch()` create a `StandardBrowserSession`. To customize session creation for a specific engine (`'chrome' | 'chromium' | 'edge' | 'brave' | 'opera' | 'custom'`), register a factory on `deck`:

```ts
import { createBrowserDeck, type BrowserSession } from 'browserdeck'

const deck = createBrowserDeck()

deck.registerProvider('custom', (config) => {
  // Return any object implementing BrowserSession<TBrowser, TPage>
  const session: BrowserSession = {
    profileId: config.launchOptions.profileId,
    isRunning: false,
    async start() {
      throw new Error('Wire your custom engine startup here')
    },
    async stop() {},
  }
  return session
})
```

---

## 7. Graceful Shutdown & Signal Wiring

`BrowserDeck` registers ordered teardown hooks on `deck.shutdown` (`ShutdownController`):

1. Stop all active sessions (`deck.stopAll()`, bounded by `MAX_CONCURRENT_SHUTDOWNS = 3`).
2. Close all HTTP auth tunnels (`deck.tunnels.http.cleanupAll()`).
3. Close all SOCKS5 tunnels (`deck.tunnels.socks.cleanupAll()`).
4. Terminate any tracked child processes (`deck.processes.terminateAll()`).
5. Destroy the window layout pool (`deck.positions?.destroy()`).

Wire Node.js OS signals once in your entrypoint:

```ts
import { createBrowserDeck } from 'browserdeck'

const deck = createBrowserDeck()

let shuttingDown = false
async function handleExit(signalName: string): Promise<void> {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  const errors = await deck.shutdownAll()
  if (errors.length > 0) {
    process.stderr.write(`Shutdown (${signalName}) reported ${errors.length} hook error(s)\n`)
  }
  process.exit(errors.length > 0 ? 1 : 0)
}

process.once('SIGINT', () => void handleExit('SIGINT'))
process.once('SIGTERM', () => void handleExit('SIGTERM'))
```

If you need to reuse a `ShutdownController` in tests after `initiate()`, call `controller.reset()`.

---

[Back to Docs Home](./README.md) | [Next: Playwright Automation](./playwright-automation.md)
