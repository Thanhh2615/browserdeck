import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type {
  LaunchStrategy,
  LaunchStrategyContext,
  ProfileStore,
  RemoteProfilePayload,
  RemoteProfileSyncAdapter,
} from '../contracts/adapter.js'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import type { ParsedProxy, ProfileRecord, ProxyConfig } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'
import {
  formatProxyHost,
  normalizeProxyConfig,
  toChromiumProxyScheme,
} from '../network/proxy-parser.js'

const DEFAULT_FAILURE_BACKOFF_MS = 30_000
const MAX_BACKOFF_ENTRIES = 1_000
const LOCAL_PROFILE_FILE_NAME = 'remote-profile.json'
const SECRET_KEY_PATTERN = /pass|secret|token|auth|user|cred/i

/** Configuration options for `RemoteSyncStrategy`. */
export interface RemoteSyncStrategyOptions {
  readonly remoteAdapter: RemoteProfileSyncAdapter
  readonly profileStore?: ProfileStore | undefined
  readonly targetVersion?: number | undefined
  readonly useLocalTunnel?: boolean | undefined
  readonly failureBackoffMs?: number | undefined
  readonly logger?: Logger | undefined
  readonly now?: (() => number) | undefined
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeLogValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactProxyCredentials(value)
  if (depth >= 3 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => sanitizeLogValue(item, depth + 1))
  const clean: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!SECRET_KEY_PATTERN.test(key)) {
      clean[key] = sanitizeLogValue(entry, depth + 1)
    }
  }
  return clean
}

function stripProxySecrets(proxy: ProxyConfig | string | undefined): ProxyConfig | undefined {
  if (proxy === undefined) return undefined
  try {
    const parsed = normalizeProxyConfig(proxy)
    return { protocol: parsed.protocol, host: parsed.host, port: parsed.port }
  } catch {
    return undefined
  }
}

function formatProxyEndpoint(proxy: ParsedProxy | ProxyConfig): string {
  return `${toChromiumProxyScheme(proxy.protocol ?? 'http')}://${formatProxyHost(proxy.host)}:${proxy.port}`
}

function formatSafeProxyForLog(proxy: ProxyConfig | string | undefined): string | undefined {
  if (proxy === undefined) return undefined
  const stripped = stripProxySecrets(proxy)
  return stripped !== undefined ? formatProxyEndpoint(stripped) : '[invalid-proxy]'
}

function isNotFoundError(error: unknown): boolean {
  if (isPlainRecord(error)) {
    const status = error['status'] ?? error['statusCode']
    const code = error['code']
    const response = error['response']
    if (
      status === 404 ||
      code === 404 ||
      code === 'NOT_FOUND' ||
      (isPlainRecord(response) && response['status'] === 404)
    ) {
      return true
    }
  }
  const message = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase()
  return message.includes('not found') || /\b404\b/.test(message)
}

function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')
}

async function atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
  const tempPath = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await rename(tempPath, targetPath)
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

