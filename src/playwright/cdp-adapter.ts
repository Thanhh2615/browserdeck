import { chromium } from 'playwright-core'
import type { Browser, CDPSession, Page } from 'playwright-core'
import type { BrowserControlAdapter, LaunchedBrowserHandle } from '../contracts/adapter.js'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import type { BrowserLaunchConfig } from '../contracts/types.js'
import { BrowserDeckError, isBrowserDeckError } from '../errors.js'
import type { ManagedProcessInfo } from '../process/launcher.js'
import { createManagedPage, unwrapRawPage } from './managed-page.js'
import type { ManagedPage } from './managed-page.js'

/** Default maximum number of poll attempts when waiting for an initial browser page. */
export const DEFAULT_PAGE_POLL_ATTEMPTS = 10

/** Default delay in milliseconds between page acquisition poll attempts. */
export const DEFAULT_PAGE_POLL_INTERVAL_MS = 500

/** Injectable CDP connector function matching Playwright's `chromium.connectOverCDP`. */
export type ConnectOverCdpFn = (
  endpointUrl: string,
  options?: { readonly timeout?: number | undefined },
) => Promise<Browser>

/** Structural subset of `ProcessManager` required by `PlaywrightCdpAdapter`. */
export interface PlaywrightProcessManager {
  launch(
    config: BrowserLaunchConfig,
    connectFn?: (info: ManagedProcessInfo) => Promise<void>,
  ): Promise<ManagedProcessInfo>
  getProcess(profileId: string): ManagedProcessInfo | undefined
  requestGracefulQuit(profileId: string, timeoutMs?: number): Promise<boolean>
  terminateById(profileId: string, force?: boolean): Promise<void>
}

/** Configuration options for `PlaywrightCdpAdapter`. */
export interface PlaywrightCdpAdapterOptions {
  readonly processManager: PlaywrightProcessManager
  readonly connectOverCdp?: ConnectOverCdpFn | undefined
  readonly pagePollAttempts?: number | undefined
  readonly pagePollIntervalMs?: number | undefined
  readonly logger?: Logger | undefined
}

/** Optional acquisition timeout and cancellation controls for `acquirePage`. */
export interface AcquirePageOptions {
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

/** Credentials passed to `applyProxyAuth`. */
export interface ProxyAuthCredentials {
  readonly username: string
  readonly password: string
}

/** Emulation overrides passed to `applyEmulation`. */
export interface EmulationOverrideOptions {
  readonly timezone?: string | undefined
  readonly locale?: string | undefined
}

function defaultConnectOverCdp(
  endpointUrl: string,
  options?: { readonly timeout?: number | undefined },
): Promise<Browser> {
  if (options?.timeout !== undefined) {
    return chromium.connectOverCDP(endpointUrl, { timeout: options.timeout })
  }
  return chromium.connectOverCDP(endpointUrl)
}

function pageAcquisitionAbortError(signal: AbortSignal): BrowserDeckError {
  if (isBrowserDeckError(signal.reason)) {
    return signal.reason
  }
  return new BrowserDeckError('PAGE_ACQUISITION_FAILED', 'Page acquisition aborted', {
    phase: 'page-acquisition',
    cause: signal.reason,
  })
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(pageAcquisitionAbortError(signal))
  }
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      if (signal !== undefined) {
        reject(pageAcquisitionAbortError(signal))
      }
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function findFirstOpenPage(browser: Browser): Page | undefined {
  for (const context of browser.contexts()) {
    for (const candidate of context.pages()) {
      if (!candidate.isClosed()) {
        return candidate
      }
    }
  }
  return undefined
}

interface ManagedCdpSessionEntry {
  readonly session: CDPSession
  readonly detachOnce: () => Promise<void>
}

function trackSessionOnPage(
  store: WeakMap<Page, ManagedCdpSessionEntry>,
  rawPage: Page,
  session: CDPSession,
): void {
  let detached = false
  const detachOnce = (): Promise<void> => {
    if (detached) return Promise.resolve()
    detached = true
    if (typeof rawPage.off === 'function') {
      rawPage.off('close', onClose)
    }
    return session.detach().catch(() => undefined)
  }
  const onClose = (): void => {
    if (store.get(rawPage) === entry) {
      store.delete(rawPage)
    }
    void detachOnce()
  }
  const entry: ManagedCdpSessionEntry = { session, detachOnce }
  store.set(rawPage, entry)
  if (typeof rawPage.once === 'function') {
    rawPage.once('close', onClose)
  }
}

/**
 * Playwright CDP implementation of `BrowserControlAdapter<Browser, ManagedPage>`.
 * Launches Chromium via `ProcessManager`, attaches over CDP with retry delegation,
 * acquires and wraps pages via `createManagedPage`, and configures proxy auth,
 * emulation, disconnect, and graceful `Browser.close` termination.
 */
export class PlaywrightCdpAdapter implements BrowserControlAdapter<Browser, ManagedPage> {
  readonly #processManager: PlaywrightProcessManager
  readonly #connectOverCdp: ConnectOverCdpFn
  readonly #pagePollAttempts: number
  readonly #pagePollIntervalMs: number
  readonly #logger: Logger
  readonly #proxyAuthSessions = new WeakMap<Page, ManagedCdpSessionEntry>()
  readonly #emulationSessions = new WeakMap<Page, ManagedCdpSessionEntry>()

