import { describe, expect, it, vi } from 'vitest'
import { BrowserDeck, createBrowserDeck } from '../../src/client.js'
import {
  NOOP_LOGGER,
  emitProgress,
  redactProxyCredentials,
} from '../../src/contracts/index.js'
import { ProviderRegistry } from '../../src/core/registry.js'
import * as rootExports from '../../src/index.js'
import type {
  BrowserControlAdapter,
  BrowserEngineKind,
  BrowserLaunchConfig,
  BrowserSession,
  BrowserSessionConfig,
  LaunchOptions,
  LaunchStrategy,
  LaunchStrategyContext,
  LaunchedBrowserHandle,
  Logger,
  MonitorConfig,
  ParsedProxy,
  ProfileListOptions,
  ProfileRecord,
  ProfileStore,
  ProgressCallback,
  ProgressEvent,
  ProxyConfig,
  ProxyProtocol,
  RemoteProfilePayload,
  RemoteProfileSyncAdapter,
  WindowRect,
} from '../../src/contracts/index.js'
import {
  BrowserDeckError,
  RETRYABLE_ERROR_CODES,
  isBrowserDeckError,
} from '../../src/errors.js'
import type { BrowserDeckErrorCode } from '../../src/errors.js'

describe('BrowserDeckError', () => {
  it('sets default retryable flag from RETRYABLE_ERROR_CODES and supports explicit overrides', () => {
    const retryableCodes: readonly BrowserDeckErrorCode[] = [
      'LOCK_TIMEOUT',
      'PORT_ALLOCATION_FAILED',
      'CDP_CONNECTION_FAILED',
      'PAGE_ACQUISITION_FAILED',
      'PROXY_UNREACHABLE',
      'TUNNEL_FAILED',
      'TUNNEL_CIRCUIT_OPEN',
      'EXIT_IP_FAILED',
      'LAYOUT_TIMEOUT',
      'REMOTE_SYNC_FAILED',
      'DOWNLOAD_FAILED',
    ]

    for (const code of retryableCodes) {
      expect(RETRYABLE_ERROR_CODES.has(code)).toBe(true)
      const err = new BrowserDeckError(code, `failure: ${code}`)
      expect(err.retryable).toBe(true)
      expect(err.code).toBe(code)
      expect(err.name).toBe('BrowserDeckError')
      expect(err).toBeInstanceOf(Error)
      expect(isBrowserDeckError(err)).toBe(true)
    }

    const nonRetryableCodes: readonly BrowserDeckErrorCode[] = [
      'INVALID_CONFIG',
      'SHUTDOWN_IN_PROGRESS',
      'LOCK_ERROR',
      'PROCESS_LAUNCH_FAILED',
      'PROCESS_TERMINATION_FAILED',
      'ORPHAN_CLEANUP_FAILED',
      'PAGE_CLOSED',
      'PROXY_INVALID',
      'SSRF_BLOCKED',
      'LAYOUT_UNAVAILABLE',
      'ARG_POLICY_VIOLATION',
      'PROFILE_STORE_ERROR',
      'FINGERPRINT_ERROR',
      'INTEGRITY_CHECK_FAILED',
      'ARCHIVE_SECURITY_ERROR',
      'ACTION_FAILED',
      'INTERNAL_ERROR',
    ]

    for (const code of nonRetryableCodes) {
      expect(RETRYABLE_ERROR_CODES.has(code)).toBe(false)
      const err = new BrowserDeckError(code, `failure: ${code}`)
      expect(err.retryable).toBe(false)
    }

    const forcedRetryable = new BrowserDeckError('INVALID_CONFIG', 'temporary config drift', {
      retryable: true,
    })
    expect(forcedRetryable.retryable).toBe(true)

    const forcedNonRetryable = new BrowserDeckError('TUNNEL_FAILED', 'permanent tunnel fault', {
      retryable: false,
    })
    expect(forcedNonRetryable.retryable).toBe(false)
  })

  it('formats getDetailedMessage with metadata and redacts proxy credentials in message and cause', () => {
    const rawCause = new Error(
      'dial failed via socks5://alice:super-secret@proxy.example.com:1080',
    )
    const err = new BrowserDeckError(
      'PROXY_UNREACHABLE',
      'Cannot reach http://bob:my-pass:123@203.0.113.10:8080',
      {
        profileId: 'prof-42',
        phase: 'tunnel-setup',
        details: { attempt: 1 },
        cause: rawCause,
      },
    )

    expect(err.profileId).toBe('prof-42')
    expect(err.phase).toBe('tunnel-setup')
    expect(err.details).toEqual({ attempt: 1 })
    expect(err.cause).toBe(rawCause)
    expect(err.message).not.toContain('my-pass')
    expect(err.message).toContain('http://***:***@203.0.113.10:8080')

    const detailed = err.getDetailedMessage()
    expect(detailed).toContain('PROXY_UNREACHABLE')
    expect(detailed).toContain('profile=prof-42')
    expect(detailed).toContain('phase=tunnel-setup')
    expect(detailed).toContain('http://***:***@203.0.113.10:8080')
    expect(detailed).toContain('socks5://***:***@proxy.example.com:1080')
    expect(detailed).not.toContain('super-secret')
    expect(detailed).not.toContain('my-pass')
  })

  it('includes non-Error causes safely in getDetailedMessage', () => {
    const err = new BrowserDeckError('TUNNEL_FAILED', 'Tunnel closed', {
      cause: 'proxy.example.com:8080:alice:raw-password',
    })
    const detailed = err.getDetailedMessage()
    expect(detailed).toContain('TUNNEL_FAILED')
    expect(detailed).toContain('proxy.example.com:8080:***:***')
    expect(detailed).not.toContain('raw-password')
  })

  it('wraps existing BrowserDeckError idempotently and enriches missing metadata without changing code', () => {
    const existing = new BrowserDeckError('CDP_CONNECTION_FAILED', 'WebSocket handshake failed')

    expect(BrowserDeckError.wrap(existing, 'INTERNAL_ERROR')).toBe(existing)
    expect(BrowserDeckError.wrap(existing, 'INTERNAL_ERROR', {})).toBe(existing)

    const enriched = BrowserDeckError.wrap(existing, 'INTERNAL_ERROR', {
      profileId: 'prof-7',
      phase: 'cdp-connect',
      details: { port: 9222 },
    })

    expect(enriched).not.toBe(existing)
    expect(enriched.code).toBe('CDP_CONNECTION_FAILED')
    expect(enriched.message).toBe('WebSocket handshake failed')
    expect(enriched.profileId).toBe('prof-7')
    expect(enriched.phase).toBe('cdp-connect')
    expect(enriched.details).toEqual({ port: 9222 })
    expect(enriched.retryable).toBe(true)

    // Re-wrapping with identical metadata must be idempotent.
    expect(
      BrowserDeckError.wrap(enriched, 'INTERNAL_ERROR', {
        profileId: 'prof-7',
        phase: 'cdp-connect',
        details: { port: 9222 },
      }),
    ).toBe(enriched)
  })

  it('preserves original error.stack when enriching an existing BrowserDeckError', () => {
    function originateCdpFailure(): BrowserDeckError {
      return new BrowserDeckError('CDP_CONNECTION_FAILED', 'WebSocket closed')
    }

    const original = originateCdpFailure()
    expect(original.stack).toContain('originateCdpFailure')

    const enriched = BrowserDeckError.wrap(original, 'INTERNAL_ERROR', {
      profileId: 'prof-99',
      phase: 'cdp-connect',
    })

    expect(enriched).not.toBe(original)
    expect(enriched.stack).toBe(original.stack)
    expect(enriched.stack).toContain('originateCdpFailure')
  })

  it('wraps unknown errors and plain Error instances with fallback code and redacted messages', () => {
    const nativeError = new Error('connect failed for alice:topsecret@203.0.113.10:3128')
    const wrappedError = BrowserDeckError.wrap(nativeError, 'PROXY_UNREACHABLE', {
      profileId: 'prof-1',
    })
    expect(wrappedError).toBeInstanceOf(BrowserDeckError)
    expect(wrappedError.code).toBe('PROXY_UNREACHABLE')
    expect(wrappedError.profileId).toBe('prof-1')
    expect(wrappedError.cause).toBe(nativeError)
    expect(wrappedError.message).toContain('***:***@203.0.113.10:3128')
    expect(wrappedError.message).not.toContain('topsecret')

    const wrappedString = BrowserDeckError.wrap(
      'socks5://user:hidden@proxy.example.com:1080 timed out',
      'TUNNEL_FAILED',
    )
    expect(wrappedString.code).toBe('TUNNEL_FAILED')
    expect(wrappedString.message).toContain('socks5://***:***@proxy.example.com:1080')
    expect(wrappedString.message).not.toContain('hidden')
    expect(isBrowserDeckError(nativeError)).toBe(false)
  })
})

