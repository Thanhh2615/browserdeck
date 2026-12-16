import { lookup as dnsLookupAll } from 'node:dns/promises'
import { isIP, isIPv4, isIPv6 } from 'node:net'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import type { ParsedProxy } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'

const DEFAULT_EXIT_IP_ENDPOINTS: readonly string[] = ['https://api.ipify.org', 'https://api.ip.sb/ip', 'https://www.cloudflare.com/cdn-cgi/trace']
const DEFAULT_GEO_ENDPOINTS: readonly string[] = ['https://ipwho.is/{ip}', 'https://api.ip.sb/geoip/{ip}']
const DEFAULT_TTL_MS = 60_000
const DEFAULT_STALE_TTL_MS = 300_000
const DEFAULT_MAX_CACHE_SIZE = 500
const DEFAULT_TIMEOUT_MS = 10_000

/** Geographic metadata resolved for an exit IP address. */
export interface ExitIpGeoInfo {
  readonly ip: string
  readonly country?: string | undefined
  readonly countryCode?: string | undefined
  readonly region?: string | undefined
  readonly city?: string | undefined
  readonly timezone?: string | undefined
  readonly isp?: string | undefined
  readonly org?: string | undefined
  readonly latitude?: number | undefined
  readonly longitude?: number | undefined
}

/** Pluggable fetch function used by `ExitIpResolver` to query endpoints. */
export type ExitIpFetcher = (
  url: string,
  init?: {
    readonly signal?: AbortSignal | undefined
    readonly timeoutMs?: number | undefined
    readonly proxy?: ParsedProxy | undefined
  },
) => Promise<{ readonly ok: boolean; readonly status: number; readonly text: () => Promise<string> }>

/** Pluggable DNS lookup function returning resolved IP addresses for a hostname. */
export type DnsLookupFn = (hostname: string) => Promise<readonly string[]>

/** Configuration options for `ExitIpResolver`. */
export interface ExitIpResolverOptions {
  readonly endpoints?: readonly string[] | undefined
  readonly geoEndpoints?: readonly string[] | undefined
  readonly ttlMs?: number | undefined
  readonly staleTtlMs?: number | undefined
  readonly maxCacheSize?: number | undefined
  readonly timeoutMs?: number | undefined
  readonly allowHttp?: boolean | undefined
  readonly allowPrivateIp?: boolean | undefined
  readonly fetcher?: ExitIpFetcher | undefined
  readonly dnsLookup?: DnsLookupFn | undefined
  readonly now?: (() => number) | undefined
  readonly logger?: Logger | undefined
}

type ResolvedConfig = {
  readonly [K in keyof ExitIpResolverOptions]-?: Exclude<ExitIpResolverOptions[K], undefined>
}
type CacheEntry =
  | { readonly kind: 'ip'; readonly value: string; readonly storedAt: number }
  | { readonly kind: 'geo'; readonly value: ExitIpGeoInfo; readonly storedAt: number }

interface InFlightEntry<T> {
  readonly promise: Promise<T>
  readonly controller: AbortController
  waiters: number
}

function unwrapBrackets(host: string): string {
  const trimmed = host.trim()
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

function normalizeIpCandidate(raw: string): string {
  const unwrapped = unwrapBrackets(raw)
  const zoneIdx = unwrapped.indexOf('%')
  return zoneIdx >= 0 ? unwrapped.slice(0, zoneIdx) : unwrapped
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19))
  )
}

function expandIpv6Hextets(ip: string): readonly number[] | undefined {
  let hex = ip.toLowerCase()
  if (hex.includes('.')) {
    const lastColon = hex.lastIndexOf(':')
    const v4 = lastColon >= 0 ? hex.slice(lastColon + 1) : ''
    if (!isIPv4(v4)) return undefined
    const [o0, o1, o2, o3] = v4.split('.').map(Number)
    if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined) return undefined
    hex = `${hex.slice(0, lastColon + 1)}${((o0 << 8) | o1).toString(16)}:${((o2 << 8) | o3).toString(16)}`
  }
  const halves = hex.split('::')
  if (halves.length > 2) return undefined
  const groups =
    halves.length === 2
      ? (() => {
          const left = halves[0] ? halves[0].split(':') : []
          const right = halves[1] ? halves[1].split(':') : []
          const missing = 8 - left.length - right.length
          return missing >= 0 ? [...left, ...Array<string>(missing).fill('0'), ...right] : []
        })()
      : hex.split(':')
  if (groups.length !== 8) return undefined
  const parsed = groups.map((g) => Number.parseInt(g, 16))
  return parsed.every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffff) ? parsed : undefined
}

