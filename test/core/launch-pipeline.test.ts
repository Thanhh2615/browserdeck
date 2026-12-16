import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBrowserDeck } from '../../src/client.js'
import type {
  BrowserControlAdapter,
  BrowserLaunchConfig,
  BrowserSessionConfig,
  LaunchStrategy,
  LaunchStrategyContext,
} from '../../src/contracts/index.js'
import {
  MAX_CONCURRENT_SHUTDOWNS,
  StandardBrowserSession,
  StopSemaphore,
} from '../../src/core/launch-pipeline.js'
import { BrowserDeckError } from '../../src/errors.js'
import { HttpAuthTunnelRegistry } from '../../src/network/http-auth-tunnel.js'
import { SocksTunnelManager } from '../../src/network/socks-tunnel.js'
import { ShutdownController } from '../../src/process/shutdown.js'

interface FakeBrowser {
  readonly id: string
  closed: boolean
}

interface FakePage {
  readonly id: string
}

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'browserdeck-pipeline-test-'))
  tempDirs.push(dir)
  return dir
}

function createFakeAdapter(
  overrides?: Partial<BrowserControlAdapter<FakeBrowser, FakePage>>,
): BrowserControlAdapter<FakeBrowser, FakePage> {
  return {
    name: 'fake-adapter',
    async launch(config: BrowserLaunchConfig) {
      return {
        browser: { id: config.profileId, closed: false },
        debugPort: config.debugPort,
      }
    },
    async acquirePage(browser: FakeBrowser) {
      return { id: `page-${browser.id}` }
    },
    async close(browser: FakeBrowser) {
      browser.closed = true
    },
    ...overrides,
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('StandardBrowserSession & LaunchPipeline', () => {
  it('throws INVALID_CONFIG on null or invalid launchOptions before allocating resources', async () => {
    const dir = await createTempDir()
    const deck = createBrowserDeck({ lockDir: join(dir, 'locks') })
    const adapter = createFakeAdapter()

    expect(() =>
      deck.createSession(null as unknown as BrowserSessionConfig<FakeBrowser, FakePage>),
    ).toThrowError(BrowserDeckError)

    expect(() =>
      deck.createSession({
        launchOptions: null as unknown as BrowserSessionConfig<FakeBrowser, FakePage>['launchOptions'],
        adapter,
      }),
    ).toThrowError(BrowserDeckError)

    try {
      deck.createSession({
        launchOptions: {
          profileId: '   ',
          executablePath: '/usr/bin/chromium',
          userDataDir: join(dir, 'p1'),
        },
        adapter,
      })
      expect.unreachable('expected INVALID_CONFIG')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      expect((error as BrowserDeckError).code).toBe('INVALID_CONFIG')
    }

    expect(deck.tunnels.http.getActiveCount()).toBe(0)
    expect(deck.tunnels.socks.getActiveTunnelCount()).toBe(0)
    await deck.stopAll()
  })

  it('starts local tunnel BEFORE beforeMake/buildArgs when useLocalTunnel is enabled', async () => {
    const dir = await createTempDir()
    const httpTunnelRegistry = new HttpAuthTunnelRegistry()
    const socksTunnelManager = new SocksTunnelManager()
    const shutdown = new ShutdownController()
    const events: string[] = []
    let seenEffectiveInBeforeMake: LaunchStrategyContext['effectiveProxy']
    let seenEffectiveInBuildArgs: LaunchStrategyContext['effectiveProxy']
    let capturedLaunchArgs: readonly string[] = []

    const adapter = createFakeAdapter({
      async launch(config) {
        capturedLaunchArgs = config.args
        events.push('adapter.launch')
        return { browser: { id: config.profileId, closed: false }, debugPort: config.debugPort }
      },
    })

    const strategy: LaunchStrategy = {
      name: 'tunnel-aware',
      useLocalTunnel: true,
      async beforeMake(ctx) {
        events.push('strategy.beforeMake')
        seenEffectiveInBeforeMake = ctx.effectiveProxy
        expect(httpTunnelRegistry.has('prof-http')).toBe(true)
      },
      buildArgs(ctx) {
        events.push('strategy.buildArgs')
        seenEffectiveInBuildArgs = ctx.effectiveProxy
        return ['--custom-strategy-flag=1']
      },
    }

    const session = new StandardBrowserSession(
      {
        launchOptions: {
          profileId: 'prof-http',
          executablePath: '/usr/bin/chromium',
          userDataDir: join(dir, 'prof-http'),
          proxy: 'http://alice:topsecret@203.0.113.10:8080',
        },
        adapter,
        strategy,
      },
      {
        httpTunnelRegistry,
        socksTunnelManager,
        shutdown,
        lockDir: join(dir, 'locks'),
        allocatePort: async () => 19222,
      },
    )

    expect(JSON.stringify(session)).toBe('{}')

    try {
      const started = await session.start()
      expect(started.debugPort).toBe(19222)
      expect(events).toEqual(['strategy.beforeMake', 'strategy.buildArgs', 'adapter.launch'])
      expect(seenEffectiveInBeforeMake?.host).toBe('127.0.0.1')
      expect(seenEffectiveInBeforeMake?.port).toBeGreaterThan(0)
      expect(seenEffectiveInBuildArgs).toEqual(seenEffectiveInBeforeMake)
      expect(capturedLaunchArgs).toContain(
        `--proxy-server=http://127.0.0.1:${seenEffectiveInBuildArgs?.port}`,
      )
      expect(capturedLaunchArgs.join(' ')).not.toContain('topsecret')
      expect(httpTunnelRegistry.getActiveCount()).toBe(1)
    } finally {
      await session.stop()
      expect(httpTunnelRegistry.getActiveCount()).toBe(0)
    }
  })

  it('skips tunnel creation completely when strategy.useLocalTunnel is false', async () => {
    const dir = await createTempDir()
    const httpTunnelRegistry = new HttpAuthTunnelRegistry()
    const socksTunnelManager = new SocksTunnelManager()
    const shutdown = new ShutdownController()
    let seenEffective: LaunchStrategyContext['effectiveProxy']

    const strategy: LaunchStrategy = {
      name: 'direct-proxy',
      useLocalTunnel: false,
      buildArgs(ctx) {
        seenEffective = ctx.effectiveProxy
        return []
      },
    }

    const session = new StandardBrowserSession(
      {
        launchOptions: {
          profileId: 'prof-direct',
          executablePath: '/usr/bin/chromium',
          userDataDir: join(dir, 'prof-direct'),
          proxy: 'socks5://bob:secret@203.0.113.20:1080',
        },
        adapter: createFakeAdapter(),
        strategy,
      },
      {
        httpTunnelRegistry,
        socksTunnelManager,
        shutdown,
        lockDir: join(dir, 'locks'),
        allocatePort: async () => 19223,
      },
    )

    try {
      await session.start()
      expect(httpTunnelRegistry.getActiveCount()).toBe(0)
      expect(socksTunnelManager.getActiveTunnelCount()).toBe(0)
      expect(seenEffective).toEqual({
        protocol: 'socks5',
        host: '203.0.113.20',
        port: 1080,
        username: 'bob',
        password: 'secret',
      })
    } finally {
      await session.stop()
    }
  })

  it('preserves primary launch error and attaches details.cleanupErrors when rollback cleanup fails', async () => {
    const dir = await createTempDir()
    const httpTunnelRegistry = new HttpAuthTunnelRegistry()
    const socksTunnelManager = new SocksTunnelManager()
    const shutdown = new ShutdownController()

    const primaryError = new BrowserDeckError('PAGE_ACQUISITION_FAILED', 'No target page opened', {
      phase: 'page-acquire',
    })

    const adapter = createFakeAdapter({
      async acquirePage() {
        throw primaryError
      },
      async close() {
        throw new Error('close failed on http://alice:rawpass@203.0.113.10:8080')
      },
    })

    const session = new StandardBrowserSession(
      {
        launchOptions: {
          profileId: 'prof-fail',
          executablePath: '/usr/bin/chromium',
          userDataDir: join(dir, 'prof-fail'),
          proxy: 'http://alice:rawpass@203.0.113.10:8080',
        },
        adapter,
      },
      {
        httpTunnelRegistry,
        socksTunnelManager,
        shutdown,
        lockDir: join(dir, 'locks'),
        allocatePort: async () => 19224,
      },
    )

    try {
      await session.start()
      expect.unreachable('expected primary PAGE_ACQUISITION_FAILED error')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      const deckErr = error as BrowserDeckError
      expect(deckErr.code).toBe('PAGE_ACQUISITION_FAILED')
      expect(deckErr.message).toBe('No target page opened')
      expect(deckErr.stack).toBe(primaryError.stack)
      const cleanupErrors = deckErr.details?.['cleanupErrors'] as readonly string[] | undefined
      expect(Array.isArray(cleanupErrors)).toBe(true)
      expect(cleanupErrors?.length).toBeGreaterThanOrEqual(1)
      expect(cleanupErrors?.join(' ')).not.toContain('rawpass')
    }

    // Tunnel & state must be completely cleaned up despite adapter.close throwing.
    expect(session.isRunning).toBe(false)
    expect(httpTunnelRegistry.getActiveCount()).toBe(0)
  })

  it('serializes concurrent start() and stop() calls cleanly', async () => {
    const dir = await createTempDir()
    const httpTunnelRegistry = new HttpAuthTunnelRegistry()
    const socksTunnelManager = new SocksTunnelManager()
    const shutdown = new ShutdownController()

    let releaseLaunch: (() => void) | undefined
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve
    })
    const launchSpy = vi.fn(async (config: BrowserLaunchConfig) => {
      await launchGate
      return { browser: { id: config.profileId, closed: false }, debugPort: config.debugPort }
    })
    const closeSpy = vi.fn(async (browser: FakeBrowser) => {
      browser.closed = true
    })

    const session = new StandardBrowserSession(
      {
        launchOptions: {
          profileId: 'prof-serial',
          executablePath: '/usr/bin/chromium',
          userDataDir: join(dir, 'prof-serial'),
        },
        adapter: createFakeAdapter({ launch: launchSpy, close: closeSpy }),
      },
      {
        httpTunnelRegistry,
        socksTunnelManager,
        shutdown,
        lockDir: join(dir, 'locks'),
        allocatePort: async () => 19225,
      },
    )

    const startA = session.start()
    const startB = session.start()
    const stopA = session.stop()
    const stopB = session.stop()

    releaseLaunch?.()

    const [resA, resB] = await Promise.all([startA, startB])
    expect(resA.browser).toBe(resB.browser)
    expect(launchSpy).toHaveBeenCalledTimes(1)

    await Promise.all([stopA, stopB])
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(session.isRunning).toBe(false)
  })

  it('caps concurrent session stops at MAX_CONCURRENT_SHUTDOWNS (3) via FIFO semaphore', async () => {
    expect(MAX_CONCURRENT_SHUTDOWNS).toBe(3)
    const dir = await createTempDir()
    const httpTunnelRegistry = new HttpAuthTunnelRegistry()
    const socksTunnelManager = new SocksTunnelManager()
    const shutdown = new ShutdownController()
    const semaphore = new StopSemaphore(MAX_CONCURRENT_SHUTDOWNS)

    let activeStops = 0
    let peakStops = 0
    const stopOrder: string[] = []

    const sessions = await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const profileId = `prof-sem-${idx}`
        const session = new StandardBrowserSession(
          {
            launchOptions: {
              profileId,
              executablePath: '/usr/bin/chromium',
              userDataDir: join(dir, profileId),
            },
            adapter: createFakeAdapter({
              async close(browser) {
                activeStops += 1
                peakStops = Math.max(peakStops, activeStops)
                stopOrder.push(browser.id)
                await new Promise((resolve) => setTimeout(resolve, 25))
                activeStops -= 1
                browser.closed = true
              },
            }),
          },
          {
            httpTunnelRegistry,
            socksTunnelManager,
            shutdown,
            lockDir: join(dir, 'locks'),
            allocatePort: async () => 19300 + idx,
            stopSemaphore: semaphore,
          },
        )
        await session.start()
        return session
      }),
    )

    await Promise.all(sessions.map((s) => s.stop()))

    expect(peakStops).toBe(3)
    expect(stopOrder).toEqual([
      'prof-sem-0',
      'prof-sem-1',
      'prof-sem-2',
      'prof-sem-3',
      'prof-sem-4',
      'prof-sem-5',
    ])
  })

  it('tears down all tunnels on deck.stopAll() and deck.shutdown.initiate()', async () => {
    const dir = await createTempDir()
    const deck = createBrowserDeck({ lockDir: join(dir, 'locks') })

    await deck.launch({
      launchOptions: {
        profileId: 'deck-p1',
        executablePath: '/usr/bin/chromium',
        userDataDir: join(dir, 'deck-p1'),
        proxy: 'http://alice:secret@203.0.113.10:8080',
        debugPort: 19401,
      },
      adapter: createFakeAdapter(),
    })
    await deck.launch({
      launchOptions: {
        profileId: 'deck-p2',
        executablePath: '/usr/bin/chromium',
        userDataDir: join(dir, 'deck-p2'),
        proxy: 'socks5://bob:secret@203.0.113.20:1080',
        debugPort: 19402,
      },
      adapter: createFakeAdapter(),
    })

    expect(deck.tunnels.http.getActiveCount()).toBe(1)
    expect(deck.tunnels.socks.getActiveTunnelCount()).toBe(1)

    await deck.stopAll()
    expect(deck.tunnels.http.getActiveCount()).toBe(0)
    expect(deck.tunnels.socks.getActiveTunnelCount()).toBe(0)

    // Verify Fix #5: direct deck.shutdown.initiate() tears down tunnels too.
    await deck.tunnels.http.acquire('manual-http', {
      upstream: { protocol: 'http', host: '203.0.113.10', port: 8080, username: 'u', password: 'p' },
    })
    await deck.tunnels.socks.startTunnel('manual-socks', {
      protocol: 'socks5',
      host: '203.0.113.20',
      port: 1080,
      username: 'u',
      password: 'p',
    })
    expect(deck.tunnels.http.getActiveCount()).toBe(1)
    expect(deck.tunnels.socks.getActiveTunnelCount()).toBe(1)

    const shutdownErrors = await deck.shutdown.initiate()
    expect(shutdownErrors).toEqual([])
    expect(deck.tunnels.http.getActiveCount()).toBe(0)
    expect(deck.tunnels.socks.getActiveTunnelCount()).toBe(0)
  })
})
