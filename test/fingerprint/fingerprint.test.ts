import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  LaunchStrategyContext,
  Logger,
  ProfileRecord,
  ProfileStore,
  RemoteProfilePayload,
  RemoteProfileSyncAdapter,
} from '../../src/contracts/index.js'
import { isBrowserDeckError } from '../../src/errors.js'
import type { BrowserDeckError } from '../../src/errors.js'
import {
  ExtendedParamsStrategy,
  FINGERPRINT_CATALOG,
  RemoteSyncStrategy,
  generateFingerprintProfile,
} from '../../src/fingerprint/index.js'
import type { FingerprintOs } from '../../src/fingerprint/index.js'
import { ExitIpResolver } from '../../src/network/exit-ip.js'
import type { ExitIpFetcher } from '../../src/network/exit-ip.js'

const createdTempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'browserdeck-fp-test-'))
  createdTempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

interface SpyLogger extends Logger {
  readonly records: Array<{
    readonly level: 'debug' | 'info' | 'warn' | 'error'
    readonly message: string
    readonly context?: Readonly<Record<string, unknown>> | undefined
  }>
}

function createSpyLogger(): SpyLogger {
  const records: SpyLogger['records'] = []
  return {
    records,
    debug: vi.fn((message: string, context?: Readonly<Record<string, unknown>>) => {
      records.push({ level: 'debug', message, context })
    }),
    info: vi.fn((message: string, context?: Readonly<Record<string, unknown>>) => {
      records.push({ level: 'info', message, context })
    }),
    warn: vi.fn((message: string, context?: Readonly<Record<string, unknown>>) => {
      records.push({ level: 'warn', message, context })
    }),
    error: vi.fn((message: string, context?: Readonly<Record<string, unknown>>) => {
      records.push({ level: 'error', message, context })
    }),
  }
}

function assertNoSecretsInLogs(logger: SpyLogger, secrets: readonly string[]): void {
  const serialized = JSON.stringify(logger.records)
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret)
  }
}

function createLaunchContext(
  userDataDir: string,
  overrides: Partial<LaunchStrategyContext> & {
    readonly profileId?: string
    readonly proxy?: LaunchStrategyContext['launchOptions']['proxy']
    readonly timezone?: string
    readonly locale?: string
  } = {},
): LaunchStrategyContext {
  const logger = overrides.logger ?? createSpyLogger()
  return {
    launchOptions: {
      profileId: overrides.profileId ?? 'profile-alpha',
      engine: 'chromium',
      executablePath: '/usr/bin/chromium',
      userDataDir,
      ...(overrides.proxy !== undefined ? { proxy: overrides.proxy } : {}),
      ...(overrides.timezone !== undefined ? { timezone: overrides.timezone } : {}),
      ...(overrides.locale !== undefined ? { locale: overrides.locale } : {}),
    },
    debugPort: overrides.debugPort ?? 9222,
    ...(overrides.upstreamProxy !== undefined ? { upstreamProxy: overrides.upstreamProxy } : {}),
    ...(overrides.effectiveProxy !== undefined ? { effectiveProxy: overrides.effectiveProxy } : {}),
    ...(overrides.windowRect !== undefined ? { windowRect: overrides.windowRect } : {}),
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
    logger,
  }
}

async function expectErrorCode(
  promise: Promise<unknown>,
  code: BrowserDeckError['code'],
): Promise<BrowserDeckError> {
  let caught: unknown
  try {
    await promise
  } catch (error: unknown) {
    caught = error
  }
  expect(isBrowserDeckError(caught)).toBe(true)
  const err = caught as BrowserDeckError
  expect(err.code).toBe(code)
  return err
}

function createMemoryProfileStore(initial: readonly ProfileRecord[] = []): ProfileStore {
  const map = new Map<string, ProfileRecord>(initial.map((item) => [item.id, item]))
  return {
    get: vi.fn(async (profileId: string) => map.get(profileId)),
    upsert: vi.fn(async (record: ProfileRecord) => {
      map.set(record.id, record)
      return record
    }),
    list: vi.fn(async () => Array.from(map.values())),
    delete: vi.fn(async (profileId: string) => map.delete(profileId)),
  }
}

