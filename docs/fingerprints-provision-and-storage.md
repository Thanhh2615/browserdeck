# Fingerprints, Provisioning, and Profile Storage

This guide explains how to generate OS-consistent desktop fingerprints (`browserdeck/fingerprint`), synchronize profiles with external APIs, provision Chromium binaries and extensions with fail-closed SHA-512 checks (`browserdeck/provision`), and persist profile metadata across `MemoryProfileStore`, `JsonFileProfileStore`, and `SqliteProfileStore` (`browserdeck/sqlite`).

---

## 1. OS-Consistent Fingerprints (`browserdeck/fingerprint`)

`browserdeck/fingerprint` requires zero optional peer dependencies. Its catalog (`FINGERPRINT_CATALOG`) segregates desktop hardware, WebGL vendor/renderer pairs, screen dimensions, platform strings, and User-Agent templates strictly by OS (`'win' | 'mac' | 'linux'`) so cross-OS mismatches (such as a Windows User-Agent paired with an Apple GPU) cannot be generated.

### Generating a Deterministic Profile

Pass a stable `seed` (such as your profile ID) to reproduce the exact same hardware profile across restarts:

```ts
import { FINGERPRINT_CATALOG, generateFingerprintProfile } from 'browserdeck/fingerprint'

const fingerprint = generateFingerprintProfile({
  os: 'win',
  seed: 'profile-001',
  timezone: 'America/New_York',
  locale: 'en-US',
})

// Inspect available presets per OS if needed
const macScreens = FINGERPRINT_CATALOG.mac.screens
void fingerprint.userAgent
void fingerprint.webgl.renderer
void macScreens.length
```

### Using `ExtendedParamsStrategy`

`ExtendedParamsStrategy` implements `LaunchStrategy`:

1. Validates OS/platform/WebGL consistency upfront (throws `BrowserDeckError('FINGERPRINT_ERROR')` on mismatches).
2. In `beforeMake(ctx)`, optionally queries `exitIpResolver` to derive timezone/locale from the proxy's exit IP, and atomically writes non-secret JSON configuration files (`profile-fingerprint.json`, `webgl.json`, `runtime-config.json`) under `<userDataDir>/<configDirName>` (default `fingerprint-config`). Upstream proxy passwords are never written to disk.
3. In `buildArgs(ctx)`, emits `--extended-parameters=<base64>` and honors `useLocalTunnel` (defaults to `true`, so Stage 6 starts local loopback tunnels before `beforeMake`).

```ts
import { createBrowserDeck } from 'browserdeck'
import { ExtendedParamsStrategy, generateFingerprintProfile } from 'browserdeck/fingerprint'
import { PlaywrightCdpAdapter } from 'browserdeck/playwright'

const deck = createBrowserDeck()
const adapter = new PlaywrightCdpAdapter({ processManager: deck.processes })

const strategy = new ExtendedParamsStrategy({
  useLocalTunnel: true,
  fingerprint: generateFingerprintProfile({
    os: 'linux',
    seed: 'worker-01',
    timezone: 'UTC',
    locale: 'en-US',
  }),
  configDirName: 'fingerprint-config',
})

const { session } = await deck.launch({
  launchOptions: {
    profileId: 'worker-01',
    executablePath: '/usr/bin/chromium',
    userDataDir: './profiles/worker-01',
    proxy: 'socks5h://alice:secret@203.0.113.10:1080',
  },
  adapter,
  strategy,
})

await session.stop()
await deck.shutdownAll()
```

---

## 2. Synchronizing Profiles With a Remote API (`RemoteSyncStrategy`)

`RemoteSyncStrategy` keeps local profile metadata and an external profile backend aligned without coupling `browserdeck` to any vendor HTTP SDK. Implement the 3-method `RemoteProfileSyncAdapter` seam (`fetchProfile`, `createProfile`, `updateProfile`):