  constructor(options: PlaywrightCdpAdapterOptions) {
    const pollAttempts = options.pagePollAttempts ?? DEFAULT_PAGE_POLL_ATTEMPTS
    if (!Number.isInteger(pollAttempts) || pollAttempts < 1) {
      throw new BrowserDeckError('INVALID_CONFIG', 'pagePollAttempts must be an integer >= 1', {
        phase: 'adapter-init',
        details: { pagePollAttempts: pollAttempts },
      })
    }

    const pollIntervalMs = options.pagePollIntervalMs ?? DEFAULT_PAGE_POLL_INTERVAL_MS
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
      throw new BrowserDeckError(
        'INVALID_CONFIG',
        'pagePollIntervalMs must be a non-negative finite number',
        {
          phase: 'adapter-init',
          details: { pagePollIntervalMs: pollIntervalMs },
        },
      )
    }

    this.#processManager = options.processManager
    this.#connectOverCdp = options.connectOverCdp ?? defaultConnectOverCdp
    this.#pagePollAttempts = pollAttempts
    this.#pagePollIntervalMs = pollIntervalMs
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  /** Stable adapter identifier exposed via prototype getter to preserve ES private serialization. */
  get name(): 'playwright-cdp' {
    return 'playwright-cdp'
  }

  /** Launches a managed browser process and connects Playwright over its CDP endpoint. */
  async launch(config: BrowserLaunchConfig): Promise<LaunchedBrowserHandle<Browser>> {
    let connectedBrowser: Browser | undefined
    try {
      const info = await this.#processManager.launch(config, async (processInfo) => {
        connectedBrowser = undefined
        const endpointUrl =
          processInfo.wsEndpoint ?? `http://127.0.0.1:${config.debugPort}`
        const connectOptions =
          config.launchTimeoutMs !== undefined
            ? { timeout: config.launchTimeoutMs }
            : undefined
        connectedBrowser = await this.#connectOverCdp(endpointUrl, connectOptions)
      })

      if (connectedBrowser === undefined) {
        throw new BrowserDeckError(
          'CDP_CONNECTION_FAILED',
          `CDP connect completed without a Browser instance for "${config.profileId}"`,
          { profileId: config.profileId, phase: 'connect' },
        )
      }