describe('redactProxyCredentials', () => {
  it('redacts scheme://user:pass@host URLs including URL-encoded chars, special chars, and IPv6', () => {
    expect(redactProxyCredentials('http://alice:secret@proxy.example.com:8080')).toBe(
      'http://***:***@proxy.example.com:8080',
    )
    expect(
      redactProxyCredentials('socks5://user%40mail:p%3Ass%231@proxy.example.com:1080/check?a=1'),
    ).toBe('socks5://***:***@proxy.example.com:1080/check?a=1')
    expect(redactProxyCredentials('socks5h://alice:p@ss:word@[2001:db8::1]:1080')).toBe(
      'socks5h://***:***@[2001:db8::1]:1080',
    )
    expect(
      redactProxyCredentials('Proxy error: https://u:p@203.0.113.10:8443 refused connection'),
    ).toBe('Proxy error: https://***:***@203.0.113.10:8443 refused connection')
  })

  it('redacts credentials across multi-URL and Chromium multi-scheme proxy strings', () => {
    expect(
      redactProxyCredentials(
        '--proxy-server=http=http://u1:p1@h1:8080;https=http://u2:p2@h2:8443',
      ),
    ).toBe('--proxy-server=http=http://***:***@h1:8080;https=http://***:***@h2:8443')

    expect(redactProxyCredentials('http://a:b@h1:80,http://c:d@h2:80')).toBe(
      'http://***:***@h1:80,http://***:***@h2:80',
    )

    expect(redactProxyCredentials('http://h1:80;https://u2:p2@h2:8443')).toBe(
      'http://h1:80;https://***:***@h2:8443',
    )

    expect(redactProxyCredentials('http://h1:80;u2:p2@h2:8443')).toBe(
      'http://h1:80;***:***@h2:8443',
    )

    // Scheme-less multi-scheme Chromium --proxy-server forms (Standards Hard #1)
    expect(
      redactProxyCredentials(
        '--proxy-server=http=user1:secret1@h1.example.com:8080;https=clean.example.com:8443',
      ),
    ).toBe('--proxy-server=http=***:***@h1.example.com:8080;https=clean.example.com:8443')

    expect(
      redactProxyCredentials(
        '--proxy-server=http=h1.example.com:8080:user1:secret1;https=clean.example.com:8443',
      ),
    ).toBe('--proxy-server=http=h1.example.com:8080:***:***;https=clean.example.com:8443')

    expect(
      redactProxyCredentials('u1:p1@h1.example.com:8080,u2:p2@h2.example.com:8443'),
    ).toBe('***:***@h1.example.com:8080,***:***@h2.example.com:8443')
  })

  it('redacts host:port:user:pass including colons inside password and IPv6 hosts', () => {
    expect(redactProxyCredentials('proxy.example.com:8080:alice:secret')).toBe(
      'proxy.example.com:8080:***:***',
    )
    expect(redactProxyCredentials('203.0.113.10:3128:alice:p:a:s:s:word')).toBe(
      '203.0.113.10:3128:***:***',
    )
    expect(redactProxyCredentials('[2001:db8::1]:1080:alice:pa:ss')).toBe(
      '[2001:db8::1]:1080:***:***',
    )
    expect(redactProxyCredentials('2001:db8::1:1080:alice:pa:ss')).toBe(
      '2001:db8::1:1080:***:***',
    )
    expect(
      redactProxyCredentials('Invalid proxy "proxy.example.com:8080:bob:my:secret" rejected'),
    ).toBe('Invalid proxy "proxy.example.com:8080:***:***" rejected')
    expect(
      redactProxyCredentials('proxy=proxy.example.com:8080:bob:pa=ss== failed'),
    ).toBe('proxy=proxy.example.com:8080:***:*** failed')
  })

  it('redacts bare user:pass@host:port forms', () => {
    expect(redactProxyCredentials('alice:secret@proxy.example.com:8080')).toBe(
      '***:***@proxy.example.com:8080',
    )
    expect(redactProxyCredentials('alice:p@ss@[2001:db8::1]:1080')).toBe(
      '***:***@[2001:db8::1]:1080',
    )
    expect(redactProxyCredentials('Dialing bob:secret@127.0.0.1:8080, retry 1')).toBe(
      'Dialing ***:***@127.0.0.1:8080, retry 1',
    )
    expect(redactProxyCredentials('proxy=bob:pa=ss@127.0.0.1:8080')).toBe(
      'proxy=***:***@127.0.0.1:8080',
    )
  })

  it('leaves non-credential URLs, host:port pairs, timestamps, and plain text intact', () => {
    const unchangedCases = [
      'http://127.0.0.1:8080',
      'https://proxy.example.com:8443/status',
      '127.0.0.1:1080',
      '[2001:db8::1]:1080',
      '2001:db8::1',
      '2026-12-16T03:56:21Z',
      'Contact support@example.com for details',
      'BrowserDeckError[INVALID_CONFIG]: missing executablePath',
    ]

    for (const input of unchangedCases) {
      expect(redactProxyCredentials(input)).toBe(input)
    }

    // Already redacted strings stay idempotent.
    const alreadyRedacted = 'socks5://***:***@proxy.example.com:1080'
    expect(redactProxyCredentials(alreadyRedacted)).toBe(alreadyRedacted)
  })
})

