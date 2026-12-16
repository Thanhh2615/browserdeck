import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import type {
  BrowserEngineKind,
  ProfileListOptions,
  ProfileRecord,
  ProfileStore,
  ProxyConfig,
  ProxyProtocol,
} from '../contracts/index.js'
import { BrowserDeckError } from '../errors.js'

/** Default number of profile records returned by `SqliteProfileStore.list`. */
export const DEFAULT_SQLITE_LIST_LIMIT = 20

/** Hard upper bound for `SqliteProfileStore.list` page size. */
export const MAX_SQLITE_LIST_LIMIT = 50

const DEFAULT_BUSY_TIMEOUT_MS = 5000

const VALID_ENGINE_KINDS: ReadonlySet<string> = new Set<BrowserEngineKind>([
  'chrome',
  'chromium',
  'edge',
  'brave',
  'opera',
  'custom',
])

const VALID_PROXY_PROTOCOLS: ReadonlySet<string> = new Set<ProxyProtocol>([
  'http',
  'https',
  'socks4',
  'socks4a',
  'socks5',
  'socks5h',
])

const PROFILE_COLUMNS =
  'id, engine, user_data_dir, name, version, proxy_json, metadata_json, created_at, updated_at'

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL,
  user_data_dir TEXT NOT NULL,
  name TEXT,
  version INTEGER,
  proxy_json TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_profiles_updated_at_id
  ON profiles (updated_at DESC, id ASC);
`

const SELECT_BY_ID_SQL = `SELECT ${PROFILE_COLUMNS} FROM profiles WHERE id = ?`

const LIST_SQL = `SELECT ${PROFILE_COLUMNS} FROM profiles ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`

const UPSERT_SQL = `
INSERT INTO profiles (${PROFILE_COLUMNS})
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  engine = excluded.engine,
  user_data_dir = excluded.user_data_dir,
  name = excluded.name,
  version = excluded.version,
  proxy_json = excluded.proxy_json,
  metadata_json = excluded.metadata_json,
  updated_at = excluded.updated_at