function parsePersistedPayload(raw: unknown, profileId: string): RemoteProfilePayload | undefined {
  if (!isPlainRecord(raw) || raw['profileId'] !== profileId || typeof raw['version'] !== 'number') {
    return undefined
  }
  const fingerprint = isPlainRecord(raw['fingerprint']) ? raw['fingerprint'] : undefined
  const metadata = isPlainRecord(raw['metadata']) ? raw['metadata'] : undefined
  const rawProxy = raw['proxy']
  const safeProxy =
    typeof rawProxy === 'string' || isPlainRecord(rawProxy)
      ? stripProxySecrets(rawProxy as ProxyConfig | string)
      : undefined

  return {
    profileId,
    version: raw['version'],
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    ...(safeProxy !== undefined ? { proxy: safeProxy } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  }
}

function recordToPayload(record: ProfileRecord, fallbackVersion: number): RemoteProfilePayload {
  const rawMetadata = record.metadata
  const fingerprint =
    rawMetadata !== undefined && isPlainRecord(rawMetadata['fingerprint'])
      ? rawMetadata['fingerprint']
      : undefined
  const safeProxy = stripProxySecrets(record.proxy)
  return {
    profileId: record.id,
    version: record.version ?? fallbackVersion,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    ...(safeProxy !== undefined ? { proxy: safeProxy } : {}),
    ...(rawMetadata !== undefined ? { metadata: rawMetadata } : {}),
  }
}

/**
 * Remote profile synchronization strategy with per-profile in-flight deduplication,
 * 30s failure backoff, 404 recreate + single retry, bidirectional version alignment,
 * local-folder-authoritative persistence with `ProfileStore` backup, and redacted logging.
 */
export class RemoteSyncStrategy implements LaunchStrategy {
  readonly #remoteAdapter: RemoteProfileSyncAdapter
  readonly #profileStore: ProfileStore | undefined
  readonly #targetVersion: number | undefined
  readonly #useLocalTunnel: boolean
  readonly #failureBackoffMs: number
  readonly #logger: Logger | undefined
  readonly #now: () => number
  readonly #inFlight = new Map<string, Promise<RemoteProfilePayload>>()
  readonly #backoffUntil = new Map<string, number>()
  readonly #syncedByProfile = new Map<string, RemoteProfilePayload>()

  constructor(options: RemoteSyncStrategyOptions) {
    const backoff = options.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS
    if (!Number.isFinite(backoff) || backoff < 0) {
      throw new BrowserDeckError(
        'INVALID_CONFIG',
        'failureBackoffMs must be a non-negative finite number',
      )
    }
    if (
      options.targetVersion !== undefined &&
      (!Number.isFinite(options.targetVersion) || !Number.isInteger(options.targetVersion))
    ) {
      throw new BrowserDeckError('INVALID_CONFIG', 'targetVersion must be a finite integer')
    }
    this.#remoteAdapter = options.remoteAdapter
    this.#profileStore = options.profileStore
    this.#targetVersion = options.targetVersion
    this.#useLocalTunnel = options.useLocalTunnel ?? true
    this.#failureBackoffMs = backoff
    this.#logger = options.logger
    this.#now = options.now ?? (() => Date.now())
  }

  /** Unique identifier for this launch strategy. */
  get name(): 'remote-sync' {
    return 'remote-sync'
  }

  /** Whether this strategy expects proxy traffic to route through a local tunnel. */
  get useLocalTunnel(): boolean {
    return this.#useLocalTunnel
  }

  /** Synchronizes remote profile metadata before launch and validates proxy routing state. */
  async beforeMake(ctx: LaunchStrategyContext): Promise<void> {
    const profileId = ctx.launchOptions.profileId
    await this.syncProfile(profileId, ctx)
    const activeProxy = this.#resolveActiveProxy(ctx)
    this.#log(this.#resolveLogger(ctx), 'debug', 'Remote profile prepared for launch', {
      profileId,
      useLocalTunnel: this.#useLocalTunnel,
      ...(activeProxy !== undefined ? { proxyEndpoint: formatProxyEndpoint(activeProxy) } : {}),
    })
  }

  /** Emits credential-free proxy, locale, and synced user-agent Chromium launch flags. */
  buildArgs(ctx: LaunchStrategyContext): readonly string[] {
    const profileId = ctx.launchOptions.profileId
    const synced = this.#syncedByProfile.get(profileId)
    const activeProxy = this.#resolveActiveProxy(ctx) ?? stripProxySecrets(synced?.proxy)
    const args: string[] = []

    if (activeProxy !== undefined) {
      args.push(`--proxy-server=${formatProxyEndpoint(activeProxy)}`)
    }
    const syncedUa = synced?.fingerprint?.['userAgent']
    if (typeof syncedUa === 'string' && syncedUa.trim().length > 0) {
      args.push(`--user-agent=${syncedUa.trim()}`)
    }
    const locale = ctx.launchOptions.locale
    if (locale !== undefined && locale.trim().length > 0) {
      args.push(`--lang=${locale.trim()}`)
    }

    this.#log(this.#resolveLogger(ctx), 'debug', 'Built remote-sync launch arguments', {
      profileId,
      argCount: args.length,
      useLocalTunnel: this.#useLocalTunnel,
      hasProxy: activeProxy !== undefined,
    })
    return args
  }

  /** Evicts cached synced remote profile payload for the stopped profile. */
  async afterStop(ctx: LaunchStrategyContext): Promise<void> {
    this.#syncedByProfile.delete(ctx.launchOptions.profileId)
  }

  /**
   * Synchronizes a profile with the remote adapter using in-flight deduplication,
   * failure backoff, 404 recreate + single retry, and bidirectional version alignment.
   */
  syncProfile(profileId: string, ctx?: LaunchStrategyContext): Promise<RemoteProfilePayload> {
    if (profileId.trim().length === 0) {
      return Promise.reject(
        new BrowserDeckError('INVALID_CONFIG', 'profileId must be a non-empty string'),
      )
    }
    const existing = this.#inFlight.get(profileId)
    if (existing !== undefined) return existing

    const operation = this.#executeSync(profileId, ctx).finally(() => {
      if (this.#inFlight.get(profileId) === operation) {
        this.#inFlight.delete(profileId)
      }
    })
    this.#inFlight.set(profileId, operation)
    return operation
  }

  async #executeSync(
    profileId: string,
    ctx: LaunchStrategyContext | undefined,
  ): Promise<RemoteProfilePayload> {
    const logger = this.#resolveLogger(ctx)
    const signal = ctx?.signal
    if (signal?.aborted) {
      throw new BrowserDeckError('REMOTE_SYNC_FAILED', 'Remote profile sync aborted', {
        profileId,
        phase: 'remote-sync',
        retryable: false,
        cause: signal.reason,
      })
    }

    if (this.#isInBackoff(profileId)) {
      this.#log(logger, 'debug', 'Skipping remote profile sync during failure backoff', {
        profileId,
      })
      const fallback = await this.#loadFallback(profileId, ctx, logger)
      if (fallback !== undefined) {
        this.#syncedByProfile.set(profileId, fallback)
        return fallback
      }
      throw new BrowserDeckError(
        'REMOTE_SYNC_FAILED',
        'Remote profile sync is in failure backoff and no local fallback exists',
        { profileId, phase: 'remote-sync' },
      )
    }

    try {
      let payload = await this.#fetchWithSingleRecreate(profileId, ctx, logger)
      payload = await this.#alignVersion(payload, signal, logger)
      this.#backoffUntil.delete(profileId)
      await this.#persistAuthoritativeAndBackup(payload, ctx, logger)
      this.#syncedByProfile.set(profileId, payload)

      const safeProxyLog = formatSafeProxyForLog(payload.proxy)
      this.#log(logger, 'info', 'Synchronized remote profile metadata', {
        profileId,
        version: payload.version,
        ...(safeProxyLog !== undefined ? { proxy: safeProxyLog } : {}),
      })
      return payload
    } catch (error: unknown) {
      if (isAbortError(error, signal)) {
        throw BrowserDeckError.wrap(error, 'REMOTE_SYNC_FAILED', {
          profileId,
          phase: 'remote-sync',
          retryable: false,
        })
      }
      this.#recordFailure(profileId)
      const safeErrorMsg = redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      )
      this.#log(logger, 'warn', `Remote profile sync failed: ${safeErrorMsg}`, {
        profileId,
        error: safeErrorMsg,
      })
      const fallback = await this.#loadFallback(profileId, ctx, logger)
      if (fallback !== undefined) {
        this.#syncedByProfile.set(profileId, fallback)
        this.#log(logger, 'info', 'Serving local fallback profile after remote sync failure', {
          profileId,
          version: fallback.version,
        })
        return fallback
      }
      throw new BrowserDeckError(
        'REMOTE_SYNC_FAILED',
        `Remote profile sync failed: ${safeErrorMsg}`,
        { profileId, phase: 'remote-sync', cause: error },
      )
    }
  }

  async #fetchWithSingleRecreate(
    profileId: string,
    ctx: LaunchStrategyContext | undefined,
    logger: Logger,
  ): Promise<RemoteProfilePayload> {
    const signal = ctx?.signal
    let firstResult: RemoteProfilePayload | null = null
    let missingRemote = false

    try {
      firstResult = await this.#remoteAdapter.fetchProfile(profileId, signal)
      missingRemote = firstResult === null
    } catch (error: unknown) {
      if (!isNotFoundError(error)) throw error
      missingRemote = true
    }

    if (!missingRemote && firstResult !== null) return firstResult

    this.#log(logger, 'warn', 'Remote profile not found; recreating and retrying once', {
      profileId,
    })
    const localSeed = await this.#loadFallback(profileId, ctx, logger)
    const metadata = localSeed?.metadata ?? ctx?.launchOptions.metadata
    const proxy = ctx?.launchOptions.proxy ?? localSeed?.proxy
    await this.#remoteAdapter.createProfile(
      {
        profileId,
        version: this.#targetVersion ?? localSeed?.version ?? 1,
        ...(localSeed?.fingerprint !== undefined ? { fingerprint: localSeed.fingerprint } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(proxy !== undefined ? { proxy } : {}),
      },
      signal,
    )

    const retried = await this.#remoteAdapter.fetchProfile(profileId, signal)
    if (retried === null) {
      throw new BrowserDeckError(
        'REMOTE_SYNC_FAILED',
        'Remote profile remained unavailable after recreate and single retry',
        { profileId, phase: 'remote-sync:recreate' },
      )
    }
    return retried
  }

  async #alignVersion(
    payload: RemoteProfilePayload,
    signal: AbortSignal | undefined,
    logger: Logger,
  ): Promise<RemoteProfilePayload> {
    if (this.#targetVersion === undefined || payload.version === this.#targetVersion) {
      return payload
    }
    this.#log(logger, 'info', 'Aligning remote profile version', {
      profileId: payload.profileId,
      fromVersion: payload.version,
      toVersion: this.#targetVersion,
      direction: payload.version < this.#targetVersion ? 'upgrade' : 'downgrade',
    })
    return this.#remoteAdapter.updateProfile({ ...payload, version: this.#targetVersion }, signal)
  }

  async #persistAuthoritativeAndBackup(
    payload: RemoteProfilePayload,
    ctx: LaunchStrategyContext | undefined,
    logger: Logger,
  ): Promise<void> {
    const safeProxy = stripProxySecrets(payload.proxy)
    const nowIso = new Date(this.#now()).toISOString()

    if (ctx !== undefined) {
      await mkdir(ctx.launchOptions.userDataDir, { recursive: true })
      await atomicWriteJson(join(ctx.launchOptions.userDataDir, LOCAL_PROFILE_FILE_NAME), {
        profileId: payload.profileId,
        version: payload.version,
        ...(payload.fingerprint !== undefined ? { fingerprint: payload.fingerprint } : {}),
        ...(safeProxy !== undefined ? { proxy: safeProxy } : {}),
        ...(payload.metadata !== undefined ? { metadata: payload.metadata } : {}),
        syncedAt: nowIso,
      })
    }

    if (this.#profileStore === undefined) return

    try {
      const existing = await this.#profileStore.get(payload.profileId)
      const mergedMetadata: Record<string, unknown> = {
        ...(payload.metadata ?? {}),
        ...(payload.fingerprint !== undefined ? { fingerprint: payload.fingerprint } : {}),
      }
      await this.#profileStore.upsert({
        id: payload.profileId,
        engine: existing?.engine ?? ctx?.launchOptions.engine ?? 'chromium',
        userDataDir: ctx?.launchOptions.userDataDir ?? existing?.userDataDir ?? payload.profileId,
        ...(existing?.name !== undefined ? { name: existing.name } : {}),
        version: payload.version,
        ...(safeProxy !== undefined ? { proxy: safeProxy } : {}),
        ...(Object.keys(mergedMetadata).length > 0 ? { metadata: mergedMetadata } : {}),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      })
    } catch (error: unknown) {
      this.#log(logger, 'warn', 'ProfileStore backup upsert failed after local persist', {
        profileId: payload.profileId,
        error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
      })
    }
  }

  async #loadFallback(
    profileId: string,
    ctx: LaunchStrategyContext | undefined,
    logger: Logger,
  ): Promise<RemoteProfilePayload | undefined> {
    if (ctx !== undefined) {
      try {
        const content = await readFile(
          join(ctx.launchOptions.userDataDir, LOCAL_PROFILE_FILE_NAME),
          'utf8',
        )
        const parsed = parsePersistedPayload(JSON.parse(content), profileId)
        if (parsed !== undefined) return parsed
      } catch {
        // Local folder file missing or corrupt; fall through to ProfileStore backup.
      }
    }
    if (this.#profileStore === undefined) return undefined

    try {
      const stored = await this.#profileStore.get(profileId)
      return stored !== undefined ? recordToPayload(stored, this.#targetVersion ?? 1) : undefined
    } catch (error: unknown) {
      this.#log(logger, 'warn', 'Failed to read ProfileStore backup', {
        profileId,
        error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
      })
      return undefined
    }
  }

  #resolveActiveProxy(ctx: LaunchStrategyContext): ParsedProxy | undefined {
    return this.#useLocalTunnel ? (ctx.effectiveProxy ?? ctx.upstreamProxy) : ctx.upstreamProxy
  }

  #isInBackoff(profileId: string): boolean {
    const retryAt = this.#backoffUntil.get(profileId)
    if (retryAt === undefined) return false
    if (this.#now() < retryAt) return true
    this.#backoffUntil.delete(profileId)
    return false
  }

  #recordFailure(profileId: string): void {
    const now = this.#now()
    this.#backoffUntil.set(profileId, now + this.#failureBackoffMs)
    if (this.#backoffUntil.size > MAX_BACKOFF_ENTRIES) {
      for (const [key, retryAt] of this.#backoffUntil) {
        if (retryAt <= now) this.#backoffUntil.delete(key)
      }
    }
  }

  #resolveLogger(ctx: LaunchStrategyContext | undefined): Logger {
    return this.#logger ?? ctx?.logger ?? NOOP_LOGGER
  }

  #log(
    logger: Logger,
    level: keyof Logger,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    const safeContext =
      context !== undefined
        ? (sanitizeLogValue(context, 0) as Readonly<Record<string, unknown>>)
        : undefined
    logger[level](redactProxyCredentials(message), safeContext)
  }
}
