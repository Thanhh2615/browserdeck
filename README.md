# browserdeck

Standalone TypeScript SDK for multi-profile Chromium orchestration, local HTTP/SOCKS5 proxy tunneling, origin-aware multi-monitor window layout, optional Playwright CDP automation, OS-consistent fingerprinting, SHA-512 binary/extension provisioning, and optional SQLite profile persistence.

## Highlights

- **Five isolated subpaths** with tree-shakeable dual ESM/CJS builds and Node-pure `.d.ts`/`.d.cts` declarations:
  - `browserdeck` - `BrowserDeck` facade (`createBrowserDeck`), `StandardBrowserSession`, `BrowserArgPolicy`, `validateLaunchArgs`, `MemoryProfileStore`, `JsonFileProfileStore`, `ProviderRegistry`, `HttpAuthTunnelRegistry`, `SocksTunnelManager`, `ExitIpResolver`, `ProcessManager`, `OrphanReaper`, `acquireProfileLock`, `ShutdownController`, `MultiMonitorCalculator`, `PositionPool`, and `PositionManager`.
  - `browserdeck/playwright` - Optional `PlaywrightCdpAdapter`, `createManagedPage`, `SmartActions`, `SmartLocator`, `ActionExecutionTracker`, `uploadFilesViaCdp`, and `CompatPageActions` (`playwright-core >= 1.50.0` is an optional peer dependency strictly isolated to this subpath).
  - `browserdeck/fingerprint` - OS-segregated desktop fingerprint catalog (`win`, `mac`, `linux`), deterministic `generateFingerprintProfile`, `ExtendedParamsStrategy`, and `RemoteSyncStrategy`.
  - `browserdeck/provision` - Fail-closed SHA-512 `BinaryProvisioner`, `ExtensionProvisioner`, and zip-slip-safe `extractArchiveSafely`.
  - `browserdeck/sqlite` - Parameterized WAL-mode `SqliteProfileStore` (`better-sqlite3 >= 11.0.0` is an optional peer dependency strictly isolated to this subpath).
