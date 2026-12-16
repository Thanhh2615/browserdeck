import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import { BrowserDeckError, isBrowserDeckError } from '../errors.js'

const DEFAULT_STALE_MS = 30_000
const DEFAULT_HEARTBEAT_MS = 10_000
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_POLL_INTERVAL_MS = 100
const RECLAIM_LOCK_STALE_MS = 5_000

/** Configuration options for cross-process profile locking. */
export interface ProfileLockOptions {
  readonly lockDir?: string | undefined
  readonly staleMs?: number | undefined
  readonly heartbeatMs?: number | undefined
  readonly timeoutMs?: number | undefined
  readonly pollIntervalMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly logger?: Logger | undefined
  readonly isProcessAlive?: ((pid: number) => boolean) | undefined
  readonly now?: (() => number) | undefined
}

/** Acquired profile lock handle carrying its lock path, unique token, and release callback. */
export interface ProfileLockHandle {
  readonly lockFilePath: string
  readonly ownerToken: string
  readonly release: () => Promise<void>
}

interface LockFilePayload {
  readonly version: 1
  readonly pid: number
  readonly ownerToken: string
  readonly target?: string | undefined
  readonly createdAt?: number | undefined
  readonly updatedAt: number
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined
  }
  return undefined
}

function readOwnProp(target: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(target, key) ? Reflect.get(target, key) : undefined
}

/**
 * Normalizes a profile path or target key for deterministic cross-process lock hashing.
 * Converts path separators to `/`, strips trailing separators, and lowercases on `win32`.
 */
export function normalizeLockTargetKey(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = target.trim()
  if (trimmed.length === 0) {
    return ''
  }
  if (platform === 'win32') {
    let normalized = win32.normalize(trimmed).replace(/\\/g, '/').replace(/\/+$/, '')
    if (/^[a-zA-Z]:$/.test(normalized)) {
      normalized = `${normalized}/`
    }
    return normalized.toLowerCase()
  }
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/')).replace(/\/+$/, '')
  return normalized.length === 0 ? '/' : normalized
}

/** Checks PID liveness via signal `0`: treats `EPERM` as alive and `ESRCH` as dead. */
export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return getErrnoCode(error) !== 'ESRCH'
  }
}

function parseLockFilePayload(raw: string): LockFilePayload | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }

  const version = readOwnProp(parsed, 'version')
  const pid = readOwnProp(parsed, 'pid')
  const ownerToken = readOwnProp(parsed, 'ownerToken')
  const updatedAt = readOwnProp(parsed, 'updatedAt')
  const target = readOwnProp(parsed, 'target')
  const createdAt = readOwnProp(parsed, 'createdAt')

  if (
    version !== 1 ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof ownerToken !== 'string' ||
    ownerToken.trim().length === 0 ||
    typeof updatedAt !== 'number' ||
    !Number.isFinite(updatedAt) ||
    (target !== undefined && typeof target !== 'string') ||
    (createdAt !== undefined && (typeof createdAt !== 'number' || !Number.isFinite(createdAt)))
  ) {
    return null
  }
  return { version: 1, pid, ownerToken, target, createdAt, updatedAt }
}

function createAbortError(signal: AbortSignal): BrowserDeckError {
  return isBrowserDeckError(signal.reason)
    ? signal.reason
    : new BrowserDeckError('LOCK_ERROR', 'Profile lock acquisition aborted', {
        phase: 'profile-lock',
        cause: signal.reason,
      })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw createAbortError(signal)
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(createAbortError(signal))
  }
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(
        signal !== undefined
          ? createAbortError(signal)
          : new BrowserDeckError('LOCK_ERROR', 'Profile lock acquisition aborted'),
      )
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (error: unknown) {
    if (getErrnoCode(error) !== 'ENOENT') {
      throw error
    }
  }
}

type ExistingLockState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'stale-corrupt'; readonly corruptAgeMs: number }
  | { readonly kind: 'stale-dead'; readonly payload: LockFilePayload; readonly lockAgeMs: number }

async function inspectExistingLock(
  lockFilePath: string,
  staleMs: number,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
): Promise<ExistingLockState> {
  let raw: string
  let fileMtimeMs: number
  try {
    const [content, fileStat] = await Promise.all([
      readFile(lockFilePath, 'utf8'),
      stat(lockFilePath),
    ])
    raw = content
    fileMtimeMs = fileStat.mtimeMs
  } catch (error: unknown) {
    return getErrnoCode(error) === 'ENOENT' ? { kind: 'missing' } : { kind: 'busy' }
  }

  const payload = parseLockFilePayload(raw)
  if (payload === null) {
    const corruptAgeMs = now() - fileMtimeMs
    return corruptAgeMs > staleMs ? { kind: 'stale-corrupt', corruptAgeMs } : { kind: 'busy' }
  }

  const lockAgeMs = now() - payload.updatedAt
  if (lockAgeMs <= staleMs || isProcessAlive(payload.pid)) {
    return { kind: 'busy' }
  }
  return { kind: 'stale-dead', payload, lockAgeMs }
}