describe('FINGERPRINT_CATALOG (OS-clean integrity)', () => {
  it('enforces strict OS segregation for win, mac, and linux catalogs with zero cross-OS GPUs', () => {
    const winCatalog = FINGERPRINT_CATALOG.win
    expect(winCatalog.os).toBe('win')
    expect(winCatalog.platform).toBe('Win32')
    expect(winCatalog.userAgents.length).toBeGreaterThanOrEqual(3)
    expect(winCatalog.webglProfiles.length).toBeGreaterThanOrEqual(3)
    expect(winCatalog.screens.length).toBeGreaterThanOrEqual(3)

    for (const ua of winCatalog.userAgents) {
      expect(ua).toContain('Windows NT 10.0; Win64; x64')
      expect(ua).not.toMatch(/Macintosh|Mac OS X|Linux|Android/i)
    }
    for (const gpu of winCatalog.webglProfiles) {
      expect(gpu.os).toBe('win')
      expect(gpu.renderer).toMatch(/Direct3D11|D3D11/)
      expect(gpu.vendor).not.toMatch(/Apple|Mesa|Linux|Adreno|Mali|PowerVR/i)
      expect(gpu.renderer).not.toMatch(
        /Apple|Metal|Mesa|Linux|OpenGL|Vulkan|Adreno|Mali|PowerVR|radeonsi/i,
      )
    }

    const macCatalog = FINGERPRINT_CATALOG.mac
    expect(macCatalog.os).toBe('mac')
    expect(macCatalog.platform).toBe('MacIntel')
    expect(macCatalog.userAgents.length).toBeGreaterThanOrEqual(3)
    expect(macCatalog.webglProfiles.length).toBeGreaterThanOrEqual(3)
    expect(macCatalog.screens.length).toBeGreaterThanOrEqual(3)

    for (const ua of macCatalog.userAgents) {
      expect(ua).toContain('Macintosh; Intel Mac OS X 10_15_7')
      expect(ua).not.toMatch(/Windows NT|Win64|Linux|Android/i)
    }
    for (const gpu of macCatalog.webglProfiles) {
      expect(gpu.os).toBe('mac')
      expect(gpu.renderer).toMatch(/Metal/i)
      expect(gpu.renderer).not.toMatch(
        /Direct3D11|D3D11|Direct3D9|Mesa|Linux|OpenGL|Vulkan|Adreno|Mali|PowerVR|radeonsi/i,
      )
    }

    const linuxCatalog = FINGERPRINT_CATALOG.linux
    expect(linuxCatalog.os).toBe('linux')
    expect(linuxCatalog.platform).toBe('Linux x86_64')
    expect(linuxCatalog.userAgents.length).toBeGreaterThanOrEqual(3)
    expect(linuxCatalog.webglProfiles.length).toBeGreaterThanOrEqual(3)
    expect(linuxCatalog.screens.length).toBeGreaterThanOrEqual(3)

    for (const ua of linuxCatalog.userAgents) {
      expect(ua).toContain('X11; Linux x86_64')
      expect(ua).not.toMatch(/Windows NT|Win64|Macintosh|Mac OS X|Android/i)
    }
    for (const gpu of linuxCatalog.webglProfiles) {
      expect(gpu.os).toBe('linux')
      expect(gpu.renderer).toMatch(/OpenGL|Vulkan|Mesa/i)
      expect(gpu.vendor).not.toMatch(/Apple/i)
      expect(gpu.renderer).not.toMatch(/Direct3D11|D3D11|Direct3D9|Apple|Metal|Adreno|Mali|PowerVR/i)
    }

    const osKeys: readonly FingerprintOs[] = ['win', 'mac', 'linux']
    for (const osKey of osKeys) {
      const cat = FINGERPRINT_CATALOG[osKey]
      for (const screen of cat.screens) {
        expect(screen.width).toBeGreaterThan(0)
        expect(screen.height).toBeGreaterThan(0)
        expect(screen.availWidth).toBeLessThanOrEqual(screen.width)
        expect(screen.availHeight).toBeLessThanOrEqual(screen.height)
        expect(screen.colorDepth).toBeGreaterThanOrEqual(24)
        expect(screen.pixelRatio).toBeGreaterThan(0)
      }
      expect(cat.hardwareConcurrencyOptions.every((v) => Number.isInteger(v) && v > 0)).toBe(true)
      expect(cat.deviceMemoryOptions.every((v) => Number.isInteger(v) && v > 0)).toBe(true)
    }
  })
})

describe('generateFingerprintProfile', () => {
  it('produces identical OS-consistent profiles for identical seed + os', () => {
    const osList: readonly FingerprintOs[] = ['win', 'mac', 'linux']
    for (const os of osList) {
      const first = generateFingerprintProfile({
        os,
        seed: 'deterministic-seed-42',
        timezone: 'America/New_York',
        locale: 'en-US',
      })
      const second = generateFingerprintProfile({
        os,
        seed: 'deterministic-seed-42',
        timezone: 'America/New_York',
        locale: 'en-US',
      })

      expect(first).toEqual(second)
      expect(first.os).toBe(os)
      expect(first.platform).toBe(FINGERPRINT_CATALOG[os].platform)
      expect(FINGERPRINT_CATALOG[os].userAgents).toContain(first.userAgent)
      expect(FINGERPRINT_CATALOG[os].webglProfiles).toContainEqual(first.webgl)
      expect(FINGERPRINT_CATALOG[os].screens).toContainEqual(first.screen)
      expect(FINGERPRINT_CATALOG[os].hardwareConcurrencyOptions).toContain(
        first.hardwareConcurrency,
      )
      expect(FINGERPRINT_CATALOG[os].deviceMemoryOptions).toContain(first.deviceMemory)
      expect(first.timezone).toBe('America/New_York')
      expect(first.locale).toBe('en-US')
    }

    const diffSeed = generateFingerprintProfile({ os: 'win', seed: 'different-seed-99' })
    const baseSeed = generateFingerprintProfile({ os: 'win', seed: 'deterministic-seed-42' })
    expect(diffSeed.machineId).not.toBe(baseSeed.machineId)
    expect(diffSeed.macAddress).not.toBe(baseSeed.macAddress)
  })

  it('generates valid locally-administered unicast MAC, UUID machineId, bounded noise, and unique unseeded values', () => {
    const profileA = generateFingerprintProfile({ os: 'win' })
    const profileB = generateFingerprintProfile({ os: 'win' })

    expect(profileA.macAddress).toMatch(/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/)
    expect(profileB.macAddress).toMatch(/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/)
    const firstOctetA = Number.parseInt(profileA.macAddress.slice(0, 2), 16)
    expect(firstOctetA & 0x03).toBe(0x02) // locally administered (bit 1 = 1) and unicast (bit 0 = 0)

    const uuidV4Pattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    expect(profileA.machineId).toMatch(uuidV4Pattern)
    expect(profileB.machineId).toMatch(uuidV4Pattern)
    expect(profileA.machineId).not.toBe(profileB.machineId)
    expect(profileA.macAddress).not.toBe(profileB.macAddress)

    for (const value of [
      profileA.noise.canvas,
      profileA.noise.audio,
      profileA.noise.clientRects,
    ]) {
      expect(Number.isFinite(value)).toBe(true)
      expect(value).toBeGreaterThan(0)
      expect(value).toBeLessThan(1)
    }

    expect(profileA.mediaDevices.audioInputs).toBeGreaterThanOrEqual(1)
    expect(profileA.mediaDevices.audioOutputs).toBeGreaterThanOrEqual(1)
    expect(profileA.mediaDevices.videoInputs).toBeGreaterThanOrEqual(1)
  })
})

