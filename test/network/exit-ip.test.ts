import { describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/contracts/logger.js'
import { isBrowserDeckError } from '../../src/errors.js'
import type { BrowserDeckError } from '../../src/errors.js'
import { ExitIpResolver, isPrivateOrReservedIp } from '../../src/network/exit-ip.js'
import type {
  DnsLookupFn,
  ExitIpFetcher,
  ExitIpGeoInfo,
  ExitIpResolverOptions,
} from '../../src/network/exit-ip.js'

function ipv4(a: number, b: number, c: number, d: number): string {
  return [a, b, c, d].join('.')
}

function makeResponse(body: string, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  }
}

function createPublicDns(): DnsLookupFn {
  return vi.fn(async () => ['93.184.216.34'])
}

function createMockLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
}

async function expectErrorCode(
  promise: Promise<unknown>,
  expectedCode: BrowserDeckError['code'],
): Promise<BrowserDeckError> {
  let caught: unknown
  try {
    await promise
  } catch (error: unknown) {
    caught = error
  }
  expect(isBrowserDeckError(caught)).toBe(true)
  const err = caught as BrowserDeckError
  expect(err.code).toBe(expectedCode)
  return err
}

describe('isPrivateOrReservedIp', () => {
  it('identifies all private and reserved IPv4 ranges numerically', () => {
    const blockedIpv4 = [
      ipv4(0, 0, 0, 0),
      ipv4(0, 255, 255, 255),
      ipv4(10, 0, 0, 1),
      ipv4(10, 255, 255, 254),
      ipv4(100, 64, 0, 1),
      ipv4(100, 127, 255, 254),
      ipv4(127, 0, 0, 1),
      ipv4(127, 255, 255, 254),
      ipv4(169, 254, 169, 254),
      ipv4(169, 254, 0, 1),
      ipv4(172, 16, 0, 1),
      ipv4(172, 31, 255, 254),
      ipv4(192, 0, 0, 1),
      ipv4(192, 0, 2, 1),
      ipv4(192, 168, 0, 1),
      ipv4(192, 168, 255, 254),
      ipv4(198, 18, 0, 1),
      ipv4(198, 19, 255, 254),
      ipv4(224, 0, 0, 1),
      ipv4(239, 255, 255, 255),
      ipv4(240, 0, 0, 1),
      ipv4(255, 255, 255, 255),
    ]

    for (const addr of blockedIpv4) {
      expect(isPrivateOrReservedIp(addr)).toBe(true)
    }

    const publicIpv4 = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      ipv4(100, 63, 255, 255),
      ipv4(100, 128, 0, 1),
      ipv4(172, 15, 255, 255),
      ipv4(172, 32, 0, 1),
      ipv4(198, 20, 0, 1),
    ]

    for (const addr of publicIpv4) {
      expect(isPrivateOrReservedIp(addr)).toBe(false)
    }
  })

  it('identifies private, reserved, and IPv4-mapped IPv6 addresses', () => {
    const blockedIpv6 = [
      '::1',
      '0:0:0:0:0:0:0:1',
      '::',
      '0:0:0:0:0:0:0:0',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'febf::1',
      'fe80::1%eth0',
      '[fe80::1]',
      'ff00::1',
      'ff02::1',
      `::ffff:${ipv4(127, 0, 0, 1)}`,
      `::ffff:${ipv4(10, 0, 0, 1)}`,
      `::ffff:${ipv4(172, 16, 0, 1)}`,
      `::ffff:${ipv4(192, 168, 1, 1)}`,
      `::ffff:${ipv4(169, 254, 169, 254)}`,
      '::ffff:7f00:0001',
      '::ffff:0a00:0001',
      '::ffff:c0a8:0101',
      '0:0:0:0:0:ffff:ac10:0001',
    ]

    for (const addr of blockedIpv6) {
      expect(isPrivateOrReservedIp(addr)).toBe(true)
    }

    const publicIpv6 = [
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '::ffff:1.1.1.1',
      '::ffff:0101:0101',
      '',
      'not-an-ip',
    ]

    for (const addr of publicIpv6) {
      expect(isPrivateOrReservedIp(addr)).toBe(false)
    }
  })
})

