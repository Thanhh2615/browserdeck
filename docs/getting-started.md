# Getting Started

This tutorial walks through installing `browserdeck`, launching your first managed browser session, routing authenticated proxies through local loopback tunnels, laying out multiple windows across monitors, and attaching optional subpaths.

## 1. Prerequisites & Installation

`browserdeck` requires Node.js `>= 20`.

```bash
pnpm add browserdeck
# Or install directly from source / GitHub:
pnpm add github:Thanhh2615/browserdeck
```

If you want built-in Playwright CDP control or SQLite profile storage, install the corresponding optional peer dependency:

```bash
pnpm add playwright-core
pnpm add better-sqlite3
```

## 2. Create a `BrowserDeck` Instance

Use `createBrowserDeck()` (or `new BrowserDeck(options)`) to coordinate shared locks, tunnels, process lifecycle, multi-monitor window positions, profile storage, and graceful global shutdown:

```ts
import { createBrowserDeck, JsonFileProfileStore } from 'browserdeck'

const profileStore = new JsonFileProfileStore('./data/profiles.json')
await profileStore.initialize()

const deck = createBrowserDeck({
  profileStore,
  lockDir: './data/locks',
  monitors: [
    { width: 1920, height: 1080, originX: 0, originY: 0, taskBarHeight: 40 },
    { width: 1920, height: 1080, originX: 1920, originY: 0, taskBarHeight: 40 },
  ],
})
```

All internal fields on `deck` are stored in ES `#private` slots (`JSON.stringify(deck) === '{}'`), so accidental serialization never exposes handles or configuration.

## 3. Launch a Session with `PlaywrightCdpAdapter`

`browserdeck/playwright` isolates `playwright-core` from the core package. Pass `deck.processes` to `PlaywrightCdpAdapter` so child process lifecycle, stderr DevTools scraping, dead-on-arrival guards, and graceful shutdown are managed end-to-end:

```ts
import { createBrowserDeck } from 'browserdeck'
import { PlaywrightCdpAdapter } from 'browserdeck/playwright'

const deck = createBrowserDeck({
  monitors: [{ width: 1920, height: 1080, taskBarHeight: 40 }],
})

const adapter = new PlaywrightCdpAdapter({
  processManager: deck.processes,
})

const { session, page, debugPort } = await deck.launch({
  launchOptions: {
    profileId: 'account-01',
    engine: 'chromium',
    executablePath: '/usr/bin/chromium',
    userDataDir: './profiles/account-01',
    proxy: 'socks5h://alice:secret@203.0.113.10:1080',
    autoPosition: true,
    timezone: 'America/New_York',
    locale: 'en-US',
  },
  adapter,
  onProgress(event) {
    // Observational progress events; thrown errors are swallowed safely.
    void event.stage
  },
})

await page.smartActions.goto('https://example.com')
await page.smartActions.locator('input[name="q"]').fill('browserdeck')
await page.smartActions.locator('button[type="submit"]').click()

void debugPort
await session.stop()
await deck.shutdownAll()
```

### What Happens Automatically Under the Hood

1. `StandardBrowserSession.start()` validates `launchOptions` upfront (`INVALID_CONFIG` before allocating resources).
2. Acquires an exclusive cross-process SHA-256 profile lock (`acquireProfileLock`).
3. Allocates an available ephemeral TCP debug port (`getAvailableTcpPort`).
4. Leases a non-overlapping `WindowRect` from `deck.positions` when `autoPosition: true`.
5. Parses and normalizes the proxy, starts a local loopback SOCKS5 or HTTP-auth tunnel BEFORE running strategy hooks, and injects a credential-free `--proxy-server=socks5://127.0.0.1:<port>` flag via `BrowserArgPolicy`.
6. Validates the final launch arguments (`validateLaunchArgs`) before spawning Chromium with `shell: false`.
7. Connects over CDP, wraps the acquired Playwright page with `createManagedPage`, and applies optional timezone/locale emulation.
8. On any failure, rolls back browser, tunnels, window slot, and profile lock while preserving the original `BrowserDeckError` code and stack (attaching any rollback errors to `details.cleanupErrors`).

## 4. Add OS-Consistent Fingerprints (`browserdeck/fingerprint`)