/**
 * Checks whether an IPv4 or IPv6 address (including IPv4-mapped IPv6 forms)
 * belongs to a private, loopback, link-local, multicast, or reserved range.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = normalizeIpCandidate(ip)
  if (isIPv4(normalized)) {
    const [a, b, c] = normalized.split('.').map(Number)
    return a !== undefined && b !== undefined && c !== undefined
      ? isPrivateOrReservedIpv4Octets(a, b, c)
      : false
  }
  if (!isIPv6(normalized)) return false
  const hextets = expandIpv6Hextets(normalized)
  if (hextets === undefined) return false
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = hextets
  const prefixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (prefixZero && g5 === 0) {
    return g6 === 0 && g7 <= 1 ? true : isPrivateOrReservedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8)
  }
  if (prefixZero && g5 === 0xffff) {
    return isPrivateOrReservedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8)
  }
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00
}

async function defaultDnsLookup(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookupAll(hostname, { all: true, verbatim: true })
  return records.map((record) => record.address)
}

async function defaultFetcher(
  url: string,
  init?: {
    readonly signal?: AbortSignal | undefined
    readonly timeoutMs?: number | undefined
    readonly proxy?: ParsedProxy | undefined
  },
): Promise<{ readonly ok: boolean; readonly status: number; readonly text: () => Promise<string> }> {
  const signals: AbortSignal[] = []
  if (init?.signal !== undefined) signals.push(init.signal)
  if (init?.timeoutMs !== undefined && init.timeoutMs > 0) signals.push(AbortSignal.timeout(init.timeoutMs))
  const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
  const response = await fetch(url, signal !== undefined ? { signal, redirect: 'error' } : { redirect: 'error' })
  return { ok: response.ok, status: response.status, text: () => response.text() }
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  throw new BrowserDeckError('EXIT_IP_FAILED', 'Exit IP operation aborted', { retryable: false, cause: signal.reason })
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pickString(
  record: Readonly<Record<string, unknown>> | undefined,
  ...keys: readonly string[]
): string | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
  }
  return undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function extractExitIpFromBody(body: string): string | undefined {
  const text = body.trim()
  if (text.length === 0) return undefined
  if (isIP(text) !== 0) return text
  const traceIp = /^ip=(.+)$/m.exec(text)?.[1]?.trim()
  if (traceIp !== undefined && isIP(traceIp) !== 0) return traceIp
  if (text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text)
      const candidate = isRecord(parsed) ? pickString(parsed, 'ip', 'query', 'address') : undefined
      return candidate !== undefined && isIP(candidate) !== 0 ? candidate : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function parseGeoResponse(body: string, fallbackIp: string): ExitIpGeoInfo | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!isRecord(raw) || raw['success'] === false || raw['status'] === 'fail') return undefined
  const resolvedIp = pickString(raw, 'ip', 'query', 'address') ?? fallbackIp
  if (isIP(resolvedIp) === 0) return undefined

  const tzObj = isRecord(raw['timezone']) ? raw['timezone'] : undefined
  const connObj = isRecord(raw['connection']) ? raw['connection'] : undefined
  const country = pickString(raw, 'country', 'country_name')
  const countryCode = pickString(raw, 'countryCode', 'country_code')
  const region = pickString(raw, 'region', 'regionName', 'region_name')
  const city = pickString(raw, 'city')
  const timezone = pickString(raw, 'timezone') ?? pickString(tzObj, 'id')
  const isp = pickString(raw, 'isp') ?? pickString(connObj, 'isp')
  const org = pickString(raw, 'org', 'organization') ?? pickString(connObj, 'org')
  const latitude = asFiniteNumber(raw['latitude']) ?? asFiniteNumber(raw['lat'])
  const longitude = asFiniteNumber(raw['longitude']) ?? asFiniteNumber(raw['lon'])

  if ([country, countryCode, region, city, timezone, isp, org, latitude, longitude].every((v) => v === undefined)) return undefined
  return {
    ip: resolvedIp,
    ...(country !== undefined ? { country } : {}), ...(countryCode !== undefined ? { countryCode } : {}),
    ...(region !== undefined ? { region } : {}), ...(city !== undefined ? { city } : {}),
    ...(timezone !== undefined ? { timezone } : {}), ...(isp !== undefined ? { isp } : {}),
    ...(org !== undefined ? { org } : {}), ...(latitude !== undefined ? { latitude } : {}),
    ...(longitude !== undefined ? { longitude } : {}),
  }
}

function buildGeoEndpointUrl(template: string, ip: string): string {
  const encoded = encodeURIComponent(ip)
  if (template.includes('{ip}')) return template.replaceAll('{ip}', encoded)
  return template.endsWith('/') || template.endsWith('=') || template.endsWith('?')
    ? `${template}${encoded}`
    : `${template}/${encoded}`
}

function validateNonNegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new BrowserDeckError('INVALID_CONFIG', `${name} must be a non-negative finite number`)
  }
  return value
}

/**
 * HTTPS-only, SSRF-hardened exit IP and GeoIP resolver with a bounded
 * Stale-While-Revalidate (SWR) cache and in-flight request deduplication.
 */