```ts
import {
  createBrowserDeck,
  JsonFileProfileStore,
  type RemoteProfilePayload,
  type RemoteProfileSyncAdapter,
} from 'browserdeck'
import { RemoteSyncStrategy } from 'browserdeck/fingerprint'
import { PlaywrightCdpAdapter } from 'browserdeck/playwright'

const remoteAdapter: RemoteProfileSyncAdapter = {
  async fetchProfile(profileId, signal) {
    const res = await fetch(`https://api.example.com/profiles/${encodeURIComponent(profileId)}`, {
      signal,
    })
    if (res.status === 404) {
      return null
    }
    return (await res.json()) as RemoteProfilePayload
  },
  async createProfile(payload, signal) {
    const res = await fetch('https://api.example.com/profiles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
    return (await res.json()) as RemoteProfilePayload
  },
  async updateProfile(payload, signal) {
    const res = await fetch(
      `https://api.example.com/profiles/${encodeURIComponent(payload.profileId)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      },
    )
    return (await res.json()) as RemoteProfilePayload
  },
}

const profileStore = new JsonFileProfileStore('./data/profiles.json')
await profileStore.initialize()

const deck = createBrowserDeck({ profileStore })
const strategy = new RemoteSyncStrategy({
  remoteAdapter,
  profileStore,
  useLocalTunnel: true,
  failureBackoffMs: 30_000,
})

const adapter = new PlaywrightCdpAdapter({ processManager: deck.processes })
void strategy
void adapter
```

Operational protections built into `RemoteSyncStrategy`:

- **In-flight deduplication:** Concurrent launches for the same `profileId` coalesce onto a single remote fetch.
- **404 recovery:** Missing remote profiles (`null` or HTTP 404) automatically create a version-1 remote record.
- **Version reconciliation:** Remote versions newer than local update the local cache; newer `targetVersion` values push updates cleanly.
- **Failure backoff & secret stripping:** Repeated upstream failures enter bounded backoff (`failureBackoffMs`), and proxy credentials or secret-like keys are stripped before writing `remote-profile.json` or emitting logs.

---

## 3. Fail-Closed Binary & Extension Provisioning (`browserdeck/provision`)

`BinaryProvisioner` and `ExtensionProvisioner` download `.zip` archives over HTTPS, verify the exact 128-hex-character SHA-512 digest **before** extracting, unpack through `extractArchiveSafely` (blocking path traversal `..`, absolute/drive paths, NUL bytes, and symlinks), and swap the staged directory atomically so failed downloads never corrupt an existing healthy install.

### Provisioning Chromium and Extensions Together

```ts
import { join } from 'node:path'
import { createBrowserDeck } from 'browserdeck'
import { PlaywrightCdpAdapter } from 'browserdeck/playwright'
import { BinaryProvisioner, ExtensionProvisioner } from 'browserdeck/provision'

const binaries = new BinaryProvisioner({
  installRoot: './runtime/binaries',
  downloadTimeoutMs: 120_000,
  maxRetries: 2,
  onProgress(event) {
    void event.stage
    void event.progress
  },
})

const extensions = new ExtensionProvisioner({
  installRoot: './runtime/extensions',
})

const bin = await binaries.ensureInstalled({
  id: 'chromium-135',
  version: '135.0.0',
  url: 'https://downloads.example.com/chromium-135.zip',
  sha512: '<128-hex-sha512-digest>',
  entryCheckPath: 'chrome',
})

const installedExts = await extensions.ensureAll(
  [
    {
      id: 'helper-ext',
      version: '1.2.0',
      url: 'https://downloads.example.com/helper-ext-1.2.0.zip',
      sha512: '<128-hex-sha512-digest>',
    },
  ],
  { requireManifest: true },
)

const extDirs = installedExts.map((item) => item.targetDir).join(',')

const deck = createBrowserDeck()
const adapter = new PlaywrightCdpAdapter({ processManager: deck.processes })

const { session } = await deck.launch({
  launchOptions: {
    profileId: 'provisioned-01',
    executablePath: join(bin.targetDir, 'chrome'),
    userDataDir: './profiles/provisioned-01',
    args: [`--load-extension=${extDirs}`, `--disable-extensions-except=${extDirs}`],
  },
  adapter,
})

await session.stop()
await deck.shutdownAll()
```

### Standalone Archive Verification Helpers

You can also validate and extract local ZIP archives without HTTP downloads:

```ts
import { extractArchiveSafely, verifyFileSha512 } from 'browserdeck/provision'

const digest = await verifyFileSha512('./downloads/bundle.zip', '<128-hex-sha512-digest>')
const extracted = await extractArchiveSafely('./downloads/bundle.zip', './runtime/unpacked')
void digest
void extracted.extractedFiles
```

---

## 4. Choosing and Using a `ProfileStore`

All three built-in stores implement the exact same `ProfileStore` contract (`initialize?`, `get`, `upsert`, `list`, `delete`, `close?`) with bounded pagination (`DEFAULT = 20`, `MAX = 50`, sorted deterministically by `updatedAt DESC, id ASC`):

| Store | Subpath | Persistence | Best For |
| --- | --- | --- | --- |
| `MemoryProfileStore` | `browserdeck` | In-memory only | Unit tests, ephemeral workers, default zero-setup mode |
| `JsonFileProfileStore` | `browserdeck` | Atomic JSON file + serialized write queue | Small/medium deployments without native SQLite addons |
| `SqliteProfileStore` | `browserdeck/sqlite` | Parameterized WAL-mode SQLite (`better-sqlite3 >= 11.0.0`) | High-concurrency multi-profile persistence and fast indexed pagination |

### Using `SqliteProfileStore` (`browserdeck/sqlite`)

```ts
import { createBrowserDeck } from 'browserdeck'
import { createSqliteProfileStore } from 'browserdeck/sqlite'

const profileStore = createSqliteProfileStore({
  filePath: './data/profiles.sqlite',
  busyTimeoutMs: 5_000,
})

await profileStore.initialize()
// WAL mode is enabled automatically for on-disk files
const mode = profileStore.getJournalMode() // 'wal'

const deck = createBrowserDeck({ profileStore })
const now = new Date().toISOString()

await deck.profileStore.upsert({
  id: 'account-01',
  engine: 'chromium',
  userDataDir: './profiles/account-01',
  name: 'US Worker 01',
  version: 1,
  proxy: { protocol: 'socks5h', host: '203.0.113.10', port: 1080 },
  metadata: { region: 'us-east' },
  createdAt: now,
  updatedAt: now,
})

const page1 = await deck.profileStore.list({ limit: 20, offset: 0 })
const found = await deck.profileStore.get('account-01')
const removed = await deck.profileStore.delete('account-01')

void mode
void page1
void found
void removed

await profileStore.close()
```

For read-only analytics workers inspecting the same SQLite database without write locks, pass `readonly: true` to `createSqliteProfileStore`.

---

[Prev: Playwright Automation](./playwright-automation.md) | [Next: Error Handling & Troubleshooting](./error-handling.md)