- **Minimal runtime footprint** - Root `browserdeck` has a single runtime dependency (`socks`) and zero imports from `playwright-core` or `better-sqlite3`.
- **Private state encapsulation** - All stateful facades and services store internal state in ES `#private` slots (`JSON.stringify(createBrowserDeck()) === '{}'`, `Object.keys(createBrowserDeck()).length === 0`).
- **Security-first defaults** - Automatic proxy credential redaction (`redactProxyCredentials`), HTTPS-only default exit-IP endpoints with SSRF protection against RFC 1918/loopback/link-local/reserved IPs (both literal and DNS-resolved), `shell: false` process spawning, fail-closed SHA-512 + zip-slip archive verification, and zero dynamic string evaluation.
- **Strict TypeScript** - Verified under `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, and `skipLibCheck: false` in Node-only (`lib: ["ES2022"]`) consumers.

## Architecture at a Glance

```text
+-----------------------------------------------------------------------------+
|                         Caller / Host Application                           |
+--------------------------------------+--------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
|            browserdeck (Root Facade & Node-Pure Orchestration)              |
|  BrowserDeck (#private) -> StandardBrowserSession -> 10-Stage Launch Flow   |
|  - Process: ShutdownController, acquireProfileLock, OrphanReaper, Launcher  |
|  - Network: parseProxyString, HttpAuthTunnelRegistry, SocksTunnelManager,   |
|             ExitIpResolver (HTTPS-only, SSRF-guarded SWR cache)             |
|  - Layout:  MultiMonitorCalculator, PositionPool, PositionManager           |
|  - Core:    BrowserArgPolicy, validateLaunchArgs, ProviderRegistry,         |
|             MemoryProfileStore, JsonFileProfileStore                        |
+--------+---------------------+---------------------+--------------------+---+
         |                     |                     |                    |
   [Narrow Contracts: BrowserControlAdapter, LaunchStrategy, ProfileStore,
                      RemoteProfileSyncAdapter, Logger]
         |                     |                     |                    |
         v                     v                     v                    v
+----------------+   +--------------------+   +---------------+   +---------------+
| browserdeck/   |   | browserdeck/       |   | browserdeck/  |   | browserdeck/  |
| playwright     |   | fingerprint        |   | provision     |   | sqlite        |
| (optional peer:|   | (OS-clean catalog, |   | (SHA-512 +    |   | (optional peer|
| playwright-core|   | ExtendedParams &   |   | zip-slip safe |   | better-sqlite3|
| CDP + Smart)   |   | RemoteSync)        |   | binary & ext) |   | WAL store)    |
+----------------+   +--------------------+   +---------------+   +---------------+
```

## Installation

```bash
pnpm add browserdeck
# Or with npm:
npm install browserdeck
# Or install directly from GitHub:
pnpm add github:Thanhh2615/browserdeck
```

Install optional peer dependencies only for the subpaths you use:

```bash
# Required only for browserdeck/playwright:
pnpm add playwright-core

# Required only for browserdeck/sqlite:
pnpm add better-sqlite3
```

Requirements: Node.js `>= 20`.

## Quick Starts

### 1. Core Orchestration, Tunnels & Multi-Monitor Layout (`browserdeck`)

```ts
import {
  createBrowserDeck,
  parseProxyString,
  redactProxyCredentials,
  type BrowserControlAdapter,
} from 'browserdeck'

declare const adapter: BrowserControlAdapter

const deck = createBrowserDeck({
  monitors: [{ width: 1920, height: 1080, originX: 0, originY: 0, taskBarHeight: 40 }],
})

const parsed = parseProxyString('socks5h://alice:secret@203.0.113.10:1080')
const safeLog = redactProxyCredentials('socks5h://alice:secret@203.0.113.10:1080')

const { session, debugPort } = await deck.launch({
  launchOptions: {
    profileId: 'worker-01',
    engine: 'chromium',
    executablePath: '/usr/bin/chromium',
    userDataDir: '/tmp/browserdeck/worker-01',
    proxy: parsed,
    autoPosition: true,
  },
  adapter,
})

void safeLog
void debugPort
await session.stop()
await deck.shutdownAll()
```

### 2. Playwright CDP Adapter & Zero-Eval SmartActions (`browserdeck/playwright`)

```ts
import { createBrowserDeck } from 'browserdeck'
import { PlaywrightCdpAdapter, uploadFilesViaCdp } from 'browserdeck/playwright'

const deck = createBrowserDeck()
const adapter = new PlaywrightCdpAdapter({
  processManager: deck.processes,
})

const { page, session } = await deck.launch({
  launchOptions: {
    profileId: 'pw-01',
    executablePath: '/usr/bin/chromium',
    userDataDir: '/tmp/browserdeck/pw-01',
  },
  adapter,
})

await page.smartActions.goto('https://example.com')
await page.smartActions.locator('button[type="submit"]').click()
void uploadFilesViaCdp
await session.stop()
```

### 3. OS-Consistent Fingerprints & Strategies (`browserdeck/fingerprint`)

```ts
import {
  ExtendedParamsStrategy,
  RemoteSyncStrategy,
  generateFingerprintProfile,
} from 'browserdeck/fingerprint'
import type { RemoteProfileSyncAdapter } from 'browserdeck'

const fingerprint = generateFingerprintProfile({
  os: 'linux',
  seed: 'profile-01',
  timezone: 'UTC',
  locale: 'en-US',
})

const extendedStrategy = new ExtendedParamsStrategy({
  useLocalTunnel: true,
  fingerprint,
})

declare const remoteAdapter: RemoteProfileSyncAdapter
const remoteSyncStrategy = new RemoteSyncStrategy({
  remoteAdapter,
  useLocalTunnel: true,
})

void extendedStrategy
void remoteSyncStrategy
```

### 4. Fail-Closed SHA-512 Binary & Extension Provisioning (`browserdeck/provision`)

```ts
import { BinaryProvisioner, ExtensionProvisioner } from 'browserdeck/provision'

const binaries = new BinaryProvisioner({
  installRoot: '/tmp/browserdeck-binaries',
})

const binaryResult = await binaries.ensureInstalled({
  id: 'chromium-135',
  version: '135.0.0',
  url: 'https://downloads.example.com/chromium-135.zip',
  sha512: '<128-hex-sha512-digest>',
  entryCheckPath: 'chrome',
})

const extensions = new ExtensionProvisioner({
  installRoot: '/tmp/browserdeck-extensions',
})

void binaryResult
void extensions
```

### 5. Lightweight WAL SQLite Profile Store (`browserdeck/sqlite`)

```ts
import { createBrowserDeck } from 'browserdeck'
import { createSqliteProfileStore } from 'browserdeck/sqlite'

const profileStore = createSqliteProfileStore({
  filePath: '/tmp/browserdeck/profiles.sqlite',
  busyTimeoutMs: 5000,
})

await profileStore.initialize()

const deck = createBrowserDeck({ profileStore })
const now = new Date().toISOString()

await deck.profileStore.upsert({
  id: 'prof-01',
  engine: 'chromium',
  userDataDir: '/tmp/browserdeck/prof-01',
  createdAt: now,
  updatedAt: now,
})

const profiles = await deck.profileStore.list({ limit: 20, offset: 0 })
void profiles
await profileStore.close()
```

## Package Exports & Bundle Sizes

| Entrypoint | Format | Output | Declarations |
| --- | --- | --- | --- |
| `browserdeck` | ESM (`import`) | `dist/index.js` (`174.40 KB`) | `dist/index.d.ts` (`43.84 KB`) |
| `browserdeck` | CJS (`require`) | `dist/index.cjs` (`175.86 KB`) | `dist/index.d.cts` (`43.84 KB`) |
| `browserdeck/playwright` | ESM (`import`) | `dist/playwright/index.js` (`45.33 KB`) | `dist/playwright/index.d.ts` (`18.24 KB`) |
| `browserdeck/playwright` | CJS (`require`) | `dist/playwright/index.cjs` (`45.83 KB`) | `dist/playwright/index.d.cts` (`18.24 KB`) |
| `browserdeck/fingerprint` | ESM (`import`) | `dist/fingerprint/index.js` (`57.98 KB`) | `dist/fingerprint/index.d.ts` (`12.13 KB`) |
| `browserdeck/fingerprint` | CJS (`require`) | `dist/fingerprint/index.cjs` (`58.23 KB`) | `dist/fingerprint/index.d.cts` (`12.13 KB`) |
| `browserdeck/provision` | ESM (`import`) | `dist/provision/index.js` (`48.30 KB`) | `dist/provision/index.d.ts` (`4.97 KB`) |
| `browserdeck/provision` | CJS (`require`) | `dist/provision/index.cjs` (`48.72 KB`) | `dist/provision/index.d.cts` (`4.97 KB`) |
| `browserdeck/sqlite` | ESM (`import`) | `dist/sqlite/index.js` (`20.94 KB`) | `dist/sqlite/index.d.ts` (`2.85 KB`) |
| `browserdeck/sqlite` | CJS (`require`) | `dist/sqlite/index.cjs` (`21.25 KB`) | `dist/sqlite/index.d.cts` (`2.85 KB`) |

## Documentation

Browse the full documentation hub under [docs/README.md](./docs/README.md):

| Section | Guide | Covers |
| --- | --- | --- |
| **Tutorial** | [Getting Started](./docs/getting-started.md) | Install, configure `BrowserDeck`, launch profiles, wire optional subpaths, and test offline with fake adapters |
| **Guide** | [Proxies, Layout & Lifecycle](./docs/proxies-layout-and-lifecycle.md) | Proxy parsing/redaction, HTTP/SOCKS5 loopback tunnels, exit-IP SSRF guard, multi-monitor layout, locks, orphan reaping, arg policy, shutdown |
| **Guide** | [Playwright CDP Automation](./docs/playwright-automation.md) | `PlaywrightCdpAdapter`, `ManagedPage`, zero-eval `SmartActions`/`SmartLocator`, `ActionExecutionTracker`, CDP uploads, `CompatPageActions`, custom adapters |
| **Guide** | [Fingerprints, Provisioning & Storage](./docs/fingerprints-provision-and-storage.md) | OS-consistent fingerprints, `ExtendedParamsStrategy`, `RemoteSyncStrategy`, SHA-512 binary/extension provisioning, JSON & WAL SQLite stores |
| **Guide** | [Error Handling & Troubleshooting](./docs/error-handling.md) | Complete 28-code `BrowserDeckError` matrix, retry/recovery recipe, and common troubleshooting answers |
| **Explanation** | [Architecture](./docs/architecture.md) | Design rationale for the 5-subpath isolation boundary, 10-stage launch pipeline, and security invariants |
| **Reference** | [API Reference](./docs/api-reference.md) | Complete reference for all 5 subpaths, contracts, error codes, and lifecycle methods |

Project policies and history:

- [Changelog](./CHANGELOG.md)
- [Contributing Guide](./CONTRIBUTING.md)
- [Security Policy](./SECURITY.md)
- [License (AGPL-3.0-only)](./LICENSE)

## Development

```bash
pnpm run typecheck   # Strict tsc --noEmit on src/ and test/ (tsconfig.test.json)
pnpm run lint        # ESLint 10 (max-depth: 4, zero any, no-console, separate-type-imports)
pnpm run build       # Dual ESM/CJS bundles and .d.ts/.d.cts declarations across all 5 subpaths
pnpm test            # Offline Vitest unit, integration, and package-hygiene suite
```

## License

This project is licensed under [AGPL-3.0-only](./LICENSE).