export class ExitIpResolver {
  readonly #cfg: ResolvedConfig
  readonly #hasCustomFetcher: boolean
  readonly #cache = new Map<string, CacheEntry>()
  readonly #inFlightIp = new Map<string, InFlightEntry<string>>()
  readonly #inFlightGeo = new Map<string, InFlightEntry<ExitIpGeoInfo>>()
  #cacheGeneration = 0

  constructor(options: ExitIpResolverOptions = {}) {
    const endpoints = options.endpoints ?? DEFAULT_EXIT_IP_ENDPOINTS
    const geoEndpoints = options.geoEndpoints ?? DEFAULT_GEO_ENDPOINTS
    if (endpoints.length === 0 || geoEndpoints.length === 0) {
      throw new BrowserDeckError('INVALID_CONFIG', 'Exit IP and geo endpoint lists must be non-empty')
    }
    this.#hasCustomFetcher = options.fetcher !== undefined
    this.#cfg = {
      endpoints: [...endpoints],
      geoEndpoints: [...geoEndpoints],
      ttlMs: validateNonNegative(options.ttlMs ?? DEFAULT_TTL_MS, 'ttlMs'),
      staleTtlMs: validateNonNegative(options.staleTtlMs ?? DEFAULT_STALE_TTL_MS, 'staleTtlMs'),
      maxCacheSize: Math.floor(validateNonNegative(options.maxCacheSize ?? DEFAULT_MAX_CACHE_SIZE, 'maxCacheSize')),
      timeoutMs: validateNonNegative(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs'),
      allowHttp: options.allowHttp ?? false,
      allowPrivateIp: options.allowPrivateIp ?? false,
      fetcher: options.fetcher ?? defaultFetcher,
      dnsLookup: options.dnsLookup ?? defaultDnsLookup,
      now: options.now ?? (() => Date.now()),
      logger: options.logger ?? NOOP_LOGGER,
    }
  }

  /** Resolves the current exit IP using the bounded SWR cache and in-flight deduplication. */
  async resolveExitIp(options?: {
    readonly cacheKey?: string
    readonly useCache?: boolean
    readonly signal?: AbortSignal
    readonly proxy?: ParsedProxy | undefined
  }): Promise<string> {
    assertNotAborted(options?.signal)
    if (options?.proxy !== undefined && !this.#hasCustomFetcher) {
      throw new BrowserDeckError(
        'INVALID_CONFIG',
        'Proxy exit-IP verification requires a proxy-aware ExitIpResolver fetcher',
      )
    }
    const cacheKey = options?.cacheKey ?? 'default'
    const key = `ip:${cacheKey}`
    const cached = (options?.useCache ?? true) ? this.#readCacheEntry(key) : undefined
    const load = (sig: AbortSignal): Promise<string> =>
      this.#fetchFromEndpoints(
        this.#cfg.endpoints, extractExitIpFromBody, sig,
        'Failed to resolve exit IP from all endpoints', options?.proxy,
      )
    const wrap = (value: string): CacheEntry => ({ kind: 'ip', value, storedAt: this.#cfg.now() })

    if (cached?.kind === 'ip') {
      if (cached.state === 'stale') {
        this.#refreshInBackground(key, this.#inFlightIp, { cacheKey }, () =>
          this.#fetchDeduped(this.#inFlightIp, key, true, wrap, load, undefined),
        )
      }
      return cached.value
    }
    return this.#fetchDeduped(this.#inFlightIp, key, options?.useCache ?? true, wrap, load, options?.signal)
  }

