# Playwright CDP Automation & Custom Adapters

This guide explains how to use `browserdeck/playwright` for CDP-attached Chromium automation, zero-eval `SmartActions` and `SmartLocator`, per-page `ActionExecutionTracker` monitoring, large-file CDP uploads, `CompatPageActions`, and how to implement a custom `BrowserControlAdapter`.

> Note: Install `playwright-core >= 1.50.0` in your project before importing `browserdeck/playwright`. Core `browserdeck`, `browserdeck/fingerprint`, and `browserdeck/provision` never import `playwright-core`.

---

## 1. Wiring `PlaywrightCdpAdapter` With `BrowserDeck`

`PlaywrightCdpAdapter` delegates process launching and termination to `deck.processes` (`PlaywrightProcessManager`), scrapes the DevTools WebSocket endpoint from Chromium stderr, connects via `chromium.connectOverCDP`, polls for the initial open page, and wraps it with `createManagedPage(page)`.

```ts
import { createBrowserDeck } from 'browserdeck'
import { PlaywrightCdpAdapter } from 'browserdeck/playwright'

const deck = createBrowserDeck({
  monitors: [{ width: 1920, height: 1080, originX: 0, originY: 0, taskBarHeight: 40 }],
})

const adapter = new PlaywrightCdpAdapter({
  processManager: deck.processes,
  pagePollAttempts: 15,
  pagePollIntervalMs: 300,
})

const { session, page, browser, debugPort } = await deck.launch({
  launchOptions: {
    profileId: 'pw-worker-01',
    engine: 'chromium',
    executablePath: '/usr/bin/chromium',
    userDataDir: './profiles/pw-worker-01',
    autoPosition: true,
    timezone: 'America/New_York',
    locale: 'en-US',
  },
  adapter,
})

await page.smartActions.goto('https://example.com', { waitUntil: 'domcontentloaded' })
void browser
void debugPort

await session.stop()
await deck.shutdownAll()
```

### Emulation & Proxy Auth Behavior

- When `launchOptions.timezone` or `launchOptions.locale` is provided, `StandardBrowserSession` invokes `adapter.applyEmulation(page, { timezone, locale })`, which applies CDP `Emulation.setTimezoneOverride` and `Emulation.setLocaleOverride` on a page-scoped `CDPSession` (automatically detached when the page closes).
- When `useLocalTunnel: false` is combined with an authenticated HTTP proxy, `StandardBrowserSession` calls `adapter.applyProxyAuth(page, { username, password })` to answer CDP `Fetch.authRequired` challenges without leaking credentials to command-line flags.

---

## 2. `ManagedPage` Extensions

Every page returned by `PlaywrightCdpAdapter.acquirePage()` (or wrapped manually with `createManagedPage(rawPage)`) is a cached `Proxy` over Playwright's `Page` that preserves all native Playwright methods (`page.url()`, `page.goto()`, `page.locator()`, `page.screenshot()`, etc.) while adding five helpers:

| Property | Type | Purpose |
| --- | --- | --- |
| `page.smartActions` | `SmartActions` | Zero-eval locator builder, navigation, scrolling, and upload wrapper |
| `page.actionMonitor` | `ActionExecutionTracker` | Live active-action state, bounded history (`MAX_ACTION_HISTORY = 200`), and event subscription |
| `page.compatActions` | `CompatPageActions` | Concise selector-based actions (`navigate`, `click`, `fill`, `type`, `press`, `uploadFiles`) |
| `page.cdpUpload` | `(selector, files, options?) => Promise<void>` | Shorthand bound to `uploadFilesViaCdp(page, ...)` |
| `page.dispose()` | `() => void` | Detaches tracker listeners and releases per-page extension state |

`createManagedPage` caches proxies in a `WeakMap<Page, ManagedPage>`, so calling `createManagedPage(page)` multiple times returns the same wrapper and shares the same `ActionExecutionTracker`.