async function isReclaimGuardStale(reclaimPath: string, now: () => number): Promise<boolean> {
  try {
    const [raw, fileStat] = await Promise.all([
      readFile(reclaimPath, 'utf8'),
      stat(reclaimPath),
    ])
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const createdAt = readOwnProp(parsed, 'createdAt')
      if (typeof createdAt === 'number' && Number.isFinite(createdAt)) {
        return now() - createdAt > RECLAIM_LOCK_STALE_MS
      }
    }
    return Date.now() - fileStat.mtimeMs > RECLAIM_LOCK_STALE_MS
  } catch (error: unknown) {
    return getErrnoCode(error) === 'ENOENT'
  }
}

async function acquireReclaimGuard(reclaimPath: string, now: () => number): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(reclaimPath, 'wx')
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: now() }), 'utf8')
      } finally {
        await handle.close().catch(() => undefined)
      }
      return true
    } catch (error: unknown) {
      if (getErrnoCode(error) !== 'EEXIST') {
        return false
      }
      if (attempt === 0 && (await isReclaimGuardStale(reclaimPath, now))) {
        await safeUnlink(reclaimPath).catch(() => undefined)
        continue
      }
      return false
    }
  }
  return false
}

async function tryReclaimExistingLock(
  lockFilePath: string,
  staleMs: number,
  isProcessAlive: (pid: number) => boolean,
  now: () => number,
  logger: Logger,
): Promise<'retry-now' | 'wait'> {
  const initial = await inspectExistingLock(lockFilePath, staleMs, isProcessAlive, now)
  if (initial.kind === 'missing') {
    return 'retry-now'
  }
  if (initial.kind === 'busy') {
    return 'wait'
  }

  const reclaimPath = `${lockFilePath}.reclaim`
  if (!(await acquireReclaimGuard(reclaimPath, now))) {
    return 'wait'
  }

  try {
    const current = await inspectExistingLock(lockFilePath, staleMs, isProcessAlive, now)
    if (current.kind === 'missing') {
      return 'retry-now'
    }
    if (initial.kind === 'stale-corrupt' && current.kind === 'stale-corrupt') {
      logger.warn('Reclaiming stale corrupted profile lock file', {
        lockFilePath,
        corruptAgeMs: current.corruptAgeMs,
      })
      await safeUnlink(lockFilePath).catch(() => undefined)
      return 'retry-now'
    }
    if (
      initial.kind === 'stale-dead' &&
      current.kind === 'stale-dead' &&
      current.payload.ownerToken === initial.payload.ownerToken
    ) {
      logger.warn('Stealing stale profile lock from dead owner PID', {
        lockFilePath,
        pid: current.payload.pid,
        lockAgeMs: current.lockAgeMs,
      })
      await safeUnlink(lockFilePath).catch(() => undefined)
      return 'retry-now'
    }
    return 'wait'
  } finally {
    await safeUnlink(reclaimPath).catch(() => undefined)
  }
}

async function writeExclusiveLockFile(
  lockFilePath: string,
  payload: LockFilePayload,
): Promise<void> {
  const handle = await open(lockFilePath, 'wx')
  try {
    await handle.writeFile(JSON.stringify(payload), 'utf8')
  } catch (error: unknown) {
    await handle.close().catch(() => undefined)
    await safeUnlink(lockFilePath).catch(() => undefined)
    throw error
  }
  await handle.close()
}