      return {
        browser: connectedBrowser,
        ...(info.wsEndpoint !== undefined ? { wsEndpoint: info.wsEndpoint } : {}),
        pid: info.pid,
        debugPort: info.debugPort,
      }
    } catch (error: unknown) {
      if (connectedBrowser !== undefined) {
        await connectedBrowser.close().catch(() => undefined)
      }
      throw error
    }
  }

  /** Polls browser contexts for an existing page (or creates one on final attempt) and wraps it. */
  async acquirePage(browser: Browser, options?: AcquirePageOptions): Promise<ManagedPage> {
    const signal = options?.signal
    if (signal?.aborted) {
      throw pageAcquisitionAbortError(signal)
    }

    const deadline =
      options?.timeoutMs !== undefined ? Date.now() + Math.max(0, options.timeoutMs) : undefined
    let lastError: unknown

    for (let attempt = 1; attempt <= this.#pagePollAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw pageAcquisitionAbortError(signal)
      }

      const isFinalAttempt =
        attempt === this.#pagePollAttempts ||
        (deadline !== undefined && Date.now() >= deadline)

      try {
        const existingPage = findFirstOpenPage(browser)
        if (existingPage !== undefined) {
          return createManagedPage(existingPage)
        }

        if (isFinalAttempt) {
          const fallbackPage = await this.#tryCreateFallbackPage(browser)
          if (fallbackPage !== undefined) {
            return createManagedPage(fallbackPage)
          }
          break
        }
      } catch (error: unknown) {
        lastError = error
        if (isFinalAttempt) {
          throw BrowserDeckError.wrap(error, 'PAGE_ACQUISITION_FAILED', {
            phase: 'page-acquisition',
            details: { attempts: attempt },
          })
        }
      }

      const sleepMs =
        deadline !== undefined
          ? Math.min(this.#pagePollIntervalMs, Math.max(0, deadline - Date.now()))
          : this.#pagePollIntervalMs
      await abortableSleep(sleepMs, signal)
    }

    throw new BrowserDeckError(
      'PAGE_ACQUISITION_FAILED',
      `Failed to acquire an open browser page after ${this.#pagePollAttempts} attempts`,
      {
        phase: 'page-acquisition',
        details: {
          attempts: this.#pagePollAttempts,
          pollIntervalMs: this.#pagePollIntervalMs,
        },
        cause: lastError,
      },
    )
  }

  /** Enables CDP Fetch auth interception on `page` and supplies credentials on auth challenges. */
  async applyProxyAuth(page: ManagedPage, credentials: ProxyAuthCredentials): Promise<void> {
    const rawPage = unwrapRawPage(page)
    const previous = this.#proxyAuthSessions.get(rawPage)
    if (previous !== undefined) {
      this.#proxyAuthSessions.delete(rawPage)
      await previous.detachOnce()
    }

    const cdpSession = await rawPage.context().newCDPSession(rawPage)
    const onAuthRequired = (event: { readonly requestId: string }): void => {
      void cdpSession
        .send('Fetch.continueWithAuth', {
          requestId: event.requestId,
          authChallengeResponse: {
            response: 'ProvideCredentials',
            username: credentials.username,
            password: credentials.password,
          },
        })
        .catch(() => undefined)
    }
    const onRequestPaused = (event: { readonly requestId: string }): void => {
      void cdpSession
        .send('Fetch.continueRequest', { requestId: event.requestId })
        .catch(() => undefined)
    }

    cdpSession.on('Fetch.authRequired', onAuthRequired)
    cdpSession.on('Fetch.requestPaused', onRequestPaused)

    try {
      await cdpSession.send('Fetch.enable', { handleAuthRequests: true })
    } catch (error: unknown) {
      cdpSession.off('Fetch.authRequired', onAuthRequired)
      cdpSession.off('Fetch.requestPaused', onRequestPaused)
      await cdpSession.detach().catch(() => undefined)
      throw BrowserDeckError.wrap(error, 'ACTION_FAILED', { phase: 'proxy-auth' })
    }

    trackSessionOnPage(this.#proxyAuthSessions, rawPage, cdpSession)
  }

  /** Applies CDP timezone and/or locale overrides on `page` and retains its CDP session until re-apply or page close. */
  async applyEmulation(page: ManagedPage, options: EmulationOverrideOptions): Promise<void> {
    const timezone = options.timezone?.trim()
    const locale = options.locale?.trim()
    const hasTimezone = timezone !== undefined && timezone.length > 0
    const hasLocale = locale !== undefined && locale.length > 0
    if (!hasTimezone && !hasLocale) {
      return
    }

    const rawPage = unwrapRawPage(page)
    const previous = this.#emulationSessions.get(rawPage)
    if (previous !== undefined) {
      this.#emulationSessions.delete(rawPage)
      await previous.detachOnce()
    }

    const cdpSession = await rawPage.context().newCDPSession(rawPage)
    try {
      if (hasTimezone) {
        await cdpSession.send('Emulation.setTimezoneOverride', { timezoneId: timezone })
      }
      if (hasLocale) {
        await cdpSession.send('Emulation.setLocaleOverride', { locale })
      }
    } catch (error: unknown) {
      await cdpSession.detach().catch(() => undefined)
      throw BrowserDeckError.wrap(error, 'ACTION_FAILED', { phase: 'emulation' })
    }

    trackSessionOnPage(this.#emulationSessions, rawPage, cdpSession)
  }

  /** Disconnects the Playwright CDP browser handle without forcibly killing the OS process. */
  async close(browser: Browser): Promise<void> {
    await browser.close()
  }

  /**
   * Requests graceful Chromium shutdown via a fresh CDP `Browser.close` command,
   * disconnecting Playwright and falling back to `ProcessManager` termination if needed.
   */
  async quit(browser: Browser, profileId: string): Promise<void> {
    let cdpCloseSucceeded = false
    let browserSession: CDPSession | undefined

    try {
      browserSession = await browser.newBrowserCDPSession()
      await browserSession.send('Browser.close')
      cdpCloseSucceeded = true
    } catch (error: unknown) {
      this.#logger.debug('CDP Browser.close failed during quit; falling back to ProcessManager', {
        profileId,
        error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
      })
    } finally {
      if (browserSession !== undefined) {
        await browserSession.detach().catch(() => undefined)
      }
    }

    await browser.close().catch(() => undefined)

    if (!cdpCloseSucceeded || this.#processManager.getProcess(profileId) !== undefined) {
      const exitedGracefully = await this.#processManager.requestGracefulQuit(profileId)
      if (!exitedGracefully) {
        await this.#processManager.terminateById(profileId, true)
      }
    }
  }

  async #tryCreateFallbackPage(browser: Browser): Promise<Page | undefined> {
    const firstContext = browser.contexts()[0]
    if (firstContext === undefined || typeof firstContext.newPage !== 'function') {
      return undefined
    }
    return firstContext.newPage()
  }
}