---

## 3. Zero-Eval `SmartActions` & `SmartLocator`

`SmartActions` and `SmartLocator` build strictly on native Playwright locators and typed JavaScript functions. Passing string code expressions to `.evaluate(...)` is rejected upfront with `BrowserDeckError('INVALID_CONFIG')`.

### Locator Chaining, Typed Filters, and Actions

```ts
import type { ManagedPage } from 'browserdeck/playwright'

async function submitSearchForm(page: ManagedPage): Promise<void> {
  await page.smartActions.goto('https://example.com/search', {
    waitUntil: 'domcontentloaded',
    timeout: 20_000,
  })

  // Chain semantic locators with native Playwright filters
  const searchBox = page.smartActions.getByPlaceholder('Search docs')
  await searchBox.waitFor({ state: 'visible', timeout: 10_000 })
  await searchBox.fill('browserdeck')

  // Combine native filter({ hasText }) with an optional typed JS predicate
  const submitButton = page.smartActions
    .locator('form button')
    .filter({
      hasText: /submit|search/i,
      fn: (node) => {
        const el = node as { disabled?: boolean }
        return el.disabled !== true
      },
    })
    .first()

  await submitButton.click({ timeout: 5_000 })

  // Typed in-page evaluation (functions only, never string expressions)
  const headingText = await page.smartActions
    .locator('main h1')
    .first()
    .evaluate((node) => {
      const el = node as { textContent?: string | null }
      return (el.textContent ?? '').trim()
    })

  void headingText
}

void submitSearchForm
```

Key guarantees of `SmartLocator`:

- **Immutable chaining:** `.locator()`, `.filter()`, `.first()`, `.last()`, and `.nth(i)` return new `SmartLocator` instances without mutating earlier locators.
- **Preserved `fnFilters`:** Typed `fn` predicates stay attached across chained calls and evaluate against final resolved candidates with guaranteed `ElementHandle` disposal in `finally`. Use native `filter({ has, hasText, hasNot, hasNotText })` when filtering ancestor containers before drilling into descendants.
- **Automatic tracking:** Every navigation, click, fill, type, wait, evaluate, and upload call is recorded on `page.actionMonitor`.

---

## 4. Monitoring Actions With `ActionExecutionTracker`

Subscribe to `page.actionMonitor` (or `ActionExecutionTracker.forPage(page)`) to observe live automation progress, capture durations, and detect hung actions or mid-action page closure (`BrowserDeckError('PAGE_CLOSED')`):

```ts
import { ActionExecutionTracker, type ManagedPage } from 'browserdeck/playwright'

function attachActionTelemetry(page: ManagedPage): () => void {
  const tracker = ActionExecutionTracker.forPage(page)

  const unsubscribe = tracker.subscribe((record) => {
    // record: { id, name, target?, status, startedAt, finishedAt?, durationMs?, error?, metadata? }
    void record.name
    void record.durationMs
  })

  // Wrap your own business workflow steps inside the same tracker
  void tracker.track(
    'checkout.confirm',
    async () => {
      await page.smartActions.getByRole('button', { name: 'Confirm' }).click()
    },
    { target: 'button:Confirm', metadata: { step: 2 } },
  )

  // Inspect live metrics at any time
  const snapshot = tracker.getSnapshot()
  const history = tracker.getHistory()
  void snapshot.activeCount
  void history.length

  return unsubscribe
}

void attachActionTelemetry
```

Subscriber callbacks are isolated: if a listener throws, other listeners and the tracked action continue cleanly. Error messages stored in `ActionRecord.error` pass through `redactProxyCredentials`.

---

## 5. Large File Uploads via CDP & `CompatPageActions`

### CDP File Uploads (`uploadFilesViaCdp`)

Standard Playwright file-input helpers can stall on very large archives or hidden `<input type="file">` nodes. `uploadFilesViaCdp` resolves the target element's backend node ID and sends `DOM.setFileInputFiles` directly over a dedicated CDP session (automatically unwrapping `ManagedPage` proxies and detaching the session in `finally`):