```ts
import { ExtendedParamsStrategy, generateFingerprintProfile } from 'browserdeck/fingerprint'

const fingerprint = generateFingerprintProfile({
  os: 'win',
  seed: 'account-01',
})

const strategy = new ExtendedParamsStrategy({
  useLocalTunnel: true,
  fingerprint,
})
void strategy
```

Pass `strategy` into `deck.launch({ launchOptions, adapter, strategy })`. Setting `useLocalTunnel: true` (the default) ensures `ExtendedParamsStrategy` receives the local tunnel endpoint rather than bypassing it; setting `useLocalTunnel: false` skips creating any local tunnel.

## 5. Provision Binaries & Extensions Safely (`browserdeck/provision`)

```ts
import { BinaryProvisioner, ExtensionProvisioner } from 'browserdeck/provision'

const binProvisioner = new BinaryProvisioner({ installRoot: './runtime/bins' })
const extProvisioner = new ExtensionProvisioner({ installRoot: './runtime/exts' })

const bin = await binProvisioner.ensureInstalled({
  id: 'chromium-135',
  version: '135.0.0',
  url: 'https://downloads.example.com/chromium-135.zip',
  sha512: '<128-hex-sha512-digest>',
  entryCheckPath: 'chrome',
})

const ext = await extProvisioner.ensureInstalled({
  id: 'helper-ext',
  version: '1.0.0',
  url: 'https://downloads.example.com/helper-ext.zip',
  sha512: '<128-hex-sha512-digest>',
})

void bin
void ext
```

Downloads are verified against the expected SHA-512 digest before extraction, extracted through a zip-slip-safe archive reader, and swapped atomically into place.

## 6. Switch to WAL SQLite Persistence (`browserdeck/sqlite`)

```ts
import { createBrowserDeck } from 'browserdeck'
import { createSqliteProfileStore } from 'browserdeck/sqlite'

const profileStore = createSqliteProfileStore({
  filePath: './data/profiles.sqlite',
})
await profileStore.initialize()

const deck = createBrowserDeck({ profileStore })
void deck
```

## 7. Offline Testing With a Fake `BrowserControlAdapter`

Because root `browserdeck` has zero runtime dependency on `playwright-core`, you can test your full launch, lock, layout, proxy-tunnel, and teardown pipeline offline without spawning a real Chromium binary:

```ts
import {
  createBrowserDeck,
  type BrowserControlAdapter,
  type BrowserLaunchConfig,
} from 'browserdeck'

const launchedArgs: string[][] = []

const fakeAdapter: BrowserControlAdapter<{ id: string }, { url: () => string }> = {
  name: 'fake-adapter',
  async launch(config: BrowserLaunchConfig) {
    launchedArgs.push([...config.args])
    return { browser: { id: config.profileId }, debugPort: config.debugPort }
  },
  async acquirePage() {
    return { url: () => 'about:blank' }
  },
  async close() {},
}

const deck = createBrowserDeck({
  monitors: [{ width: 1920, height: 1080, originX: 0, originY: 0, taskBarHeight: 40 }],
})

const { session, page } = await deck.launch({
  launchOptions: {
    profileId: 'test-01',
    executablePath: '/usr/bin/chromium',
    userDataDir: './tmp-profiles/test-01',
    autoPosition: true,
  },
  adapter: fakeAdapter,
})

void page.url()
void launchedArgs
await session.stop()
await deck.shutdownAll()
```

## 8. Graceful Global Teardown

Always shut down the deck on process exit so all active sessions, local tunnels, child processes, and layout pools release cleanly:

```ts
const shutdownErrors = await deck.shutdownAll()
if (shutdownErrors.length > 0) {
  // Inspect non-fatal teardown hook errors
}
```

Next steps:

- [Proxies, Window Layout, and Process Lifecycle](./proxies-layout-and-lifecycle.md)
- [Playwright CDP Automation & Custom Adapters](./playwright-automation.md)
- [Fingerprints, Provisioning, and Profile Storage](./fingerprints-provision-and-storage.md)
- [Error Handling & Troubleshooting](./error-handling.md)
- [Architecture](./architecture.md) and [API Reference](./api-reference.md)