describe('ExtendedParamsStrategy', () => {
  it('encapsulates all state in ES private fields and defaults useLocalTunnel to true', () => {
    const strategy = new ExtendedParamsStrategy()
    expect(strategy.name).toBe('extended-params')
    expect(strategy.useLocalTunnel).toBe(true)
    expect(JSON.stringify(strategy)).toBe('{}')
    expect(Object.keys(strategy)).toEqual([])
  })

  it('persists config files atomically and emits base64 --extended-parameters and local tunnel --proxy-server without credentials', async () => {
    const userDataDir = await createTempDir()
    const logger = createSpyLogger()
    const strategy = new ExtendedParamsStrategy({
      useLocalTunnel: true,
      os: 'win',
      seed: 'ext-seed-1',
      logger,
    })

    const ctx = createLaunchContext(userDataDir, {
      profileId: 'prof-tunnel-1',
      proxy: 'http://alice:SuperSecret99@proxy.example.com:8080',
      upstreamProxy: {
        protocol: 'http',
        host: 'proxy.example.com',
        port: 8080,
        username: 'alice',
        password: 'SuperSecret99',
      },
      effectiveProxy: {
        protocol: 'http',
        host: '127.0.0.1',
        port: 41234,
      },
      timezone: 'Europe/London',
      locale: 'en-GB',
      logger,
    })

    await strategy.beforeMake(ctx)

    const configDir = join(userDataDir, 'fingerprint-config')
    const files = await readdir(configDir)
    expect(files).toContain('profile-fingerprint.json')
    expect(files).toContain('webgl.json')
    expect(files).toContain('runtime-config.json')
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false)

    const webglJson = JSON.parse(await readFile(join(configDir, 'webgl.json'), 'utf8')) as Record<
      string,
      unknown
    >
    expect(String(webglJson['UNMASKED_RENDERER_WEBGL'])).toMatch(/Direct3D11|D3D11/)

    const runtimeJson = await readFile(join(configDir, 'runtime-config.json'), 'utf8')
    expect(runtimeJson).not.toContain('SuperSecret99')
    expect(runtimeJson).not.toContain('alice')
    expect(runtimeJson).toContain('127.0.0.1')

    const args = await strategy.buildArgs(ctx)
    expect(args).toContain('--proxy-server=http://127.0.0.1:41234')

    const extArg = args.find((arg) => arg.startsWith('--extended-parameters='))
    expect(extArg).toBeDefined()
    const encoded = (extArg ?? '').slice('--extended-parameters='.length)
    const decodedStr = Buffer.from(encoded, 'base64').toString('utf8')
    const decoded = JSON.parse(decodedStr) as Record<string, unknown>

    expect(decoded['profileId']).toBe('prof-tunnel-1')
    expect(decoded['os']).toBe('win')
    expect(decoded['platform']).toBe('Win32')
    expect(decoded['timezone']).toBe('Europe/London')
    expect(decoded['locale']).toBe('en-GB')
    expect(args.join(' ')).not.toContain('SuperSecret99')
    expect(args.join(' ')).not.toContain('alice')
    expect(decodedStr).not.toContain('SuperSecret99')
    expect(decodedStr).not.toContain('alice')
    assertNoSecretsInLogs(logger, ['SuperSecret99', 'alice'])

    // Second launch reloads persisted profile-fingerprint.json cleanly
    const persistedBefore = await readFile(join(configDir, 'profile-fingerprint.json'), 'utf8')
    const strategyReload = new ExtendedParamsStrategy({ os: 'win' })
    await strategyReload.beforeMake(ctx)
    const persistedAfter = await readFile(join(configDir, 'profile-fingerprint.json'), 'utf8')
    expect(persistedAfter).toBe(persistedBefore)
  })

  it('respects useLocalTunnel: false and emits upstream proxy host:port with zero credentials in argv or logs', async () => {
    const userDataDir = await createTempDir()
    const logger = createSpyLogger()
    const strategy = new ExtendedParamsStrategy({
      useLocalTunnel: false,
      os: 'mac',
      seed: 'ext-direct-1',
      logger,
    })

    expect(strategy.useLocalTunnel).toBe(false)

    const ctx = createLaunchContext(userDataDir, {
      profileId: 'prof-direct-1',
      upstreamProxy: {
        protocol: 'socks5h',
        host: 'proxy.example.com',
        port: 1080,
        username: 'alice',
        password: 'SuperSecret99',
      },
      effectiveProxy: {
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 55555,
      },
      logger,
    })

    await strategy.beforeMake(ctx)
    const args = await strategy.buildArgs(ctx)

    expect(args).toContain('--proxy-server=socks5://proxy.example.com:1080')
    expect(args).not.toContain('--proxy-server=socks5://127.0.0.1:55555')
    expect(args.join(' ')).not.toContain('SuperSecret99')
    expect(args.join(' ')).not.toContain('alice')

    const extArg = args.find((arg) => arg.startsWith('--extended-parameters='))
    const decodedStr = Buffer.from(
      (extArg ?? '').slice('--extended-parameters='.length),
      'base64',
    ).toString('utf8')
    expect(decodedStr).not.toContain('SuperSecret99')
    expect(decodedStr).not.toContain('alice')
    assertNoSecretsInLogs(logger, ['SuperSecret99', 'alice'])
  })

  it('integrates optional ExitIpResolver to enrich exitIp and timezone in runtime config', async () => {
    const userDataDir = await createTempDir()
    const fetcher = vi.fn<ExitIpFetcher>(async (url) => {
      if (url.includes('geo.example.com')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ip: '93.184.216.34',
              country: 'United States',
              timezone: 'America/Chicago',
            }),
        }
      }
      return { ok: true, status: 200, text: async () => '93.184.216.34' }
    })

    const exitIpResolver = new ExitIpResolver({
      endpoints: ['https://ip.example.com/ip'],
      geoEndpoints: ['https://geo.example.com/{ip}'],
      fetcher,
      dnsLookup: vi.fn(async () => ['93.184.216.34']),
    })

    const strategy = new ExtendedParamsStrategy({
      os: 'linux',
      seed: 'ext-geo-1',
      exitIpResolver,
    })

    const ctx = createLaunchContext(userDataDir, { profileId: 'prof-geo' })
    await strategy.beforeMake(ctx)
    const args = await strategy.buildArgs(ctx)
    const extArg = args.find((arg) => arg.startsWith('--extended-parameters='))
    const decoded = JSON.parse(
      Buffer.from((extArg ?? '').slice('--extended-parameters='.length), 'base64').toString('utf8'),
    ) as Record<string, unknown>

    expect(decoded['exitIp']).toBe('93.184.216.34')
    expect(decoded['timezone']).toBe('America/Chicago')
  })

  it('supports socks5 local tunnel and rejects mismatched cross-OS explicit fingerprint profiles', async () => {
    const userDataDir = await createTempDir()
    const strategy = new ExtendedParamsStrategy({ useLocalTunnel: true, os: 'win', seed: 'socks-1' })
    const ctx = createLaunchContext(userDataDir, {
      profileId: 'prof-socks',
      upstreamProxy: {
        protocol: 'socks5h',
        host: 'proxy.example.com',
        port: 1080,
        username: 'alice',
        password: 'SuperSecret99',
      },
      effectiveProxy: {
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 44444,
      },
    })

    await strategy.beforeMake(ctx)
    const args = await strategy.buildArgs(ctx)
    expect(args).toContain('--proxy-server=socks5://127.0.0.1:44444')
    expect(args.join(' ')).not.toContain('SuperSecret99')

    const macProfile = generateFingerprintProfile({ os: 'mac', seed: 'bad-mix' })
    const mismatched = {
      ...macProfile,
      os: 'win' as const,
      platform: 'Win32' as const,
    }
    expect(() => new ExtendedParamsStrategy({ fingerprint: mismatched })).toThrow()
  })

  it('evicts cached per-profile prepared state in afterStop(ctx) without affecting other profiles', async () => {
    const dirA = await createTempDir()
    const dirB = await createTempDir()
    const exitIpResolver = new ExitIpResolver({
      endpoints: ['https://ip.example.com/ip'],
      geoEndpoints: ['https://geo.example.com/{ip}'],
      fetcher: vi.fn<ExitIpFetcher>(async (url) => {
        if (url.includes('geo.example.com')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ip: '93.184.216.34', timezone: 'America/Chicago' }),
          }
        }
        return { ok: true, status: 200, text: async () => '93.184.216.34' }
      }),
      dnsLookup: vi.fn(async () => ['93.184.216.34']),
    })

    const strategy = new ExtendedParamsStrategy({ os: 'linux', seed: 'evict-seed', exitIpResolver })
    const ctxA = createLaunchContext(dirA, { profileId: 'prof-evict-a' })
    const ctxB = createLaunchContext(dirB, { profileId: 'prof-evict-b' })

    await strategy.beforeMake(ctxA)
    await strategy.beforeMake(ctxB)

    const decodeExt = (args: readonly string[]): Record<string, unknown> => {
      const arg = args.find((a) => a.startsWith('--extended-parameters=')) ?? ''
      return JSON.parse(
        Buffer.from(arg.slice('--extended-parameters='.length), 'base64').toString('utf8'),
      ) as Record<string, unknown>
    }

    expect(decodeExt(strategy.buildArgs(ctxA))['exitIp']).toBe('93.184.216.34')
    expect(decodeExt(strategy.buildArgs(ctxB))['exitIp']).toBe('93.184.216.34')

    expect(typeof strategy.afterStop).toBe('function')
    await strategy.afterStop(ctxA)

    // Profile A's prepared entry is evicted; Profile B's remains intact
    expect(decodeExt(strategy.buildArgs(ctxA))['exitIp']).toBeUndefined()
    expect(decodeExt(strategy.buildArgs(ctxB))['exitIp']).toBe('93.184.216.34')
  })

  it('forwards upstreamProxy to ExitIpResolver and never leaks host direct IP into proxied profiles', async () => {
    const dir = await createTempDir()
    const upstreamProxy = {
      protocol: 'http' as const,
      host: 'proxy.example.com',
      port: 8080,
      username: 'alice',
      password: 'secret-value',
    }
    const resolveExitIp = vi.fn(async () => '198.51.100.42')
    const lookupGeo = vi.fn(async (ip: string) => ({ ip, timezone: 'Europe/Berlin' }))
    const customStrategy = new ExtendedParamsStrategy({
      os: 'win',
      seed: 'proxy-geo-check',
      exitIpResolver: { resolveExitIp, lookupGeo },
    })

    const ctx = createLaunchContext(dir, {
      profileId: 'proxied-geo-1',
      upstreamProxy,
      effectiveProxy: { protocol: 'http', host: '127.0.0.1', port: 43210 },
    })
    await customStrategy.beforeMake(ctx)

    expect(resolveExitIp).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheKey: 'proxied-geo-1',
        proxy: upstreamProxy,
      }),
    )

    // With a default direct-host ExitIpResolver (no custom proxy-aware fetcher), it must NOT query host IP
    const dirDirect = await createTempDir()
    const logger = createSpyLogger()
    const defaultResolver = new ExitIpResolver()
    const guardedStrategy = new ExtendedParamsStrategy({
      os: 'win',
      seed: 'proxy-geo-guard',
      exitIpResolver: defaultResolver,
      logger,
    })
    const ctx2 = createLaunchContext(dirDirect, {
      profileId: 'proxied-geo-2',
      upstreamProxy,
      effectiveProxy: { protocol: 'http', host: '127.0.0.1', port: 43211 },
      logger,
    })
    await guardedStrategy.beforeMake(ctx2)
    const runtimeConfig = JSON.parse(
      await readFile(join(dirDirect, 'fingerprint-config', 'runtime-config.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(runtimeConfig['exitIp']).toBeUndefined()
    expect(logger.warn).toHaveBeenCalled()
  })
})

