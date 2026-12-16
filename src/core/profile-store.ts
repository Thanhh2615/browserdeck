import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ProfileListOptions, ProfileStore } from '../contracts/adapter.js'
import type { BrowserEngineKind, ProfileRecord, ProxyConfig } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'

/** Default page size applied by `ProfileStore.list`. */
export const DEFAULT_PROFILE_LIST_LIMIT = 20

/** Hard upper bound enforced on `ProfileStore.list` page sizes. */
export const MAX_PROFILE_LIST_LIMIT = 50

const VALID_ENGINES: ReadonlySet<string> = new Set<BrowserEngineKind>([
  'chrome',
  'chromium',
  'edge',
  'brave',
  'opera',
  'custom',
])

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined
  }
  return undefined
}

function clampPagination(options?: ProfileListOptions): { readonly limit: number; readonly offset: number } {
  const rawLimit = options?.limit
  const limit =
    rawLimit !== undefined && Number.isFinite(rawLimit)
      ? Math.min(MAX_PROFILE_LIST_LIMIT, Math.max(1, Math.floor(rawLimit)))
      : DEFAULT_PROFILE_LIST_LIMIT

  const rawOffset = options?.offset
  const offset =
    rawOffset !== undefined && Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0

  return { limit, offset }
}

function cloneValue<T>(value: T): T {
  return structuredClone(value)
}