  /** Looks up geographic metadata for a public IP address with SSRF validation and SWR caching. */
  async lookupGeo(
    ip: string,
    options?: { readonly useCache?: boolean; readonly signal?: AbortSignal },
  ): Promise<ExitIpGeoInfo> {
    assertNotAborted(options?.signal)
    const normalizedIp = normalizeIpCandidate(ip)
    if (isIP(normalizedIp) === 0) {
      throw new BrowserDeckError('INVALID_CONFIG', `Invalid IP address for geo lookup: ${ip}`)
    }
    if (!this.#cfg.allowPrivateIp && isPrivateOrReservedIp(normalizedIp)) {
      throw new BrowserDeckError('SSRF_BLOCKED', `Refusing geo lookup for private or reserved IP address: ${normalizedIp}`)
    }

    const key = `geo:${normalizedIp}`
    const cached = (options?.useCache ?? true) ? this.#readCacheEntry(key) : undefined
    const urls = this.#cfg.geoEndpoints.map((t) => buildGeoEndpointUrl(t, normalizedIp))
    const load = (sig: AbortSignal): Promise<ExitIpGeoInfo> =>
      this.#fetchFromEndpoints(urls, (body) => parseGeoResponse(body, normalizedIp), sig, `Failed to look up geo info for IP ${normalizedIp}`)
    const wrap = (value: ExitIpGeoInfo): CacheEntry => ({ kind: 'geo', value, storedAt: this.#cfg.now() })

    if (cached?.kind === 'geo') {
      if (cached.state === 'stale') {
        this.#refreshInBackground(key, this.#inFlightGeo, { ip: normalizedIp }, () =>
          this.#fetchDeduped(this.#inFlightGeo, key, true, wrap, load, undefined),
        )
      }
      return cached.value
    }
    return this.#fetchDeduped(this.#inFlightGeo, key, options?.useCache ?? true, wrap, load, options?.signal)
  }

  /** Clears all cached exit IP and geo entries and invalidates in-flight cache writes. */
  clearCache(): void {
    this.#cacheGeneration += 1
    this.#cache.clear()
    this.#inFlightIp.clear()
    this.#inFlightGeo.clear()
  }

  /** Returns the total number of cached entries currently retained. */
  getCacheSize(): number {
    return this.#cache.size
  }

  #readCacheEntry(key: string): (CacheEntry & { readonly state: 'fresh' | 'stale' }) | undefined {
    const entry = this.#cfg.maxCacheSize > 0 ? this.#cache.get(key) : undefined
    if (entry === undefined) return undefined
    const age = this.#cfg.now() - entry.storedAt
    if (age < this.#cfg.ttlMs) {
      this.#cache.delete(key)
      this.#cache.set(key, entry)
      return { ...entry, state: 'fresh' }
    }
    if (age < this.#cfg.ttlMs + this.#cfg.staleTtlMs) return { ...entry, state: 'stale' }
    this.#cache.delete(key)
    return undefined
  }

  #writeCacheEntry(key: string, entry: CacheEntry): void {
    if (this.#cfg.maxCacheSize <= 0) return
    if (this.#cache.has(key)) {
      this.#cache.delete(key)
    } else if (this.#cache.size >= this.#cfg.maxCacheSize) {
      const oldest = this.#cache.keys().next().value
      if (oldest !== undefined) this.#cache.delete(oldest)
    }
    this.#cache.set(key, entry)
  }

  #refreshInBackground(
    key: string,
    inFlightMap: ReadonlyMap<string, InFlightEntry<unknown>>,
    context: Readonly<Record<string, unknown>>,
    run: () => Promise<unknown>,
  ): void {
    if (inFlightMap.has(key)) return
    void run().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.#cfg.logger.warn('Background SWR refresh failed', { ...context, error: redactProxyCredentials(message) })
    })
  }

  #fetchDeduped<T>(
    map: Map<string, InFlightEntry<T>>,
    key: string,
    storeInCache: boolean,
    wrapEntry: (value: T) => CacheEntry,
    load: (signal: AbortSignal) => Promise<T>,
    callerSignal: AbortSignal | undefined,
  ): Promise<T> {
    const gen = this.#cacheGeneration
    let entry = map.get(key)
    if (entry === undefined) {
      const controller = new AbortController()
      const created: InFlightEntry<T> = {
        promise: load(controller.signal)
          .then((value) => {
            if (storeInCache && this.#cacheGeneration === gen) this.#writeCacheEntry(key, wrapEntry(value))
            return value
          })
          .finally(() => {
            if (map.get(key) === created) map.delete(key)
          }),
        controller,
        waiters: 0,
      }
      created.promise.catch(() => undefined)
      map.set(key, created)
      entry = created
    }
    return this.#awaitWithSignal(entry, key, gen, storeInCache, wrapEntry, callerSignal)
  }

  async #awaitWithSignal<T>(
    entry: InFlightEntry<T>,
    key: string,
    gen: number,
    storeInCache: boolean,
    wrapEntry: (value: T) => CacheEntry,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    assertNotAborted(signal)
    entry.waiters += 1
    let released = false
    const release = (abortIfLast: boolean): void => {
      if (released) return
      released = true
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (abortIfLast && entry.waiters === 0) entry.controller.abort(signal?.reason)
    }
    const value =
      signal === undefined
        ? await entry.promise.finally(() => release(false))
        : await new Promise<T>((resolve, reject) => {
            const onAbort = (): void => {
              release(true)
              try { assertNotAborted(signal) } catch (err: unknown) { reject(err) }
            }
            signal.addEventListener('abort', onAbort, { once: true })
            entry.promise.then(
              (res) => { signal.removeEventListener('abort', onAbort); release(false); resolve(res) },
              (err: unknown) => { signal.removeEventListener('abort', onAbort); release(false); reject(err) },
            )
          })
    if (storeInCache && this.#cacheGeneration === gen) this.#writeCacheEntry(key, wrapEntry(value))
    return value
  }

  async #assertEndpointAllowed(rawUrl: string): Promise<void> {
    let parsed: URL
    try { parsed = new URL(rawUrl) } catch { throw new BrowserDeckError('SSRF_BLOCKED', 'Invalid endpoint URL') }
    if (parsed.protocol !== 'https:' && !(this.#cfg.allowHttp && parsed.protocol === 'http:')) {
      throw new BrowserDeckError('SSRF_BLOCKED', `Endpoint protocol not permitted: ${parsed.protocol}`)
    }
    if (this.#cfg.allowPrivateIp) return
    const hostname = unwrapBrackets(parsed.hostname)
    if (hostname.length === 0) throw new BrowserDeckError('SSRF_BLOCKED', 'Endpoint hostname must not be empty')
    if (isIP(hostname) !== 0) {
      if (isPrivateOrReservedIp(hostname)) throw new BrowserDeckError('SSRF_BLOCKED', `Endpoint host is private or reserved: ${hostname}`)
      return
    }
    const resolved = await this.#cfg.dnsLookup(hostname)
    if (resolved.length === 0) throw new BrowserDeckError('EXIT_IP_FAILED', `DNS lookup returned no addresses for ${hostname}`)
    for (const address of resolved) {
      const normalizedAddr = normalizeIpCandidate(address)
      if (isIP(normalizedAddr) === 0 || isPrivateOrReservedIp(normalizedAddr)) {
        throw new BrowserDeckError('SSRF_BLOCKED', `Endpoint hostname ${hostname} resolved to disallowed IP: ${address}`)
      }
    }
  }

  async #fetchFromEndpoints<T>(
    urls: readonly string[],
    parseBody: (body: string) => T | undefined,
    signal: AbortSignal | undefined,
    failureMessage: string,
    proxy?: ParsedProxy | undefined,
  ): Promise<T> {
    let lastError: unknown
    const init = {
      ...(signal !== undefined ? { signal } : {}),
      timeoutMs: this.#cfg.timeoutMs,
      ...(proxy !== undefined ? { proxy } : {}),
    }
    for (const url of urls) {
      assertNotAborted(signal)
      try {
        await this.#assertEndpointAllowed(url)
        const response = await this.#cfg.fetcher(url, init)
        if (!response.ok) {
          lastError = new Error(`HTTP ${response.status} from ${url}`)
          continue
        }
        const parsed = parseBody(await response.text())
        if (parsed !== undefined) return parsed
        lastError = new Error(`Invalid response payload from ${url}`)
      } catch (error: unknown) {
        if (error instanceof BrowserDeckError && error.code === 'SSRF_BLOCKED') throw error
        if (signal?.aborted) assertNotAborted(signal)
        lastError = error
      }
    }
    throw new BrowserDeckError('EXIT_IP_FAILED', failureMessage, { cause: lastError })
  }
}