describe('RemoteSyncStrategy', () => {
  it('encapsulates state in ES private fields and defaults useLocalTunnel to true', () => {
    const adapter: RemoteProfileSyncAdapter = {
      fetchProfile: vi.fn(async () => null),
      createProfile: vi.fn(async (payload) => payload),
      updateProfile: vi.fn(async (payload) => payload),
    }
    const strategy = new RemoteSyncStrategy({ remoteAdapter: adapter })
    expect(strategy.name).toBe('remote-sync')
    expect(strategy.useLocalTunnel).toBe(true)
    expect(JSON.stringify(strategy)).toBe('{}')
    expect(Object.keys(strategy)).toEqual([])
  })

  it('deduplicates concurrent syncProfile calls per profileId to a single fetchProfile call', async () => {
    const userDataDir = await createTempDir()
    let releaseFetch: ((payload: RemoteProfilePayload) => void) | undefined
    const fetchProfile = vi.fn(
      () =>
        new Promise<RemoteProfilePayload | null>((resolve) => {
          releaseFetch = resolve
        }),
    )
    const adapter: RemoteProfileSyncAdapter = {
      fetchProfile,
      createProfile: vi.fn(async (payload) => payload),
      updateProfile: vi.fn(async (payload) => payload),
    }

    const strategy = new RemoteSyncStrategy({ remoteAdapter: adapter })
    const ctx = createLaunchContext(userDataDir, { profileId: 'dedupe-1' })

    const p1 = strategy.syncProfile('dedupe-1', ctx)
    const p2 = strategy.syncProfile('dedupe-1', ctx)
    const p3 = strategy.syncProfile('dedupe-1', ctx)

    expect(fetchProfile).toHaveBeenCalledTimes(1)
    releaseFetch?.({ profileId: 'dedupe-1', version: 2, metadata: { tag: 'ok' } })

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toEqual(r2)
    expect(r2).toEqual(r3)
    expect(r1.version).toBe(2)
    expect(fetchProfile).toHaveBeenCalledTimes(1)
  })

  it('enforces 30s failure backoff, falling back when available and retrying after backoff expires', async () => {
    const userDataDir = await createTempDir()
    let clock = 100_000
    let shouldFail = true

    const fetchProfile = vi.fn(async (profileId: string): Promise<RemoteProfilePayload | null> => {
      if (shouldFail) {
        throw new Error('Remote gateway 503')
      }
      return { profileId, version: 4, metadata: { source: 'fresh-remote' } }
    })
    const adapter: RemoteProfileSyncAdapter = {
      fetchProfile,
      createProfile: vi.fn(async (payload) => payload),
      updateProfile: vi.fn(async (payload) => payload),
    }

    const strategy = new RemoteSyncStrategy({
      remoteAdapter: adapter,
      now: () => clock,
    })
    const ctx = createLaunchContext(userDataDir, { profileId: 'backoff-no-fallback' })

    // No fallback: first failure throws REMOTE_SYNC_FAILED and arms 30s backoff
    await expectErrorCode(strategy.syncProfile('backoff-no-fallback', ctx), 'REMOTE_SYNC_FAILED')
    expect(fetchProfile).toHaveBeenCalledTimes(1)

    // Immediate retry within 30s skips remote completely
    clock += 10_000
    await expectErrorCode(strategy.syncProfile('backoff-no-fallback', ctx), 'REMOTE_SYNC_FAILED')
    expect(fetchProfile).toHaveBeenCalledTimes(1)

    // Still inside 30s window at +29_999ms total
    clock += 19_999
    await expectErrorCode(strategy.syncProfile('backoff-no-fallback', ctx), 'REMOTE_SYNC_FAILED')
    expect(fetchProfile).toHaveBeenCalledTimes(1)

    // Past 30s window: hits remote again and succeeds
    shouldFail = false
    clock += 2
    const recovered = await strategy.syncProfile('backoff-no-fallback', ctx)
    expect(fetchProfile).toHaveBeenCalledTimes(2)
    expect(recovered.version).toBe(4)

    // Now local folder has authoritative backup; a subsequent remote failure falls back gracefully
    shouldFail = true
    const fallback1 = await strategy.syncProfile('backoff-no-fallback', ctx)
    expect(fetchProfile).toHaveBeenCalledTimes(3)
    expect(fallback1.version).toBe(4)

    // Immediate retry during backoff skips remote and still serves local fallback
    clock += 5_000
    const fallback2 = await strategy.syncProfile('backoff-no-fallback', ctx)
    expect(fetchProfile).toHaveBeenCalledTimes(3)
    expect(fallback2.version).toBe(4)
  })

  it('recreates profile via createProfile and retries at most once on null or 404 errors', async () => {
    const userDataDir = await createTempDir()
    const remoteDb = new Map<string, RemoteProfilePayload>()

    const fetchProfile = vi.fn(async (profileId: string): Promise<RemoteProfilePayload | null> => {
      return remoteDb.get(profileId) ?? null
    })
    const createProfile = vi.fn(
      async (payload: RemoteProfilePayload): Promise<RemoteProfilePayload> => {
        remoteDb.set(payload.profileId, payload)
        return payload
      },
    )
    const adapter: RemoteProfileSyncAdapter = {
      fetchProfile,
      createProfile,
      updateProfile: vi.fn(async (payload) => payload),
    }

    const strategy = new RemoteSyncStrategy({
      remoteAdapter: adapter,
      targetVersion: 2,
    })
    const ctx = createLaunchContext(userDataDir, { profileId: 'missing-null' })

    const created = await strategy.syncProfile('missing-null', ctx)
    expect(created.profileId).toBe('missing-null')
    expect(created.version).toBe(2)
    expect(createProfile).toHaveBeenCalledTimes(1)
    expect(fetchProfile).toHaveBeenCalledTimes(2)

    // 404 error thrown on first fetch -> recreate + 1 retry
    let first404 = true
    const fetch404 = vi.fn(async (profileId: string): Promise<RemoteProfilePayload | null> => {
      if (first404) {
        first404 = false
        const err = Object.assign(new Error('Profile not found'), { status: 404 })
        throw err
      }
      return { profileId, version: 2 }
    })
    const create404 = vi.fn(async (payload: RemoteProfilePayload) => payload)
    const strategy404 = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: fetch404,
        createProfile: create404,
        updateProfile: vi.fn(async (payload) => payload),
      },
      targetVersion: 2,
    })
    const ctx404 = createLaunchContext(await createTempDir(), { profileId: 'missing-404' })
    const recovered404 = await strategy404.syncProfile('missing-404', ctx404)
    expect(recovered404.profileId).toBe('missing-404')
    expect(create404).toHaveBeenCalledTimes(1)
    expect(fetch404).toHaveBeenCalledTimes(2)

    // Persistent null stops after 1 recreate + 1 retry (no infinite loop)
    const persistentFetch = vi.fn(async (): Promise<RemoteProfilePayload | null> => null)
    const persistentCreate = vi.fn(async (payload: RemoteProfilePayload) => payload)
    const persistentStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: persistentFetch,
        createProfile: persistentCreate,
        updateProfile: vi.fn(async (payload) => payload),
      },
    })
    await expectErrorCode(
      persistentStrategy.syncProfile('always-missing'),
      'REMOTE_SYNC_FAILED',
    )
    expect(persistentCreate).toHaveBeenCalledTimes(1)
    expect(persistentFetch).toHaveBeenCalledTimes(2)
  })

  it('performs bidirectional version sync for both upgrade (v1 -> v3) and downgrade (v5 -> v3)', async () => {
    const upgradeFetch = vi.fn(
      async (profileId: string): Promise<RemoteProfilePayload> => ({
        profileId,
        version: 1,
        metadata: { tier: 'old' },
      }),
    )
    const upgradeUpdate = vi.fn(async (payload: RemoteProfilePayload) => payload)
    const upgradeStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: upgradeFetch,
        createProfile: vi.fn(async (p) => p),
        updateProfile: upgradeUpdate,
      },
      targetVersion: 3,
    })

    const upgraded = await upgradeStrategy.syncProfile('ver-up')
    expect(upgradeUpdate).toHaveBeenCalledTimes(1)
    expect(upgradeUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'ver-up', version: 3 }),
      undefined,
    )
    expect(upgraded.version).toBe(3)

    const downgradeFetch = vi.fn(
      async (profileId: string): Promise<RemoteProfilePayload> => ({
        profileId,
        version: 5,
        metadata: { tier: 'newer' },
      }),
    )
    const downgradeUpdate = vi.fn(async (payload: RemoteProfilePayload) => payload)
    const downgradeStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: downgradeFetch,
        createProfile: vi.fn(async (p) => p),
        updateProfile: downgradeUpdate,
      },
      targetVersion: 3,
    })

    const downgraded = await downgradeStrategy.syncProfile('ver-down')
    expect(downgradeUpdate).toHaveBeenCalledTimes(1)
    expect(downgradeUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'ver-down', version: 3 }),
      undefined,
    )
    expect(downgraded.version).toBe(3)

    // Already matching version does not invoke updateProfile
    const sameUpdate = vi.fn(async (payload: RemoteProfilePayload) => payload)
    const sameStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async (profileId) => ({ profileId, version: 3 })),
        createProfile: vi.fn(async (p) => p),
        updateProfile: sameUpdate,
      },
      targetVersion: 3,
    })
    const unchanged = await sameStrategy.syncProfile('ver-same')
    expect(unchanged.version).toBe(3)
    expect(sameUpdate).not.toHaveBeenCalled()
  })

  it('treats local folder as authoritative and keeps ProfileStore as backup', async () => {
    const userDataDir = await createTempDir()
    const store = createMemoryProfileStore([
      {
        id: 'auth-prof',
        engine: 'chromium',
        userDataDir,
        version: 1,
        metadata: { origin: 'store-backup' },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ])

    // Write newer local folder metadata directly
    await writeFile(
      join(userDataDir, 'remote-profile.json'),
      JSON.stringify({
        profileId: 'auth-prof',
        version: 7,
        metadata: { origin: 'local-folder' },
      }),
      'utf8',
    )

    const failingStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async () => {
          throw new Error('Remote offline')
        }),
        createProfile: vi.fn(async (p) => p),
        updateProfile: vi.fn(async (p) => p),
      },
      profileStore: store,
    })
    const ctx = createLaunchContext(userDataDir, { profileId: 'auth-prof' })

    // Local folder wins over ProfileStore backup
    const fromLocal = await failingStrategy.syncProfile('auth-prof', ctx)
    expect(fromLocal.version).toBe(7)
    expect(fromLocal.metadata?.['origin']).toBe('local-folder')

    // When local folder is absent, falls back to ProfileStore backup
    const emptyDir = await createTempDir()
    const storeFallbackCtx = createLaunchContext(emptyDir, { profileId: 'auth-prof' })
    const failingStrategy2 = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async () => {
          throw new Error('Remote offline')
        }),
        createProfile: vi.fn(async (p) => p),
        updateProfile: vi.fn(async (p) => p),
      },
      profileStore: store,
    })
    const fromStore = await failingStrategy2.syncProfile('auth-prof', storeFallbackCtx)
    expect(fromStore.version).toBe(1)
    expect(fromStore.metadata?.['origin']).toBe('store-backup')

    // Successful remote sync persists atomically to local folder AND upserts ProfileStore
    const syncDir = await createTempDir()
    const syncCtx = createLaunchContext(syncDir, { profileId: 'synced-prof' })
    const syncStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async () => ({
          profileId: 'synced-prof',
          version: 9,
          metadata: { role: 'remote' },
        })),
        createProfile: vi.fn(async (p) => p),
        updateProfile: vi.fn(async (p) => p),
      },
      profileStore: store,
    })
    await syncStrategy.beforeMake(syncCtx)
    const dirEntries = await readdir(syncDir)
    expect(dirEntries).toContain('remote-profile.json')
    expect(dirEntries.some((entry) => entry.endsWith('.tmp'))).toBe(false)
    expect(store.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'synced-prof', version: 9 }),
    )
  })

  it('redacts proxy credentials across all logs and never leaks secrets into argv', async () => {
    const userDataDir = await createTempDir()
    const logger = createSpyLogger()
    const secretProxy = 'http://alice:SuperSecret99@proxy.example.com:8080'

    const adapter: RemoteProfileSyncAdapter = {
      fetchProfile: vi.fn(async () => ({
        profileId: 'secret-prof',
        version: 1,
        proxy: secretProxy,
        fingerprint: {
          userAgent:
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
        },
      })),
      createProfile: vi.fn(async (p) => p),
      updateProfile: vi.fn(async (p) => p),
    }

    const strategy = new RemoteSyncStrategy({
      remoteAdapter: adapter,
      targetVersion: 2,
      useLocalTunnel: true,
      logger,
    })

    const ctx = createLaunchContext(userDataDir, {
      profileId: 'secret-prof',
      proxy: secretProxy,
      upstreamProxy: {
        protocol: 'http',
        host: 'proxy.example.com',
        port: 8080,
        username: 'alice',
        password: 'SuperSecret99',
      },
      effectiveProxy: {
        protocol: 'http',
        host: '127.0.0.1',
        port: 49999,
      },
      logger,
    })

    await strategy.beforeMake(ctx)
    const args = await strategy.buildArgs(ctx)

    expect(args).toContain('--proxy-server=http://127.0.0.1:49999')
    expect(args.join(' ')).not.toContain('SuperSecret99')
    expect(args.join(' ')).not.toContain('alice')

    const persisted = await readFile(join(userDataDir, 'remote-profile.json'), 'utf8')
    expect(persisted).not.toContain('SuperSecret99')
    expect(persisted).not.toContain('alice')
    assertNoSecretsInLogs(logger, ['SuperSecret99', 'alice'])

    // Even when the remote adapter throws an error containing raw credentials, logs stay redacted
    const errorLogger = createSpyLogger()
    const errorStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async () => {
          throw new Error(`Proxy dial failed via ${secretProxy}`)
        }),
        createProfile: vi.fn(async (p) => p),
        updateProfile: vi.fn(async (p) => p),
      },
      logger: errorLogger,
    })

    const err = await expectErrorCode(
      errorStrategy.syncProfile('secret-err-prof', createLaunchContext(await createTempDir(), {
        profileId: 'secret-err-prof',
        proxy: secretProxy,
        logger: errorLogger,
      })),
      'REMOTE_SYNC_FAILED',
    )
    expect(err.message).not.toContain('SuperSecret99')
    expect(err.message).not.toContain('alice')
    assertNoSecretsInLogs(errorLogger, ['SuperSecret99', 'alice'])

    // Malformed credentialed proxy string in remote payload never leaks into logs or disk
    const malformedLogger = createSpyLogger()
    const malformedDir = await createTempDir()
    const malformedStrategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async () => ({
          profileId: 'malformed-prof',
          version: 1,
          proxy: 'http://proxy.example.com:8080:alice:SuperSecret99',
        })),
        createProfile: vi.fn(async (p) => p),
        updateProfile: vi.fn(async (p) => p),
      },
      logger: malformedLogger,
    })
    await malformedStrategy.beforeMake(
      createLaunchContext(malformedDir, {
        profileId: 'malformed-prof',
        logger: malformedLogger,
      }),
    )
    assertNoSecretsInLogs(malformedLogger, ['SuperSecret99', 'alice'])
    const malformedPersisted = await readFile(join(malformedDir, 'remote-profile.json'), 'utf8')
    expect(malformedPersisted).not.toContain('SuperSecret99')
    expect(malformedPersisted).not.toContain('alice')
  })

  it('respects useLocalTunnel: false and survives ProfileStore backup upsert failures', async () => {
    const userDataDir = await createTempDir()
    const logger = createSpyLogger()
    const failingStore: ProfileStore = {
      get: vi.fn(async () => undefined),
      upsert: vi.fn(async () => {
        throw new Error('SQLite disk busy')
      }),
      list: vi.fn(async () => []),
      delete: vi.fn(async () => false),
    }

    const strategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async (profileId) => ({ profileId, version: 3 })),
        createProfile: vi.fn(async (p) => p),
        updateProfile: vi.fn(async (p) => p),
      },
      profileStore: failingStore,
      useLocalTunnel: false,
      logger,
    })

    expect(strategy.useLocalTunnel).toBe(false)

    const ctx = createLaunchContext(userDataDir, {
      profileId: 'direct-remote',
      upstreamProxy: {
        protocol: 'http',
        host: 'proxy.example.com',
        port: 8080,
        username: 'alice',
        password: 'SuperSecret99',
      },
      effectiveProxy: {
        protocol: 'http',
        host: '127.0.0.1',
        port: 48888,
      },
      logger,
    })

    await strategy.beforeMake(ctx)
    const args = await strategy.buildArgs(ctx)
    expect(args).toContain('--proxy-server=http://proxy.example.com:8080')
    expect(args).not.toContain('--proxy-server=http://127.0.0.1:48888')
    expect(args.join(' ')).not.toContain('SuperSecret99')
    expect(args.join(' ')).not.toContain('alice')

    // Local folder file was still written authoritatively despite ProfileStore backup error
    const persisted = JSON.parse(
      await readFile(join(userDataDir, 'remote-profile.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(persisted['version']).toBe(3)
    expect(logger.warn).toHaveBeenCalled()
    assertNoSecretsInLogs(logger, ['SuperSecret99', 'alice'])
  })

  it('evicts cached per-profile synced payload in afterStop(ctx) without affecting other profiles', async () => {
    const dirA = await createTempDir()
    const dirB = await createTempDir()
    const strategy = new RemoteSyncStrategy({
      remoteAdapter: {
        fetchProfile: vi.fn(async (profileId) => ({
          profileId,
          version: 1,
          fingerprint: { userAgent: `CustomAgent/${profileId}` },
        })),
        createProfile: vi.fn(async (p) => p),
        updateProfile: vi.fn(async (p) => p),
      },
    })

    const ctxA = createLaunchContext(dirA, { profileId: 'sync-evict-a' })
    const ctxB = createLaunchContext(dirB, { profileId: 'sync-evict-b' })

    await strategy.beforeMake(ctxA)
    await strategy.beforeMake(ctxB)
    expect(strategy.buildArgs(ctxA)).toContain('--user-agent=CustomAgent/sync-evict-a')
    expect(strategy.buildArgs(ctxB)).toContain('--user-agent=CustomAgent/sync-evict-b')

    expect(typeof strategy.afterStop).toBe('function')
    await strategy.afterStop(ctxA)

    expect(strategy.buildArgs(ctxA)).not.toContain('--user-agent=CustomAgent/sync-evict-a')
    expect(strategy.buildArgs(ctxB)).toContain('--user-agent=CustomAgent/sync-evict-b')
  })
})