describe('Logger and emitProgress', () => {
  it('exposes a silent NOOP_LOGGER covering all log levels', () => {
    expect(() => {
      NOOP_LOGGER.debug('d')
      NOOP_LOGGER.info('i', { profileId: 'p1' })
      NOOP_LOGGER.warn('w')
      NOOP_LOGGER.error('e', { code: 'INTERNAL_ERROR' })
    }).not.toThrow()
  })

  it('delivers progress events and safely swallows callback errors with logger.warn', async () => {
    const received: ProgressEvent[] = []
    const callback: ProgressCallback = (event) => {
      received.push(event)
    }

    const event: ProgressEvent = {
      stage: 'spawn',
      progress: 50,
      message: 'Starting browser process',
      profileId: 'prof-1',
    }

    emitProgress(undefined, event)
    emitProgress(callback, event)
    expect(received).toEqual([event])

    const warn = vi.fn()
    const logger: Logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
    }

    expect(() => {
      emitProgress(
        () => {
          throw new Error('listener boom on http://alice:secret@proxy.example.com:8080')
        },
        event,
        logger,
      )
    }).not.toThrow()

    expect(warn).toHaveBeenCalledTimes(1)
    const warnMeta = warn.mock.calls[0]?.[1] as Readonly<Record<string, unknown>> | undefined
    expect(String(warnMeta?.['error'] ?? '')).toContain('http://***:***@proxy.example.com:8080')
    expect(String(warnMeta?.['error'] ?? '')).not.toContain('secret')

    emitProgress(
      (() => Promise.reject(new Error('async boom'))) as unknown as ProgressCallback,
      event,
      logger,
    )
    await Promise.resolve()
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('Core contract exports', () => {
  it('supports strongly typed adapter, strategy, store, remote sync, and session contracts', async () => {
    const engine: BrowserEngineKind = 'chromium'
    const protocol: ProxyProtocol = 'socks5h'
    const proxyConfig: ProxyConfig = { protocol, host: '203.0.113.10', port: 1080 }
    const parsedProxy: ParsedProxy = { protocol, host: '203.0.113.10', port: 1080 }
    const rect: WindowRect = { x: 0, y: 0, width: 1280, height: 720 }
    const monitor: MonitorConfig = { width: 1920, height: 1080, originX: 0, originY: 0 }

    const launchOptions: LaunchOptions = {
      profileId: 'prof-1',
      engine,
      executablePath: '/usr/bin/chromium',
      userDataDir: '/tmp/prof-1',
      proxy: proxyConfig,
      windowRect: rect,
    }

    const adapter: BrowserControlAdapter<{ readonly id: string }, { readonly url: string }> = {
      name: 'mock-adapter',
      async launch(config: BrowserLaunchConfig): Promise<LaunchedBrowserHandle<{ readonly id: string }>> {
        return { browser: { id: config.profileId }, debugPort: config.debugPort }
      },
      async acquirePage() {
        return { url: 'about:blank' }
      },
      async close() {},
    }

    const strategy: LaunchStrategy = {
      name: 'mock-strategy',
      useLocalTunnel: true,
      buildArgs(ctx: LaunchStrategyContext) {
        return [`--remote-debugging-port=${ctx.debugPort}`]
      },
    }

    const sessionConfig: BrowserSessionConfig<{ readonly id: string }, { readonly url: string }> = {
      launchOptions,
      adapter,
      strategy,
      logger: NOOP_LOGGER,
    }

    const record: ProfileRecord = {
      id: 'prof-1',
      engine,
      userDataDir: '/tmp/prof-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }

    const store: ProfileStore = {
      async get(id: string) {
        return id === record.id ? record : undefined
      },
      async upsert(item: ProfileRecord) {
        return item
      },
      async list(_options?: ProfileListOptions) {
        return [record]
      },
      async delete() {
        return true
      },
    }

    const remoteSync: RemoteProfileSyncAdapter = {
      async fetchProfile(profileId: string): Promise<RemoteProfilePayload | null> {
        return { profileId, version: 1 }
      },
      async createProfile(payload: RemoteProfilePayload) {
        return payload
      },
      async updateProfile(payload: RemoteProfilePayload) {
        return payload
      },
    }

    const session: BrowserSession<{ readonly id: string }, { readonly url: string }> = {
      profileId: launchOptions.profileId,
      isRunning: false,
      async start() {
        const handle = await adapter.launch({
          profileId: launchOptions.profileId,
          executablePath: launchOptions.executablePath,
          args: await strategy.buildArgs({
            launchOptions,
            debugPort: 9222,
            upstreamProxy: parsedProxy,
            effectiveProxy: parsedProxy,
            windowRect: rect,
            logger: NOOP_LOGGER,
          }),
          userDataDir: launchOptions.userDataDir,
          debugPort: 9222,
        })
        const page = await adapter.acquirePage(handle.browser)
        return { browser: handle.browser, page, debugPort: handle.debugPort }
      },
      async stop() {},
    }

    expect(monitor.width).toBe(1920)
    expect(sessionConfig.adapter.name).toBe('mock-adapter')
    expect(await store.get('prof-1')).toEqual(record)
    expect(await remoteSync.fetchProfile('prof-1')).toEqual({ profileId: 'prof-1', version: 1 })
    const started = await session.start()
    expect(started.debugPort).toBe(9222)
    expect(started.page.url).toBe('about:blank')
  })
})

describe('ProviderRegistry and BrowserDeck facade', () => {
  it('enforces duplicate registration protection unless override: true and encapsulates state', () => {
    const registry = new ProviderRegistry()
    expect(JSON.stringify(registry)).toBe('{}')
    expect(Object.keys(registry)).toHaveLength(0)

    const factoryA = vi.fn((config: BrowserSessionConfig) => ({
      profileId: config.launchOptions.profileId,
      isRunning: false,
      async start() {
        return { browser: {}, page: {}, debugPort: 9222 }
      },
      async stop() {},
    }))
    const factoryB = vi.fn((config: BrowserSessionConfig) => ({
      profileId: config.launchOptions.profileId,
      isRunning: true,
      async start() {
        return { browser: {}, page: {}, debugPort: 9223 }
      },
      async stop() {},
    }))

    registry.register('chromium', factoryA)
    expect(registry.has('chromium')).toBe(true)
    expect(registry.get('chromium')).toBe(factoryA)
    expect(registry.listEngines()).toEqual(['chromium'])

    expect(() => registry.register('chromium', factoryB)).toThrowError(BrowserDeckError)
    try {
      registry.register('chromium', factoryB)
      expect.unreachable('expected duplicate registration INVALID_CONFIG')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      expect((error as BrowserDeckError).code).toBe('INVALID_CONFIG')
    }

    registry.register('chromium', factoryB, { override: true })
    expect(registry.get('chromium')).toBe(factoryB)

    expect(registry.unregister('chromium')).toBe(true)
    expect(registry.unregister('chromium')).toBe(false)
    expect(registry.has('chromium')).toBe(false)
    expect(registry.listEngines()).toEqual([])
  })

  it('creates an encapsulated BrowserDeck with zero enumerable keys and enforces boundary validation', async () => {
    const deck = createBrowserDeck({
      monitors: [{ width: 1920, height: 1080 }],
    })
    expect(deck).toBeInstanceOf(BrowserDeck)
    expect(JSON.stringify(deck)).toBe('{}')
    expect(Object.keys(deck)).toHaveLength(0)

    expect(deck.positions).toBeDefined()
    expect(deck.shutdown.isShuttingDown).toBe(false)
    expect(deck.tunnels.http.getActiveCount()).toBe(0)
    expect(deck.tunnels.socks.getActiveTunnelCount()).toBe(0)
    expect(typeof rootExports.createBrowserDeck).toBe('function')
    expect(typeof rootExports.BrowserArgPolicy).toBe('function')
    expect(typeof rootExports.StandardBrowserSession).toBe('function')
    expect(typeof rootExports.MemoryProfileStore).toBe('function')
    expect(typeof rootExports.JsonFileProfileStore).toBe('function')
    expect(typeof rootExports.ProviderRegistry).toBe('function')

    // Null/invalid launchOptions rejected immediately at facade boundary
    expect(() =>
      deck.createSession({
        launchOptions: {
          profileId: '',
          executablePath: '/usr/bin/chromium',
          userDataDir: '/tmp/p1',
        },
        adapter: {
          name: 'mock',
          async launch() {
            return { browser: {}, debugPort: 9222 }
          },
          async acquirePage() {
            return {}
          },
          async close() {},
        },
      }),
    ).toThrowError(BrowserDeckError)

    const errors = await deck.shutdownAll()
    expect(errors).toEqual([])
    expect(deck.shutdown.isShuttingDown).toBe(true)
  })

  it('evicts a session from BrowserDeck tracking when session.stop() is called directly', async () => {
    const deck = createBrowserDeck()
    const closeSpy = vi.fn(async () => undefined)
    const { session } = await deck.launch({
      launchOptions: {
        profileId: 'direct-stop-prof',
        executablePath: '/usr/bin/chromium',
        userDataDir: '/tmp/browserdeck-direct-stop-prof',
        debugPort: 19450,
      },
      adapter: {
        name: 'mock',
        async launch(config) {
          return { browser: { id: config.profileId }, debugPort: config.debugPort }
        },
        async acquirePage() {
          return { id: 'p1' }
        },
        close: closeSpy,
      },
    })

    await session.stop()
    expect(closeSpy).toHaveBeenCalledTimes(1)

    const stopSpy = vi.spyOn(session, 'stop')
    await deck.stop('direct-stop-prof')
    await deck.stopAll()
    expect(stopSpy).not.toHaveBeenCalled()
    await deck.shutdownAll()
  })

  it('dispatches createSession() and launch() through registerProvider() and preserves reversible layout after shutdown.reset()', async () => {
    const deck = createBrowserDeck({
      monitors: [{ width: 1280, height: 760, columns: 2, rows: 1, taskBarHeight: 40 }],
    })

    // Reversible shutdown must NOT destroy configured PositionManager permanently
    await deck.positions?.acquire('pre-shutdown')
    await deck.shutdownAll()
    expect(deck.positions?.getStats().configured).toBe(true)
    expect(deck.positions?.getStats().pool.occupied).toBe(0)

    deck.shutdown.reset()
    const postResetRect = await deck.positions?.acquire('post-reset')
    expect(postResetRect).toEqual({ x: 0, y: 0, width: 640, height: 720 })

    // registerProvider() factory must be invoked by createSession() and launch()
    const customStop = vi.fn(async () => undefined)
    let customRunning = false
    const factory = vi.fn((config: BrowserSessionConfig<{ readonly custom: true }, { readonly pageId: string }>) => ({
      profileId: config.launchOptions.profileId,
      get isRunning(): boolean {
        return customRunning
      },
      async start() {
        customRunning = true
        return {
          browser: { custom: true as const },
          page: { pageId: 'custom-page' },
          debugPort: config.launchOptions.debugPort ?? 19555,
        }
      },
      async stop() {
        customRunning = false
        await customStop()
      },
    }))

    deck.registerProvider('custom', factory)
    const launched = await deck.launch({
      launchOptions: {
        profileId: 'custom-engine-prof',
        engine: 'custom',
        executablePath: '/usr/bin/custom-browser',
        userDataDir: '/tmp/browserdeck-custom-prof',
        debugPort: 19555,
      },
      adapter: {
        name: 'unused',
        async launch() {
          throw new Error('should not call default adapter when custom provider is registered')
        },
        async acquirePage() {
          return { pageId: 'unused' }
        },
        async close() {},
      },
    })

    expect(factory).toHaveBeenCalledTimes(1)
    expect(launched.browser).toEqual({ custom: true })
    expect(launched.page).toEqual({ pageId: 'custom-page' })
    await deck.stop('custom-engine-prof')
    expect(customStop).toHaveBeenCalledTimes(1)
    await deck.shutdownAll()
  })
})