```ts
import { uploadFilesViaCdp, type ManagedPage } from 'browserdeck/playwright'

async function attachReport(page: ManagedPage): Promise<void> {
  // Option A: via ManagedPage convenience method
  await page.cdpUpload('input[type="file"]', ['./artifacts/report.csv'], {
    validateFiles: true,
  })

  // Option B: via SmartActions
  await page.smartActions.uploadFiles('input[type="file"]', ['./artifacts/report.csv'])

  // Option C: standalone function (works with raw Playwright Page or ManagedPage)
  await uploadFilesViaCdp(page, 'input[type="file"]', ['./artifacts/report.csv'], {
    validateFiles: true,
  })
}

void attachReport
```

When `validateFiles` is enabled (the default), every file path is verified on disk before calling CDP and normalized to an absolute path.

### Concise Selector Actions (`CompatPageActions`)

If you prefer flat selector calls over chained locators, use `page.compatActions` (backed by Playwright `Page.locator`, `ActionExecutionTracker`, and `uploadFilesViaCdp`):

```ts
import type { ManagedPage } from 'browserdeck/playwright'

async function runQuickFlow(page: ManagedPage): Promise<void> {
  await page.compatActions.navigate('https://example.com/login', { waitUntil: 'load' })
  await page.compatActions.fill('#username', 'demo-user')
  await page.compatActions.type('#note', 'hello world', { delay: 30 })
  await page.compatActions.press('#note', 'Enter')
  await page.compatActions.click('button[type="submit"]')
}

void runQuickFlow
```

---

## 6. Implementing a Custom `BrowserControlAdapter`

Root `browserdeck` never imports `playwright-core`. To drive Chromium through Puppeteer, raw WebSocket CDP, Electron, or an offline test double, implement `BrowserControlAdapter<TBrowser, TPage>`:

```ts
import {
  createBrowserDeck,
  type BrowserControlAdapter,
  type BrowserLaunchConfig,
  type LaunchedBrowserHandle,
} from 'browserdeck'

interface CustomBrowser {
  readonly profileId: string
  readonly debugPort: number
}

interface CustomPage {
  goto(url: string): Promise<void>
}

const customAdapter: BrowserControlAdapter<CustomBrowser, CustomPage> = {
  name: 'custom-cdp',

  async launch(config: BrowserLaunchConfig): Promise<LaunchedBrowserHandle<CustomBrowser>> {
    // Spawn or attach to Chromium using config.executablePath, config.args, and config.debugPort
    return {
      browser: { profileId: config.profileId, debugPort: config.debugPort },
      debugPort: config.debugPort,
      wsEndpoint: `ws://127.0.0.1:${config.debugPort}/devtools/browser/example`,
    }
  },

  async acquirePage(browser) {
    return {
      async goto(url: string) {
        void browser.profileId
        void url
      },
    }
  },

  async close(browser) {
    void browser.profileId
  },
}

const deck = createBrowserDeck()
const result = await deck.launch({
  launchOptions: {
    profileId: 'custom-01',
    executablePath: '/usr/bin/chromium',
    userDataDir: './profiles/custom-01',
  },
  adapter: customAdapter,
})

await result.page.goto('https://example.com')
await result.session.stop()
```

### Composing `browserdeck` With `serpkit`

Because `ManagedPage` proxies the full Playwright `Page` interface, you can pass `page` from `browserdeck/playwright` directly into `createPlaywrightDriver(page)` from `serpkit/playwright` to combine multi-profile tunnel/layout orchestration with SERP search and interaction workflows.

---

[Prev: Proxies, Layout & Lifecycle](./proxies-layout-and-lifecycle.md) | [Next: Fingerprints, Provisioning & Storage](./fingerprints-provision-and-storage.md)
