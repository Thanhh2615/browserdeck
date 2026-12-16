import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { LaunchStrategy, LaunchStrategyContext } from '../contracts/adapter.js'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import type { ParsedProxy } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'
import type { ExitIpGeoInfo } from '../network/exit-ip.js'
import { formatProxyHost, toChromiumProxyScheme } from '../network/proxy-parser.js'
import type { FingerprintOs } from './catalog.js'
import { generateFingerprintProfile } from './generator.js'
import type { FingerprintProfile } from './generator.js'

const DEFAULT_CONFIG_DIR_NAME = 'fingerprint-config'
const FINGERPRINT_FILE_NAME = 'profile-fingerprint.json'
const WEBGL_FILE_NAME = 'webgl.json'
const RUNTIME_CONFIG_FILE_NAME = 'runtime-config.json'

/** Structural subset of `ExitIpResolver` required by `ExtendedParamsStrategy`. */
export interface ExitIpResolverLike {
  resolveExitIp(options?: {
    readonly cacheKey?: string | undefined
    readonly proxy?: ParsedProxy | undefined
    readonly useCache?: boolean | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<string>
  lookupGeo(
    ip: string,
    options?: { readonly useCache?: boolean | undefined; readonly signal?: AbortSignal | undefined },
  ): Promise<ExitIpGeoInfo>
}

/** Configuration options for `ExtendedParamsStrategy`. */
export interface ExtendedParamsStrategyOptions {
  readonly useLocalTunnel?: boolean | undefined
  readonly os?: FingerprintOs | undefined
  readonly seed?: string | undefined
  readonly fingerprint?: FingerprintProfile | undefined
  readonly configDirName?: string | undefined
  readonly exitIpResolver?: ExitIpResolverLike | undefined
  readonly logger?: Logger | undefined
}

interface NonSecretProxyMetadata {
  readonly protocol: string
  readonly host: string
  readonly port: number
  readonly useLocalTunnel: boolean
}

interface PreparedProfileState {
  readonly fingerprint: FingerprintProfile
  readonly configDir: string
  readonly fingerprintConfigPath: string
  readonly webglConfigPath: string
  readonly runtimeConfigPath: string
  readonly timezone?: string | undefined
  readonly locale?: string | undefined
  readonly exitIp?: string | undefined
  readonly proxy?: NonSecretProxyMetadata | undefined
}

function validateConfigDirName(dirName: string): string {
  const trimmed = dirName.trim()
  if (
    trimmed.length === 0 ||
    isAbsolute(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    throw new BrowserDeckError(
      'INVALID_CONFIG',
      'configDirName must be a single relative directory name',
    )
  }
  return trimmed
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidFingerprintProfile(
  value: unknown,
  expectedOs: FingerprintOs | undefined,
): value is FingerprintProfile {
  if (!isPlainRecord(value)) {
    return false
  }
  const os = value['os']
  if (os !== 'win' && os !== 'mac' && os !== 'linux') {
    return false
  }
  if (expectedOs !== undefined && os !== expectedOs) {
    return false
  }
  const webgl = value['webgl']
  const screen = value['screen']
  const noise = value['noise']
  const mediaDevices = value['mediaDevices']
  if (
    !isPlainRecord(webgl) ||
    !isPlainRecord(screen) ||
    !isPlainRecord(noise) ||
    !isPlainRecord(mediaDevices)
  ) {
    return false
  }
  return (
    typeof value['platform'] === 'string' &&
    typeof value['userAgent'] === 'string' &&
    webgl['os'] === os &&
    typeof webgl['vendor'] === 'string' &&
    typeof webgl['renderer'] === 'string' &&
    typeof screen['width'] === 'number' &&
    typeof screen['height'] === 'number' &&
    typeof value['hardwareConcurrency'] === 'number' &&
    typeof value['deviceMemory'] === 'number' &&
    typeof value['macAddress'] === 'string' &&
    typeof value['machineId'] === 'string' &&
    typeof noise['canvas'] === 'number' &&
    typeof noise['audio'] === 'number' &&
    typeof noise['clientRects'] === 'number' &&
    typeof mediaDevices['audioInputs'] === 'number' &&
    typeof mediaDevices['audioOutputs'] === 'number' &&
    typeof mediaDevices['videoInputs'] === 'number'
  )
}

async function atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
  const dir = dirname(targetPath)
  const tempPath = join(dir, `.${basename(targetPath)}.${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await rename(tempPath, targetPath)
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

function toNonSecretProxyMetadata(
  proxy: ParsedProxy | undefined,
  useLocalTunnel: boolean,
): NonSecretProxyMetadata | undefined {
  if (proxy === undefined) {
    return undefined
  }
  return {
    protocol: toChromiumProxyScheme(proxy.protocol),
    host: proxy.host,
    port: proxy.port,
    useLocalTunnel,
  }
}

function formatProxyServerFlag(proxy: ParsedProxy): string {
  const scheme = toChromiumProxyScheme(proxy.protocol)
  const host = formatProxyHost(proxy.host)
  return `--proxy-server=${scheme}://${host}:${proxy.port}`
}

function resolveActiveProxy(
  useLocalTunnel: boolean,
  ctx: LaunchStrategyContext,
): ParsedProxy | undefined {
  return useLocalTunnel ? (ctx.effectiveProxy ?? ctx.upstreamProxy) : ctx.upstreamProxy
}

/**
 * Launch strategy that persists OS-consistent fingerprint config files atomically and emits
 * `--extended-parameters=<base64Json>` plus credential-free `--proxy-server` flags.
 */
export class ExtendedParamsStrategy implements LaunchStrategy {
  readonly #useLocalTunnel: boolean
  readonly #os: FingerprintOs | undefined
  readonly #seed: string | undefined
  readonly #explicitFingerprint: FingerprintProfile | undefined
  readonly #configDirName: string
  readonly #exitIpResolver: ExitIpResolverLike | undefined
  readonly #logger: Logger | undefined
  readonly #preparedByProfile = new Map<string, PreparedProfileState>()

  constructor(options: ExtendedParamsStrategyOptions = {}) {
    if (options.fingerprint !== undefined) {
      if (options.fingerprint.webgl.os !== options.fingerprint.os) {
        throw new BrowserDeckError(
          'FINGERPRINT_ERROR',
          'Fingerprint WebGL profile OS does not match fingerprint OS',
        )
      }
      if (options.os !== undefined && options.fingerprint.os !== options.os) {
        throw new BrowserDeckError(
          'INVALID_CONFIG',
          'Explicit fingerprint OS does not match strategy os option',
        )
      }
    }
    this.#useLocalTunnel = options.useLocalTunnel ?? true
    this.#os = options.os
    this.#seed = options.seed
    this.#explicitFingerprint = options.fingerprint
    this.#configDirName = validateConfigDirName(options.configDirName ?? DEFAULT_CONFIG_DIR_NAME)
    this.#exitIpResolver = options.exitIpResolver
    this.#logger = options.logger
  }

  /** Unique identifier for this launch strategy. */
  get name(): 'extended-params' {
    return 'extended-params'
  }

  /** Whether this strategy expects proxy traffic to route through a local tunnel. */
  get useLocalTunnel(): boolean {
    return this.#useLocalTunnel
  }

  /** Prepares and atomically persists fingerprint, WebGL, and runtime config files. */
  async beforeMake(ctx: LaunchStrategyContext): Promise<void> {
    const logger = this.#resolveLogger(ctx)
    const profileId = ctx.launchOptions.profileId
    const configDir = join(ctx.launchOptions.userDataDir, this.#configDirName)
    const fingerprintConfigPath = join(configDir, FINGERPRINT_FILE_NAME)
    const webglConfigPath = join(configDir, WEBGL_FILE_NAME)
    const runtimeConfigPath = join(configDir, RUNTIME_CONFIG_FILE_NAME)

    try {
      await mkdir(configDir, { recursive: true })

      const fingerprint = await this.#loadOrCreateFingerprint(fingerprintConfigPath, ctx, logger)
      const geo = await this.#resolveExitIpInfo(profileId, ctx.upstreamProxy, ctx.signal, logger)
      const activeProxy = resolveActiveProxy(this.#useLocalTunnel, ctx)
      const proxyMeta = toNonSecretProxyMetadata(activeProxy, this.#useLocalTunnel)
      const timezone = ctx.launchOptions.timezone ?? geo.timezone ?? fingerprint.timezone
      const locale = ctx.launchOptions.locale ?? fingerprint.locale

      const webglConfig = {
        UNMASKED_VENDOR_WEBGL: fingerprint.webgl.vendor,
        UNMASKED_RENDERER_WEBGL: fingerprint.webgl.renderer,
        OS: fingerprint.os,
        SUPPORTED_EXTENSIONS: [],
      }

      const runtimeConfig = {
        profileId,
        os: fingerprint.os,
        platform: fingerprint.platform,
        userAgent: fingerprint.userAgent,
        screen: fingerprint.screen,
        hardwareConcurrency: fingerprint.hardwareConcurrency,
        deviceMemory: fingerprint.deviceMemory,
        macAddress: fingerprint.macAddress,
        machineId: fingerprint.machineId,
        noise: fingerprint.noise,
        mediaDevices: fingerprint.mediaDevices,
        ...(timezone !== undefined ? { timezone } : {}),
        ...(locale !== undefined ? { locale } : {}),
        ...(geo.exitIp !== undefined ? { exitIp: geo.exitIp } : {}),
        proxy: proxyMeta ?? null,
      }

      await atomicWriteJson(webglConfigPath, webglConfig)
      await atomicWriteJson(runtimeConfigPath, runtimeConfig)

      this.#preparedByProfile.set(profileId, {
        fingerprint,
        configDir,
        fingerprintConfigPath,
        webglConfigPath,
        runtimeConfigPath,
        ...(timezone !== undefined ? { timezone } : {}),
        ...(locale !== undefined ? { locale } : {}),
        ...(geo.exitIp !== undefined ? { exitIp: geo.exitIp } : {}),
        ...(proxyMeta !== undefined ? { proxy: proxyMeta } : {}),
      })

      logger.debug('Prepared extended-params fingerprint configuration', {
        profileId,
        os: fingerprint.os,
        useLocalTunnel: this.#useLocalTunnel,
        ...(proxyMeta !== undefined
          ? { proxyEndpoint: `${proxyMeta.protocol}://${formatProxyHost(proxyMeta.host)}:${proxyMeta.port}` }
          : {}),
      })
    } catch (error: unknown) {
      throw BrowserDeckError.wrap(error, 'FINGERPRINT_ERROR', {
        profileId,
        phase: 'extended-params:beforeMake',
      })
    }
  }

  /** Builds base64 `--extended-parameters` and credential-free `--proxy-server` Chromium flags. */
  buildArgs(ctx: LaunchStrategyContext): readonly string[] {
    const logger = this.#resolveLogger(ctx)
    const profileId = ctx.launchOptions.profileId
    const prepared = this.#preparedByProfile.get(profileId) ?? this.#buildFallbackState(ctx)
    const activeProxy = resolveActiveProxy(this.#useLocalTunnel, ctx)
    const proxyMeta = toNonSecretProxyMetadata(activeProxy, this.#useLocalTunnel)
    const timezone = ctx.launchOptions.timezone ?? prepared.timezone ?? prepared.fingerprint.timezone
    const locale = ctx.launchOptions.locale ?? prepared.locale ?? prepared.fingerprint.locale

    const extendedPayload = {
      profileId,
      os: prepared.fingerprint.os,
      platform: prepared.fingerprint.platform,
      userAgent: prepared.fingerprint.userAgent,
      webglVendor: prepared.fingerprint.webgl.vendor,
      webglRenderer: prepared.fingerprint.webgl.renderer,
      webglConfigPath: prepared.webglConfigPath,
      runtimeConfigPath: prepared.runtimeConfigPath,
      fingerprintConfigPath: prepared.fingerprintConfigPath,
      screenSize: `${prepared.fingerprint.screen.width},${prepared.fingerprint.screen.height}`,
      screen: prepared.fingerprint.screen,
      hardwareConcurrency: prepared.fingerprint.hardwareConcurrency,
      deviceMemory: prepared.fingerprint.deviceMemory,
      macAddress: prepared.fingerprint.macAddress,
      machineId: prepared.fingerprint.machineId,
      noise: prepared.fingerprint.noise,
      mediaDevices: prepared.fingerprint.mediaDevices,
      ...(timezone !== undefined ? { timezone } : {}),
      ...(locale !== undefined ? { locale } : {}),
      ...(prepared.exitIp !== undefined ? { exitIp: prepared.exitIp } : {}),
      ...(proxyMeta !== undefined ? { proxy: proxyMeta } : {}),
    }

    const encoded = Buffer.from(JSON.stringify(extendedPayload), 'utf8').toString('base64')
    const args: string[] = [`--extended-parameters=${encoded}`]

    if (locale !== undefined && locale.trim().length > 0) {
      args.push(`--lang=${locale.trim()}`)
    }
    if (activeProxy !== undefined) {
      args.push(formatProxyServerFlag(activeProxy))
    }

    logger.debug('Built extended-params launch arguments', {
      profileId,
      argCount: args.length,
      useLocalTunnel: this.#useLocalTunnel,
      hasProxy: activeProxy !== undefined,
    })

    return args
  }

  /** Evicts cached prepared fingerprint state for the stopped profile. */
  async afterStop(ctx: LaunchStrategyContext): Promise<void> {
    this.#preparedByProfile.delete(ctx.launchOptions.profileId)
  }

  #resolveLogger(ctx: LaunchStrategyContext): Logger {
    return this.#logger ?? ctx.logger ?? NOOP_LOGGER
  }

  async #loadOrCreateFingerprint(
    fingerprintPath: string,
    ctx: LaunchStrategyContext,
    logger: Logger,
  ): Promise<FingerprintProfile> {
    if (this.#explicitFingerprint !== undefined) {
      await atomicWriteJson(fingerprintPath, this.#explicitFingerprint)
      return this.#explicitFingerprint
    }

    try {
      const raw = await readFile(fingerprintPath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (isValidFingerprintProfile(parsed, this.#os)) {
        return parsed
      }
      logger.warn('Persisted fingerprint profile invalid or mismatched; regenerating', {
        profileId: ctx.launchOptions.profileId,
      })
    } catch {
      // Missing or unreadable fingerprint file; generate a fresh one below.
    }

    const generated = generateFingerprintProfile({
      os: this.#os,
      seed: this.#seed,
      timezone: ctx.launchOptions.timezone,
      locale: ctx.launchOptions.locale,
    })
    await atomicWriteJson(fingerprintPath, generated)
    return generated
  }

  async #resolveExitIpInfo(
    profileId: string,
    proxy: ParsedProxy | undefined,
    signal: AbortSignal | undefined,
    logger: Logger,
  ): Promise<{ readonly exitIp?: string | undefined; readonly timezone?: string | undefined }> {
    if (this.#exitIpResolver === undefined) {
      return {}
    }
    try {
      const ip = await this.#exitIpResolver.resolveExitIp({
        cacheKey: profileId,
        ...(proxy !== undefined ? { proxy } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      try {
        const geo = await this.#exitIpResolver.lookupGeo(
          ip,
          signal !== undefined ? { signal } : undefined,
        )
        return { exitIp: ip, timezone: geo.timezone }
      } catch (geoError: unknown) {
        if (signal?.aborted) {
          throw geoError
        }
        const message = geoError instanceof Error ? geoError.message : String(geoError)
        logger.warn('GeoIP lookup failed for resolved exit IP', {
          profileId,
          error: redactProxyCredentials(message),
        })
        return { exitIp: ip }
      }
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      logger.warn('Exit IP resolution failed; continuing with local fingerprint settings', {
        profileId,
        error: redactProxyCredentials(message),
      })
      return {}
    }
  }

  #buildFallbackState(ctx: LaunchStrategyContext): PreparedProfileState {
    const configDir = join(ctx.launchOptions.userDataDir, this.#configDirName)
    const fingerprint =
      this.#explicitFingerprint ??
      generateFingerprintProfile({
        os: this.#os,
        seed: this.#seed,
        timezone: ctx.launchOptions.timezone,
        locale: ctx.launchOptions.locale,
      })
    const activeProxy = resolveActiveProxy(this.#useLocalTunnel, ctx)
    const proxyMeta = toNonSecretProxyMetadata(activeProxy, this.#useLocalTunnel)
    return {
      fingerprint,
      configDir,
      fingerprintConfigPath: join(configDir, FINGERPRINT_FILE_NAME),
      webglConfigPath: join(configDir, WEBGL_FILE_NAME),
      runtimeConfigPath: join(configDir, RUNTIME_CONFIG_FILE_NAME),
      ...(ctx.launchOptions.timezone !== undefined ? { timezone: ctx.launchOptions.timezone } : {}),
      ...(ctx.launchOptions.locale !== undefined ? { locale: ctx.launchOptions.locale } : {}),
      ...(proxyMeta !== undefined ? { proxy: proxyMeta } : {}),
    }
  }
}