function createLockHandle(
  lockFilePath: string,
  ownerToken: string,
  normalizedKey: string,
  createdAt: number,
  heartbeatMs: number,
  now: () => number,
  logger: Logger,
): ProfileLockHandle {
  let released = false
  let heartbeatInFlight: Promise<void> | null = null
  let releasePromise: Promise<void> | null = null

  const refreshHeartbeat = async (): Promise<void> => {
    if (released) {
      return
    }
    const tmpPath = `${lockFilePath}.${ownerToken}.tmp`
    try {
      const current = parseLockFilePayload(await readFile(lockFilePath, 'utf8'))
      if (current === null || current.ownerToken !== ownerToken || released) {
        return
      }
      const nextPayload: LockFilePayload = {
        version: 1,
        pid: process.pid,
        ownerToken,
        target: normalizedKey,
        createdAt,
        updatedAt: now(),
      }
      await writeFile(tmpPath, JSON.stringify(nextPayload), 'utf8')
      if (released) {
        await safeUnlink(tmpPath).catch(() => undefined)
        return
      }
      await rename(tmpPath, lockFilePath)
    } catch (error: unknown) {
      await safeUnlink(tmpPath).catch(() => undefined)
      if (getErrnoCode(error) !== 'ENOENT') {
        logger.debug('Profile lock heartbeat update skipped', {
          lockFilePath,
          error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
        })
      }
    }
  }

  let heartbeatTimer: NodeJS.Timeout | null = null
  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (released || heartbeatInFlight !== null) {
        return
      }
      const tick = refreshHeartbeat().finally(() => {
        if (heartbeatInFlight === tick) {
          heartbeatInFlight = null
        }
      })
      heartbeatInFlight = tick
    }, heartbeatMs)
    heartbeatTimer.unref()
  }

  const release = (): Promise<void> => {
    if (releasePromise !== null) {
      return releasePromise
    }
    releasePromise = (async (): Promise<void> => {
      released = true
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
      if (heartbeatInFlight !== null) {
        await heartbeatInFlight.catch(() => undefined)
      }
      try {
        const parsed = parseLockFilePayload(await readFile(lockFilePath, 'utf8'))
        if (parsed === null || parsed.ownerToken !== ownerToken) {
          logger.warn('Refusing to unlink profile lock owned by a different token', { lockFilePath })
          return
        }
        await safeUnlink(lockFilePath)
      } catch (error: unknown) {
        if (getErrnoCode(error) !== 'ENOENT') {
          logger.warn('Failed to release profile lock', {
            lockFilePath,
            error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
          })
        }
      }
    })()
    return releasePromise
  }

  return { lockFilePath, ownerToken, release }
}

/**
 * Acquires an exclusive cross-process file lock for `targetKey` using atomic `'wx'` creation,
 * schema validation, live-PID safe stale stealing, heartbeat refreshes, and owner-token release.
 */
export async function acquireProfileLock(
  targetKey: string,
  options?: ProfileLockOptions,
): Promise<ProfileLockHandle> {
  const normalizedKey = normalizeLockTargetKey(targetKey)
  if (normalizedKey.length === 0) {
    throw new BrowserDeckError('INVALID_CONFIG', 'Profile lock target key must not be empty', {
      phase: 'profile-lock',
    })
  }

  const lockDir = options?.lockDir ?? join(tmpdir(), 'browserdeck-locks')
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const isProcessAlive = options?.isProcessAlive ?? defaultIsProcessAlive
  const now = options?.now ?? Date.now
  const signal = options?.signal
  const logger = options?.logger ?? NOOP_LOGGER

  throwIfAborted(signal)

  const hash = createHash('sha256').update(normalizedKey).digest('hex')
  const lockFilePath = join(lockDir, `${hash}.lock`)
  await mkdir(lockDir, { recursive: true })

  const deadline = now() + timeoutMs
  let retriedAfterReclaim = false

  while (true) {
    throwIfAborted(signal)

    const ownerToken = randomUUID()
    const timestamp = now()
    const payload: LockFilePayload = {
      version: 1,
      pid: process.pid,
      ownerToken,
      target: normalizedKey,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    try {
      await writeExclusiveLockFile(lockFilePath, payload)
      return createLockHandle(
        lockFilePath,
        ownerToken,
        normalizedKey,
        timestamp,
        heartbeatMs,
        now,
        logger,
      )
    } catch (error: unknown) {
      if (getErrnoCode(error) !== 'EEXIST') {
        throw BrowserDeckError.wrap(error, 'LOCK_ERROR', {
          phase: 'profile-lock',
          details: { lockFilePath },
        })
      }

      const action = await tryReclaimExistingLock(lockFilePath, staleMs, isProcessAlive, now, logger)
      const remainingMs = deadline - now()

      if (action === 'retry-now' && (remainingMs > 0 || !retriedAfterReclaim)) {
        retriedAfterReclaim = true
        continue
      }
      if (remainingMs <= 0) {
        break
      }
      await abortableSleep(Math.min(pollIntervalMs, remainingMs), signal)
    }
  }

  throw new BrowserDeckError(
    'LOCK_TIMEOUT',
    `Timed out waiting for profile lock after ${timeoutMs}ms`,
    { phase: 'profile-lock', details: { lockFilePath, timeoutMs } },
  )
}