`

const DELETE_BY_ID_SQL = 'DELETE FROM profiles WHERE id = ?'

/** Configuration options for `SqliteProfileStore`. */
export interface SqliteProfileStoreOptions {
  readonly filePath: string
  readonly busyTimeoutMs?: number | undefined
  readonly readonly?: boolean | undefined
}

interface ProfileRow {
  readonly id: string
  readonly engine: string
  readonly user_data_dir: string
  readonly name: string | null
  readonly version: number | null
  readonly proxy_json: string | null
  readonly metadata_json: string | null
  readonly created_at: string
  readonly updated_at: string
}

type UpsertParams = [
  id: string,
  engine: BrowserEngineKind,
  userDataDir: string,
  name: string | null,
  version: number | null,
  proxyJson: string | null,
  metadataJson: string | null,
  createdAt: string,
  updatedAt: string,
]

interface StoreHandles {
  readonly db: Database.Database
  readonly selectById: Database.Statement<[string], ProfileRow>
  readonly list: Database.Statement<[number, number], ProfileRow>
  readonly upsertTxn: Database.Transaction<(params: UpsertParams) => ProfileRow | undefined> | null
  readonly deleteTxn: Database.Transaction<(profileId: string) => boolean> | null
}

function storeError(
  message: string,
  phase: string,
  profileId?: string,
  cause?: unknown,
): BrowserDeckError {
  return new BrowserDeckError('PROFILE_STORE_ERROR', message, {
    phase,
    ...(profileId !== undefined ? { profileId } : {}),
    ...(cause !== undefined ? { cause } : {}),
  })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBrowserEngineKind(value: unknown): value is BrowserEngineKind {
  return typeof value === 'string' && VALID_ENGINE_KINDS.has(value)
}

function isProxyProtocol(value: unknown): value is ProxyProtocol {
  return typeof value === 'string' && VALID_PROXY_PROTOCOLS.has(value)
}

function normalizeLimit(rawLimit: number | undefined): number {
  if (rawLimit === undefined || Number.isNaN(rawLimit)) {
    return DEFAULT_SQLITE_LIST_LIMIT
  }
  if (rawLimit === Number.POSITIVE_INFINITY) {
    return MAX_SQLITE_LIST_LIMIT
  }
  if (rawLimit === Number.NEGATIVE_INFINITY) {
    return 1
  }
  return Math.min(MAX_SQLITE_LIST_LIMIT, Math.max(1, Math.trunc(rawLimit)))
}

function normalizeOffset(rawOffset: number | undefined): number {
  if (rawOffset === undefined || !Number.isFinite(rawOffset)) {
    return 0
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(rawOffset)))
}

function parseJsonColumn(rawJson: string, column: string, profileId: string): unknown {
  try {
    return JSON.parse(rawJson)
  } catch (error) {
    throw storeError(`Corrupt ${column} in profile store`, 'deserialize', profileId, error)
  }
}

function validateProxyConfig(value: unknown, profileId: string, phase: string): ProxyConfig {
  if (!isPlainRecord(value)) {
    throw storeError('Invalid proxy configuration object', phase, profileId)
  }
  const { host, port, protocol, username, password } = value
  if (typeof host !== 'string' || host.trim().length === 0) {
    throw storeError('Invalid proxy host in profile record', phase, profileId)
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw storeError('Invalid proxy port in profile record', phase, profileId)
  }
  if (protocol !== undefined && !isProxyProtocol(protocol)) {
    throw storeError('Invalid proxy protocol in profile record', phase, profileId)
  }
  if (username !== undefined && typeof username !== 'string') {
    throw storeError('Invalid proxy username in profile record', phase, profileId)
  }
  if (password !== undefined && typeof password !== 'string') {
    throw storeError('Invalid proxy password in profile record', phase, profileId)
  }

  return {
    ...(protocol !== undefined ? { protocol } : {}),
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  }
}

function serializeProxy(proxy: ProxyConfig | string | undefined, profileId: string): string | null {
  if (proxy === undefined) {
    return null
  }
  if (typeof proxy === 'string') {
    if (proxy.trim().length === 0) {
      throw storeError('Proxy string must be non-empty', 'upsert', profileId)
    }
    return JSON.stringify(proxy)
  }
  return JSON.stringify(validateProxyConfig(proxy, profileId, 'upsert'))
}

function deserializeProxy(
  rawJson: string | null,
  profileId: string,
): ProxyConfig | string | undefined {
  if (rawJson === null) {
    return undefined
  }
  const parsed = parseJsonColumn(rawJson, 'proxy_json', profileId)
  if (typeof parsed === 'string') {
    if (parsed.trim().length === 0) {
      throw storeError('Empty proxy_json string in profile store', 'deserialize', profileId)
    }
    return parsed
  }
  return validateProxyConfig(parsed, profileId, 'deserialize')
}

function serializeMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  profileId: string,
): string | null {
  if (metadata === undefined) {
    return null
  }
  if (!isPlainRecord(metadata)) {
    throw storeError('Profile metadata must be a plain object', 'upsert', profileId)
  }
  try {
    return JSON.stringify(metadata)
  } catch (error) {
    throw storeError('Failed to serialize profile metadata', 'upsert', profileId, error)
  }
}

function deserializeMetadata(
  rawJson: string | null,
  profileId: string,
): Readonly<Record<string, unknown>> | undefined {
  if (rawJson === null) {
    return undefined
  }
  const parsed = parseJsonColumn(rawJson, 'metadata_json', profileId)
  if (!isPlainRecord(parsed)) {
    throw storeError('Invalid metadata_json object in profile store', 'deserialize', profileId)
  }
  return parsed
}

function rowToProfileRecord(row: ProfileRow): ProfileRecord {
  if (!isBrowserEngineKind(row.engine)) {
    throw storeError('Invalid engine value in profile store', 'deserialize', row.id)
  }
  if (row.version !== null && !Number.isInteger(row.version)) {
    throw storeError('Invalid version value in profile store', 'deserialize', row.id)
  }
  const proxy = deserializeProxy(row.proxy_json, row.id)
  const metadata = deserializeMetadata(row.metadata_json, row.id)

  return {
    id: row.id,
    engine: row.engine,
    userDataDir: row.user_data_dir,
    ...(row.name !== null ? { name: row.name } : {}),
    ...(row.version !== null ? { version: row.version } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function buildUpsertParams(record: ProfileRecord): UpsertParams {
  if (record.id.trim().length === 0) {
    throw storeError('Profile id must be a non-empty string', 'upsert')
  }
  if (!isBrowserEngineKind(record.engine)) {
    throw storeError('Unsupported browser engine kind', 'upsert', record.id)
  }
  if (record.userDataDir.trim().length === 0) {
    throw storeError('Profile userDataDir must be non-empty', 'upsert', record.id)
  }
  if (record.createdAt.trim().length === 0 || record.updatedAt.trim().length === 0) {
    throw storeError('Profile timestamps must be non-empty', 'upsert', record.id)
  }
  if (record.version !== undefined && !Number.isInteger(record.version)) {
    throw storeError('Profile version must be an integer', 'upsert', record.id)
  }

  return [
    record.id,
    record.engine,
    record.userDataDir,
    record.name ?? null,
    record.version ?? null,
    serializeProxy(record.proxy, record.id),
    serializeMetadata(record.metadata, record.id),
    record.createdAt,
    record.updatedAt,
  ]
}

/** Lightweight, parameterized WAL-mode SQLite implementation of `ProfileStore`. */
export class SqliteProfileStore implements ProfileStore {
  readonly #filePath: string
  readonly #busyTimeoutMs: number
  readonly #readonly: boolean
  #closed = false
  #handles: StoreHandles | null = null
  #initPromise: Promise<void> | null = null

  constructor(options: SqliteProfileStoreOptions) {
    if (options.filePath.trim().length === 0) {
      throw storeError('SQLite filePath must be a non-empty string', 'constructor')
    }
    const timeout = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw storeError('SQLite busyTimeoutMs must be a non-negative finite number', 'constructor')
    }
    this.#filePath = options.filePath
    this.#busyTimeoutMs = Math.trunc(timeout)
    this.#readonly = options.readonly ?? false
  }

  async initialize(): Promise<void> {
    if (this.#closed) {
      throw storeError('SqliteProfileStore has already been closed', 'initialize')
    }
    if (this.#handles !== null) {
      return
    }
    if (this.#initPromise !== null) {
      return this.#initPromise
    }

    const initPromise = this.#runInitialize()
    this.#initPromise = initPromise
    try {
      await initPromise
    } finally {
      if (this.#initPromise === initPromise) {
        this.#initPromise = null
      }
    }
  }

  async #runInitialize(): Promise<void> {
    let db: Database.Database | null = null
    try {
      if (!this.#readonly && this.#filePath !== ':memory:') {
        await mkdir(dirname(this.#filePath), { recursive: true })
      }
      if (this.#closed) {
        throw storeError('SqliteProfileStore has already been closed', 'initialize')
      }
      db = new Database(this.#filePath, {
        readonly: this.#readonly,
        timeout: this.#busyTimeoutMs,
      })

      db.pragma(`busy_timeout = ${this.#busyTimeoutMs}`)
      db.pragma('foreign_keys = ON')

      if (!this.#readonly) {
        if (this.#filePath !== ':memory:') {
          db.pragma('journal_mode = WAL')
        }
        db.exec(CREATE_SCHEMA_SQL)
      }

      const selectById = db.prepare<[string], ProfileRow>(SELECT_BY_ID_SQL)
      const list = db.prepare<[number, number], ProfileRow>(LIST_SQL)
      let upsertTxn: StoreHandles['upsertTxn'] = null
      let deleteTxn: StoreHandles['deleteTxn'] = null

      if (!this.#readonly) {
        const upsertStmt = db.prepare<UpsertParams>(UPSERT_SQL)
        const deleteStmt = db.prepare<[string]>(DELETE_BY_ID_SQL)
        upsertTxn = db.transaction((params: UpsertParams): ProfileRow | undefined => {
          upsertStmt.run(...params)
          return selectById.get(params[0])
        })
        deleteTxn = db.transaction((profileId: string): boolean => {
          return deleteStmt.run(profileId).changes > 0
        })
      }

      this.#handles = { db, selectById, list, upsertTxn, deleteTxn }
    } catch (error) {
      if (db !== null && db.open) {
        try {
          db.close()
        } catch {
          // Ignore secondary close errors during failed initialization.
        }
      }
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', { phase: 'initialize' })
    }
  }

  async get(profileId: string): Promise<ProfileRecord | undefined> {
    const handles = this.#requireOpenHandles('get')
    try {
      const row = handles.selectById.get(profileId)
      return row !== undefined ? rowToProfileRecord(row) : undefined
    } catch (error) {
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', { profileId, phase: 'get' })
    }
  }

  async upsert(record: ProfileRecord): Promise<ProfileRecord> {
    const handles = this.#requireOpenHandles('upsert')
    if (this.#readonly || handles.upsertTxn === null) {
      throw storeError('Cannot upsert into a readonly profile store', 'upsert', record.id)
    }
    try {
      const storedRow = handles.upsertTxn(buildUpsertParams(record))
      if (storedRow === undefined) {
        throw storeError('Upserted profile could not be read back', 'upsert', record.id)
      }
      return rowToProfileRecord(storedRow)
    } catch (error) {
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', {
        profileId: record.id,
        phase: 'upsert',
      })
    }
  }

  async list(options?: ProfileListOptions): Promise<readonly ProfileRecord[]> {
    const handles = this.#requireOpenHandles('list')
    const limit = normalizeLimit(options?.limit)
    const offset = normalizeOffset(options?.offset)
    try {
      return handles.list.all(limit, offset).map((row) => rowToProfileRecord(row))
    } catch (error) {
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', { phase: 'list' })
    }
  }

  async delete(profileId: string): Promise<boolean> {
    const handles = this.#requireOpenHandles('delete')
    if (this.#readonly || handles.deleteTxn === null) {
      throw storeError('Cannot delete from a readonly profile store', 'delete', profileId)
    }
    try {
      return handles.deleteTxn(profileId)
    } catch (error) {
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', { profileId, phase: 'delete' })
    }
  }

  getJournalMode(): string {
    const handles = this.#requireOpenHandles('getJournalMode')
    try {
      return String(handles.db.pragma('journal_mode', { simple: true })).toLowerCase()
    } catch (error) {
      throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', { phase: 'getJournalMode' })
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    const inFlight = this.#initPromise
    if (inFlight !== null) {
      try {
        await inFlight
      } catch {
        // Ignore in-flight initialization failure while closing.
      }
    }
    const handles = this.#handles
    this.#handles = null
    if (handles !== null && handles.db.open) {
      try {
        handles.db.close()
      } catch (error) {
        throw BrowserDeckError.wrap(error, 'PROFILE_STORE_ERROR', { phase: 'close' })
      }
    }
  }

  #requireOpenHandles(phase: string): StoreHandles {
    if (this.#closed) {
      throw storeError('SqliteProfileStore has already been closed', phase)
    }
    if (this.#handles === null || !this.#handles.db.open) {
      throw storeError('SqliteProfileStore must be initialized before use', phase)
    }
    return this.#handles
  }
}

/** Factory creating a new `SqliteProfileStore` instance. */
export function createSqliteProfileStore(options: SqliteProfileStoreOptions): SqliteProfileStore {
  return new SqliteProfileStore(options)
}