function cloneProfileRecord(record: ProfileRecord): ProfileRecord {
  const proxy: ProxyConfig | string | undefined =
    record.proxy === undefined
      ? undefined
      : typeof record.proxy === 'string'
        ? record.proxy
        : { ...record.proxy }

  return {
    id: record.id,
    engine: record.engine,
    userDataDir: record.userDataDir,
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.version !== undefined ? { version: record.version } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    ...(record.metadata !== undefined ? { metadata: cloneValue(record.metadata) } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function compareProfiles(a: ProfileRecord, b: ProfileRecord): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? -1 : 1
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1
  }
  return 0
}

function validateRecordInput(record: ProfileRecord): ProfileRecord {
  if (
    record.id.trim().length === 0 ||
    !VALID_ENGINES.has(record.engine) ||
    record.userDataDir.trim().length === 0 ||
    record.createdAt.trim().length === 0 ||
    record.updatedAt.trim().length === 0
  ) {
    throw new BrowserDeckError('PROFILE_STORE_ERROR', 'Invalid profile record payload', {
      profileId: record.id,
      phase: 'profile-store',
    })
  }
  return cloneProfileRecord(record)
}

function parseStoredProfile(raw: unknown): ProfileRecord {
  if (!isPlainRecord(raw)) {
    throw new BrowserDeckError('PROFILE_STORE_ERROR', 'Stored profile entry must be an object', {
      phase: 'profile-store',
    })
  }
  const id = raw['id']
  const engine = raw['engine']
  const userDataDir = raw['userDataDir']
  const createdAt = raw['createdAt']
  const updatedAt = raw['updatedAt']
  const name = raw['name']
  const version = raw['version']
  const proxy = raw['proxy']
  const metadata = raw['metadata']

  if (
    typeof id !== 'string' ||
    id.trim().length === 0 ||
    typeof engine !== 'string' ||
    !VALID_ENGINES.has(engine) ||
    typeof userDataDir !== 'string' ||
    userDataDir.trim().length === 0 ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string' ||
    (name !== undefined && typeof name !== 'string') ||
    (version !== undefined && (typeof version !== 'number' || !Number.isFinite(version))) ||
    (metadata !== undefined && !isPlainRecord(metadata))
  ) {
    throw new BrowserDeckError('PROFILE_STORE_ERROR', 'Corrupt profile record schema in JSON store', {
      phase: 'profile-store',
    })
  }

  let normalizedProxy: ProxyConfig | string | undefined
  if (proxy !== undefined) {
    if (typeof proxy === 'string') {
      normalizedProxy = proxy
    } else if (
      isPlainRecord(proxy) &&
      typeof proxy['host'] === 'string' &&
      typeof proxy['port'] === 'number'
    ) {
      normalizedProxy = cloneValue(proxy) as unknown as ProxyConfig
    } else {
      throw new BrowserDeckError('PROFILE_STORE_ERROR', 'Corrupt proxy field in JSON profile store', {
        phase: 'profile-store',
      })
    }
  }

  return cloneProfileRecord({
    id,
    engine: engine as BrowserEngineKind,
    userDataDir,
    ...(name !== undefined ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(normalizedProxy !== undefined ? { proxy: normalizedProxy } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    createdAt,
    updatedAt,
  })
}

/**
 * In-memory `ProfileStore` backed by an ES `#private` Map with defensive cloning
 * and deterministic `updatedAt DESC, id ASC` bounded pagination.
 */
export class MemoryProfileStore implements ProfileStore {
  readonly #records = new Map<string, ProfileRecord>()

  async initialize(): Promise<void> {
    // No external state to load.
  }

  async get(profileId: string): Promise<ProfileRecord | undefined> {
    const existing = this.#records.get(profileId)
    return existing !== undefined ? cloneProfileRecord(existing) : undefined
  }

  async upsert(record: ProfileRecord): Promise<ProfileRecord> {
    const stored = validateRecordInput(record)
    this.#records.set(stored.id, stored)
    return cloneProfileRecord(stored)
  }

  async list(options?: ProfileListOptions): Promise<readonly ProfileRecord[]> {
    const { limit, offset } = clampPagination(options)
    return Array.from(this.#records.values())
      .sort(compareProfiles)
      .slice(offset, offset + limit)
      .map(cloneProfileRecord)
  }

  async delete(profileId: string): Promise<boolean> {
    return this.#records.delete(profileId)
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}

/**
 * File-backed JSON `ProfileStore` with serialized write queueing and atomic
 * temp-file + rename persistence.
 */
export class JsonFileProfileStore implements ProfileStore {
  readonly #filePath: string
  readonly #records = new Map<string, ProfileRecord>()
  #initialized = false
  #initPromise: Promise<void> | null = null
  #writeQueue: Promise<void> = Promise.resolve()

  constructor(filePath: string) {
    if (filePath.trim().length === 0) {
      throw new BrowserDeckError('INVALID_CONFIG', 'JsonFileProfileStore filePath must not be empty', {
        phase: 'profile-store',
      })
    }
    this.#filePath = filePath
  }

  /** Loads existing profiles from disk if present; rejects corrupt JSON with `PROFILE_STORE_ERROR`. */
  async initialize(): Promise<void> {
    if (this.#initialized) {
      return
    }
    if (this.#initPromise !== null) {
      return this.#initPromise
    }

    const task = this.#loadFromDisk().finally(() => {
      if (this.#initPromise === task) {
        this.#initPromise = null
      }
    })
    this.#initPromise = task
    return task
  }

  async get(profileId: string): Promise<ProfileRecord | undefined> {
    await this.initialize()
    const existing = this.#records.get(profileId)
    return existing !== undefined ? cloneProfileRecord(existing) : undefined
  }

  async upsert(record: ProfileRecord): Promise<ProfileRecord> {
    await this.initialize()
    const stored = validateRecordInput(record)
    return this.#enqueueWrite(
      () => {
        const previous = this.#records.get(stored.id)
        this.#records.set(stored.id, stored)
        return {
          result: cloneProfileRecord(stored),
          rollback: (): void => {
            if (previous !== undefined) {
              this.#records.set(stored.id, previous)
            } else {
              this.#records.delete(stored.id)
            }
          },
          shouldPersist: true,
        }
      },
    )
  }

  async list(options?: ProfileListOptions): Promise<readonly ProfileRecord[]> {
    await this.initialize()
    const { limit, offset } = clampPagination(options)
    return Array.from(this.#records.values())
      .sort(compareProfiles)
      .slice(offset, offset + limit)
      .map(cloneProfileRecord)
  }

  async delete(profileId: string): Promise<boolean> {
    await this.initialize()
    return this.#enqueueWrite(() => {
      const previous = this.#records.get(profileId)
      if (previous === undefined) {
        return { result: false, rollback: (): void => undefined, shouldPersist: false }
      }
      this.#records.delete(profileId)
      return {
        result: true,
        rollback: (): void => {
          this.#records.set(profileId, previous)
        },
        shouldPersist: true,
      }
    })
  }

  async close(): Promise<void> {
    await this.#writeQueue.catch(() => undefined)
  }

  async #loadFromDisk(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.#filePath, 'utf8')
    } catch (error: unknown) {
      if (getErrnoCode(error) === 'ENOENT') {
        this.#initialized = true
        return
      }
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', {
        phase: 'profile-store',
        details: { filePath: this.#filePath },
      })
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error: unknown) {
      throw new BrowserDeckError('PROFILE_STORE_ERROR', 'Failed to parse JSON profile store', {
        phase: 'profile-store',
        details: { filePath: this.#filePath },
        cause: error,
      })
    }

    const entries: unknown = Array.isArray(parsed)
      ? parsed
      : isPlainRecord(parsed) && Array.isArray(parsed['profiles'])
        ? parsed['profiles']
        : undefined

    if (!Array.isArray(entries)) {
      throw new BrowserDeckError('PROFILE_STORE_ERROR', 'Invalid JSON profile store root format', {
        phase: 'profile-store',
        details: { filePath: this.#filePath },
      })
    }

    this.#records.clear()
    for (const item of entries) {
      const record = parseStoredProfile(item)
      this.#records.set(record.id, record)
    }
    this.#initialized = true
  }

  #enqueueWrite<T>(
    mutate: () => { readonly result: T; readonly rollback: () => void; readonly shouldPersist: boolean },
  ): Promise<T> {
    const execute = async (): Promise<T> => {
      const { result, rollback, shouldPersist } = mutate()
      if (!shouldPersist) {
        return result
      }
      try {
        await this.#persistAtomic()
        return result
      } catch (error: unknown) {
        rollback()
        throw error
      }
    }
    const run = this.#writeQueue.then(execute, execute)
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async #persistAtomic(): Promise<void> {
    const tmpPath = `${this.#filePath}.${randomUUID()}.tmp`
    const payload = JSON.stringify(
      { version: 1, profiles: Array.from(this.#records.values()).sort(compareProfiles) },
      null,
      2,
    )
    try {
      await mkdir(dirname(this.#filePath), { recursive: true })
      await writeFile(tmpPath, `${payload}\n`, 'utf8')
      await rename(tmpPath, this.#filePath)
    } catch (error: unknown) {
      await unlink(tmpPath).catch(() => undefined)
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', {
        phase: 'profile-store',
        details: { filePath: this.#filePath },
      })
    }
  }
}