describe('ExitIpResolver', () => {
  it('stores all internal state in ES private fields', () => {
    const resolver = new ExitIpResolver()
    expect(JSON.stringify(resolver)).toBe('{}')
    expect(Object.keys(resolver)).toEqual([])
    expect(resolver.getCacheSize()).toBe(0)
  })

  it('enforces HTTPS-only and blocks literal and DNS-resolved private IPs (SSRF guard)', async () => {
    const fetcher = vi.fn<ExitIpFetcher>(async () => makeResponse('93.184.216.34'))
    const httpScheme = ['http', '://'].join('')

    const httpResolver = new ExitIpResolver({
      endpoints: [`${httpScheme}api.ipify.org`],
      fetcher,
      dnsLookup: createPublicDns(),
    })
    await expectErrorCode(httpResolver.resolveExitIp(), 'SSRF_BLOCKED')
    expect(fetcher).not.toHaveBeenCalled()

    const allowedHttpResolver = new ExitIpResolver({
      endpoints: [`${httpScheme}api.ipify.org`],
      allowHttp: true,
      fetcher,
      dnsLookup: createPublicDns(),
    })
    expect(await allowedHttpResolver.resolveExitIp()).toBe('93.184.216.34')
    expect(fetcher).toHaveBeenCalledTimes(1)

    fetcher.mockClear()

    const ftpResolver = new ExitIpResolver({
      endpoints: ['ftp://api.ipify.org/ip'],
      allowHttp: true,
      fetcher,
      dnsLookup: createPublicDns(),
    })
    await expectErrorCode(ftpResolver.resolveExitIp(), 'SSRF_BLOCKED')
    expect(fetcher).not.toHaveBeenCalled()

    const literalPrivateEndpoints = [
      `https://${ipv4(127, 0, 0, 1)}/ip`,
      `https://${ipv4(169, 254, 169, 254)}/latest/meta-data`,
      `https://${ipv4(10, 0, 0, 1)}/ip`,
      `https://${ipv4(192, 168, 1, 1)}/ip`,
      'https://[::1]/ip',
      'https://[fe80::1]/ip',
    ]

    for (const endpoint of literalPrivateEndpoints) {
      const resolver = new ExitIpResolver({
        endpoints: [endpoint],
        fetcher,
        dnsLookup: createPublicDns(),
      })
      await expectErrorCode(resolver.resolveExitIp(), 'SSRF_BLOCKED')
    }
    expect(fetcher).not.toHaveBeenCalled()

    const rebindResolver = new ExitIpResolver({
      endpoints: ['https://rebind.example.com/ip'],
      fetcher,
      dnsLookup: vi.fn(async () => ['93.184.216.34', ipv4(10, 0, 0, 5)]),
    })
    await expectErrorCode(rebindResolver.resolveExitIp(), 'SSRF_BLOCKED')
    expect(fetcher).not.toHaveBeenCalled()

    const ipv6RebindResolver = new ExitIpResolver({
      endpoints: ['https://rebind6.example.com/ip'],
      fetcher,
      dnsLookup: vi.fn(async () => ['::1']),
    })
    await expectErrorCode(ipv6RebindResolver.resolveExitIp(), 'SSRF_BLOCKED')
    expect(fetcher).not.toHaveBeenCalled()

    const geoSsrfResolver = new ExitIpResolver({
      geoEndpoints: [`${httpScheme}geo.example.com/{ip}`],
      fetcher,
      dnsLookup: createPublicDns(),
    })
    await expectErrorCode(geoSsrfResolver.lookupGeo('1.1.1.1'), 'SSRF_BLOCKED')
    expect(fetcher).not.toHaveBeenCalled()

    const localTestResolver = new ExitIpResolver({
      endpoints: [`${httpScheme}${ipv4(127, 0, 0, 1)}:8080/ip`],
      allowHttp: true,
      allowPrivateIp: true,
      fetcher,
    })
    expect(await localTestResolver.resolveExitIp()).toBe('93.184.216.34')
  })

  it('parses plain IP, trace format, and JSON responses with fallback across endpoints', async () => {
    const dnsLookup = createPublicDns()

    const traceFetcher = vi.fn<ExitIpFetcher>(async (url) => {
      if (url.includes('first.example.com')) {
        return makeResponse('service unavailable', 503)
      }
      if (url.includes('second.example.com')) {
        return makeResponse('not-an-ip', 200)
      }
      return makeResponse('fl=12f34\nh=example.com\nip=1.1.1.1\nts=1700000000\n', 200)
    })

    const resolver = new ExitIpResolver({
      endpoints: [
        'https://first.example.com/ip',
        'https://second.example.com/ip',
        'https://third.example.com/trace',
      ],
      fetcher: traceFetcher,
      dnsLookup,
    })

    expect(await resolver.resolveExitIp()).toBe('1.1.1.1')
    expect(traceFetcher).toHaveBeenCalledTimes(3)

    const dnsFallbackResolver = new ExitIpResolver({
      endpoints: ['https://nxdomain.example.com/ip', 'https://healthy.example.com/ip'],
      fetcher: vi.fn<ExitIpFetcher>(async () => makeResponse('93.184.216.34')),
      dnsLookup: vi.fn(async (hostname: string) => {
        if (hostname === 'nxdomain.example.com') {
          throw new Error('ENOTFOUND')
        }
        return ['93.184.216.34']
      }),
    })
    expect(await dnsFallbackResolver.resolveExitIp()).toBe('93.184.216.34')

    const jsonResolver = new ExitIpResolver({
      endpoints: ['https://json.example.com/ip'],
      fetcher: vi.fn<ExitIpFetcher>(async () => makeResponse(JSON.stringify({ ip: '8.8.8.8' }))),
      dnsLookup,
    })
    expect(await jsonResolver.resolveExitIp()).toBe('8.8.8.8')

    const failingResolver = new ExitIpResolver({
      endpoints: ['https://down1.example.com/ip', 'https://down2.example.com/ip'],
      fetcher: vi.fn<ExitIpFetcher>(async () => {
        throw new Error('network timeout')
      }),
      dnsLookup,
    })
    await expectErrorCode(failingResolver.resolveExitIp(), 'EXIT_IP_FAILED')
  })

  it('implements SWR cache with fresh hits, deduplicated background refresh, expiry, and useCache bypass', async () => {
    let currentTime = 10_000
    let fetchCount = 0
    let deferredResolve: ((value: ReturnType<typeof makeResponse>) => void) | undefined

    const fetcher = vi.fn<ExitIpFetcher>(async () => {
      fetchCount += 1
      if (fetchCount === 1) {
        return makeResponse('1.1.1.1')
      }
      if (fetchCount === 2) {
        return new Promise((resolve) => {
          deferredResolve = resolve
        })
      }
      return makeResponse('93.184.216.34')
    })

    const options: ExitIpResolverOptions = {
      endpoints: ['https://api.ipify.org'],
      ttlMs: 60_000,
      staleTtlMs: 300_000,
      fetcher,
      dnsLookup: createPublicDns(),
      now: () => currentTime,
      logger: createMockLogger(),
    }
    const resolver = new ExitIpResolver(options)

    // Cold fetch
    expect(await resolver.resolveExitIp({ cacheKey: 'proxy-a' })).toBe('1.1.1.1')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(resolver.getCacheSize()).toBe(1)

    // Fresh cache hit within ttlMs
    currentTime += 30_000
    expect(await resolver.resolveExitIp({ cacheKey: 'proxy-a' })).toBe('1.1.1.1')
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Stale window: returns stale value immediately and starts ONE deduplicated background refresh
    currentTime += 40_000 // age = 70_000 (between 60_000 and 360_000)
    expect(await resolver.resolveExitIp({ cacheKey: 'proxy-a' })).toBe('1.1.1.1')
    expect(await resolver.resolveExitIp({ cacheKey: 'proxy-a' })).toBe('1.1.1.1')
    // Wait a microtask for dnsLookup inside background refresh to invoke fetcher
    await Promise.resolve()
    await Promise.resolve()
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Resolve background refresh and drain microtask queue
    expect(deferredResolve).toBeDefined()
    deferredResolve?.(makeResponse('8.8.8.8'))
    await new Promise((resolve) => setImmediate(resolve))

    // Subsequent call gets refreshed fresh value
    expect(await resolver.resolveExitIp({ cacheKey: 'proxy-a' })).toBe('8.8.8.8')
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Advance past ttlMs + staleTtlMs -> expired -> awaits fresh fetch
    currentTime += 400_000
    expect(await resolver.resolveExitIp({ cacheKey: 'proxy-a' })).toBe('93.184.216.34')
    expect(fetcher).toHaveBeenCalledTimes(3)

    // useCache: false bypasses fresh cache
    expect(await resolver.resolveExitIp({ cacheKey: 'proxy-a', useCache: false })).toBe(
      '93.184.216.34',
    )
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('swallows background SWR refresh errors and logs via logger.warn', async () => {
    let currentTime = 1_000
    let call = 0
    const logger = createMockLogger()

    const fetcher = vi.fn<ExitIpFetcher>(async () => {
      call += 1
      if (call === 1) {
        return makeResponse('1.1.1.1')
      }
      throw new Error('upstream down')
    })

    const resolver = new ExitIpResolver({
      endpoints: ['https://api.ipify.org'],
      ttlMs: 1_000,
      staleTtlMs: 5_000,
      fetcher,
      dnsLookup: createPublicDns(),
      now: () => currentTime,
      logger,
    })

    expect(await resolver.resolveExitIp({ cacheKey: 'k1' })).toBe('1.1.1.1')

    currentTime += 2_000
    expect(await resolver.resolveExitIp({ cacheKey: 'k1' })).toBe('1.1.1.1')

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent in-flight requests and enforces bounded cache eviction', async () => {
    let call = 0
    const fetcher = vi.fn<ExitIpFetcher>(async () => {
      call += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
      return makeResponse(`93.184.216.${call}`)
    })

    const resolver = new ExitIpResolver({
      endpoints: ['https://api.ipify.org'],
      maxCacheSize: 2,
      fetcher,
      dnsLookup: createPublicDns(),
    })

    const [a, b, c] = await Promise.all([
      resolver.resolveExitIp({ cacheKey: 'same' }),
      resolver.resolveExitIp({ cacheKey: 'same' }),
      resolver.resolveExitIp({ cacheKey: 'same' }),
    ])
    expect(a).toBe('93.184.216.1')
    expect(b).toBe('93.184.216.1')
    expect(c).toBe('93.184.216.1')
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Deduplication also applies when useCache: false
    const [d, e] = await Promise.all([
      resolver.resolveExitIp({ cacheKey: 'nocache', useCache: false }),
      resolver.resolveExitIp({ cacheKey: 'nocache', useCache: false }),
    ])
    expect(d).toBe('93.184.216.2')
    expect(e).toBe('93.184.216.2')
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Bounded maxCacheSize = 2 eviction
    await resolver.resolveExitIp({ cacheKey: 'k2' })
    expect(resolver.getCacheSize()).toBe(2)

    await resolver.resolveExitIp({ cacheKey: 'k3' })
    expect(resolver.getCacheSize()).toBe(2)

    resolver.clearCache()
    expect(resolver.getCacheSize()).toBe(0)
  })

  it('does not repopulate cache when clearCache runs during an in-flight fetch', async () => {
    let finishFetch: ((value: ReturnType<typeof makeResponse>) => void) | undefined
    const fetcher = vi.fn<ExitIpFetcher>(
      () =>
        new Promise((resolve) => {
          finishFetch = resolve
        }),
    )

    const resolver = new ExitIpResolver({
      endpoints: ['https://api.ipify.org'],
      fetcher,
      dnsLookup: createPublicDns(),
    })

    const pending = resolver.resolveExitIp({ cacheKey: 'race' })
    await new Promise((resolve) => setImmediate(resolve))
    resolver.clearCache()
    finishFetch?.(makeResponse('1.1.1.1'))

    expect(await pending).toBe('1.1.1.1')
    expect(resolver.getCacheSize()).toBe(0)
  })

  it('supports lookupGeo with SSRF protection, endpoint fallback, and caching', async () => {
    const dnsLookup = createPublicDns()
    const fetcher = vi.fn<ExitIpFetcher>(async (url) => {
      if (url.includes('fail-geo.example.com')) {
        return makeResponse(JSON.stringify({ success: false, message: 'quota' }))
      }
      return makeResponse(
        JSON.stringify({
          ip: '1.1.1.1',
          success: true,
          country: 'Australia',
          country_code: 'AU',
          region: 'Queensland',
          city: 'Brisbane',
          timezone: { id: 'Australia/Brisbane' },
          connection: { isp: 'Cloudflare', org: 'APNIC' },
          latitude: -27.4705,
          longitude: 153.026,
        }),
      )
    })

    const resolver = new ExitIpResolver({
      geoEndpoints: [
        'https://fail-geo.example.com/{ip}',
        'https://geo.example.com/lookup/{ip}',
      ],
      fetcher,
      dnsLookup,
    })

    // Private/reserved IPs blocked by SSRF guard
    await expectErrorCode(resolver.lookupGeo(ipv4(127, 0, 0, 1)), 'SSRF_BLOCKED')
    await expectErrorCode(resolver.lookupGeo(ipv4(10, 0, 0, 1)), 'SSRF_BLOCKED')
    await expectErrorCode(resolver.lookupGeo(ipv4(192, 168, 1, 1)), 'SSRF_BLOCKED')
    await expectErrorCode(resolver.lookupGeo('::1'), 'SSRF_BLOCKED')
    await expectErrorCode(resolver.lookupGeo(`::ffff:${ipv4(172, 16, 0, 1)}`), 'SSRF_BLOCKED')
    expect(fetcher).not.toHaveBeenCalled()

    // Public IP lookup falls back from first to second geo endpoint and caches result
    const geo: ExitIpGeoInfo = await resolver.lookupGeo('1.1.1.1')
    expect(geo).toEqual({
      ip: '1.1.1.1',
      country: 'Australia',
      countryCode: 'AU',
      region: 'Queensland',
      city: 'Brisbane',
      timezone: 'Australia/Brisbane',
      isp: 'Cloudflare',
      org: 'APNIC',
      latitude: -27.4705,
      longitude: 153.026,
    })
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Cached geo hit
    const cachedGeo = await resolver.lookupGeo('1.1.1.1')
    expect(cachedGeo).toEqual(geo)
    expect(fetcher).toHaveBeenCalledTimes(2)

    // allowPrivateIp: true permits private IP lookup
    const allowPrivateResolver = new ExitIpResolver({
      geoEndpoints: ['https://geo.example.com/lookup/{ip}'],
      allowPrivateIp: true,
      fetcher: vi.fn<ExitIpFetcher>(async () =>
        makeResponse(
          JSON.stringify({
            query: ipv4(127, 0, 0, 1),
            status: 'success',
            country: 'Local',
            countryCode: 'LO',
            timezone: 'UTC',
            lat: 0,
            lon: 0,
          }),
        ),
      ),
      dnsLookup,
    })
    const localGeo = await allowPrivateResolver.lookupGeo(ipv4(127, 0, 0, 1))
    expect(localGeo.ip).toBe(ipv4(127, 0, 0, 1))
    expect(localGeo.country).toBe('Local')
    expect(localGeo.timezone).toBe('UTC')
  })

  it('rejects immediately when AbortSignal is already aborted', async () => {
    const fetcher = vi.fn<ExitIpFetcher>(async () => makeResponse('1.1.1.1'))
    const resolver = new ExitIpResolver({
      endpoints: ['https://api.ipify.org'],
      fetcher,
      dnsLookup: createPublicDns(),
    })

    const controller = new AbortController()
    controller.abort()

    await expect(resolver.resolveExitIp({ signal: controller.signal })).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('fails closed with INVALID_CONFIG when proxy is passed without a custom proxy-aware fetcher and forwards proxy when custom fetcher is configured', async () => {
    const proxy = { protocol: 'socks5' as const, host: '203.0.113.10', port: 1080 }
    const defaultResolver = new ExitIpResolver({
      endpoints: ['https://api.ipify.org'],
      dnsLookup: createPublicDns(),
    })

    await expectErrorCode(
      defaultResolver.resolveExitIp({ cacheKey: 'socks5://203.0.113.10:1080', proxy }),
      'INVALID_CONFIG',
    )
    expect(defaultResolver.getCacheSize()).toBe(0)

    let seenProxy: unknown
    const customFetcher = vi.fn<ExitIpFetcher>(async (_url, init) => {
      seenProxy = init?.proxy
      return makeResponse('93.184.216.34')
    })
    const customResolver = new ExitIpResolver({
      endpoints: ['https://api.ipify.org'],
      fetcher: customFetcher,
      dnsLookup: createPublicDns(),
    })

    expect(await customResolver.resolveExitIp({ cacheKey: 'socks5://203.0.113.10:1080', proxy })).toBe(
      '93.184.216.34',
    )
    expect(seenProxy).toEqual(proxy)
  })

  it('decouples per-caller AbortSignals in deduped in-flight fetches so one caller aborting does not cancel peers', async () => {
    let finishFetch: ((res: ReturnType<typeof makeResponse>) => void) | undefined
    let sharedFetchSignal: AbortSignal | undefined
    const fetcher = vi.fn<ExitIpFetcher>(
      (_url, init) =>
        new Promise((resolve, reject) => {
          sharedFetchSignal = init?.signal
          finishFetch = resolve
          init?.signal?.addEventListener('abort', () => reject(new Error('shared-aborted')), {
            once: true,
          })
        }),
    )

    const resolver = new ExitIpResolver({
      endpoints: ['https://api.ipify.org'],
      fetcher,
      dnsLookup: createPublicDns(),
    })

    // Case 1: Caller A aborts while Caller B stays active -> A rejects immediately, B succeeds
    const ctrlA = new AbortController()
    const ctrlB = new AbortController()
    const promiseA = resolver.resolveExitIp({ cacheKey: 'shared-1', signal: ctrlA.signal })
    const promiseB = resolver.resolveExitIp({ cacheKey: 'shared-1', signal: ctrlB.signal })
    await new Promise((resolve) => setImmediate(resolve))

    ctrlA.abort(new Error('caller-a-aborted'))
    await expect(promiseA).rejects.toThrow('caller-a-aborted')
    expect(sharedFetchSignal?.aborted).toBe(false)

    finishFetch?.(makeResponse('93.184.216.34'))
    expect(await promiseB).toBe('93.184.216.34')
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Case 2: Caller B (second joiner) aborts -> B rejects immediately, Caller A still succeeds
    const ctrlA2 = new AbortController()
    const ctrlB2 = new AbortController()
    const promiseA2 = resolver.resolveExitIp({ cacheKey: 'shared-2', signal: ctrlA2.signal })
    const promiseB2 = resolver.resolveExitIp({ cacheKey: 'shared-2', signal: ctrlB2.signal })
    await new Promise((resolve) => setImmediate(resolve))

    ctrlB2.abort(new Error('caller-b-aborted'))
    await expect(promiseB2).rejects.toThrow('caller-b-aborted')
    expect(sharedFetchSignal?.aborted).toBe(false)

    finishFetch?.(makeResponse('1.1.1.1'))
    expect(await promiseA2).toBe('1.1.1.1')

    // Case 3: ALL callers abort -> underlying shared signal IS aborted cleanly
    const ctrlA3 = new AbortController()
    const ctrlB3 = new AbortController()
    const promiseA3 = resolver.resolveExitIp({ cacheKey: 'shared-3', signal: ctrlA3.signal })
    const promiseB3 = resolver.resolveExitIp({ cacheKey: 'shared-3', signal: ctrlB3.signal })
    await new Promise((resolve) => setImmediate(resolve))

    ctrlA3.abort(new Error('all-abort-a'))
    ctrlB3.abort(new Error('all-abort-b'))
    await expect(promiseA3).rejects.toThrow('all-abort-a')
    await expect(promiseB3).rejects.toThrow('all-abort-b')
    expect(sharedFetchSignal?.aborted).toBe(true)
  })
})
