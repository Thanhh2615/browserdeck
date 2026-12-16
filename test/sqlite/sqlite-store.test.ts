import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProfileRecord, ProfileStore, ProxyConfig } from '../../src/contracts/index.js'
import { isBrowserDeckError } from '../../src/errors.js'
import type { BrowserDeckError } from '../../src/errors.js'
import {
  DEFAULT_SQLITE_LIST_LIMIT,
  MAX_SQLITE_LIST_LIMIT,
  SqliteProfileStore,
  createSqliteProfileStore,
} from '../../src/sqlite/index.js'

function extractPragmaNames(rows: unknown): string[] {
  if (!Array.isArray(rows)) {
    return []
  }
  const names: string[] = []
  for (const row of rows) {
    if (typeof row === 'object' && row !== null && 'name' in row && typeof row.name === 'string') {
      names.push(row.name)
    }
  }
  return names
}

function makeRecord(overrides: Partial<ProfileRecord> = {}): ProfileRecord {
  return {
    id: overrides.id ?? 'profile-01',
    engine: overrides.engine ?? 'chrome',
    userDataDir: overrides.userDataDir ?? '/var/lib/browserdeck/profiles/profile-01',
    ...(overrides.name !== undefined ? { name: overrides.name } : {}),
    ...(overrides.version !== undefined ? { version: overrides.version } : {}),
    ...(overrides.proxy !== undefined ? { proxy: overrides.proxy } : {}),
    ...(overrides.metadata !== undefined ? { metadata: overrides.metadata } : {}),
    createdAt: overrides.createdAt ?? '2026-01-10T10:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-10T10:00:00.000Z',
  }
}

async function expectStoreError(action: () => Promise<unknown> | unknown): Promise<BrowserDeckError> {
  try {
    await action()
  } catch (error) {
    expect(isBrowserDeckError(error)).toBe(true)
    if (isBrowserDeckError(error)) {
      expect(error.code).toBe('PROFILE_STORE_ERROR')
      return error
    }
  }
  throw new Error('Expected BrowserDeckError(PROFILE_STORE_ERROR) to be thrown')
}

describe('SqliteProfileStore', () => {
  let tempDir = ''
  const openStores: SqliteProfileStore[] = []

  function trackStore(store: SqliteProfileStore): SqliteProfileStore {
    openStores.push(store)
    return store
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'browserdeck-sqlite-test-'))
  })

  afterEach(async () => {
    while (openStores.length > 0) {
      const store = openStores.pop()
      if (store !== undefined) {
        await store.close()
      }
    }
    if (tempDir.length > 0) {
      await rm(tempDir, { recursive: true, force: true })
      tempDir = ''
    }
  })

  it('exports default and maximum list pagination constants', () => {
    expect(DEFAULT_SQLITE_LIST_LIMIT).toBe(20)
    expect(MAX_SQLITE_LIST_LIMIT).toBe(50)
  })

  it('encapsulates internal state via ES private fields so JSON.stringify returns empty object', async () => {
    const dbPath = join(tempDir, 'encapsulation.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))

    expect(store).toBeInstanceOf(SqliteProfileStore)
    expect(JSON.stringify(store)).toBe('{}')
    expect(Object.keys(store)).toEqual([])

    await store.initialize()
    expect(JSON.stringify(store)).toBe('{}')
    expect(Object.keys(store)).toEqual([])

    await store.close()
    expect(JSON.stringify(store)).toBe('{}')
  })

  it('rejects invalid constructor options with PROFILE_STORE_ERROR', async () => {
    await expectStoreError(() => createSqliteProfileStore({ filePath: '' }))
    await expectStoreError(() => createSqliteProfileStore({ filePath: '   ' }))
    await expectStoreError(() =>
      createSqliteProfileStore({ filePath: ':memory:', busyTimeoutMs: -1 }),
    )
    await expectStoreError(() =>
      createSqliteProfileStore({ filePath: ':memory:', busyTimeoutMs: Number.NaN }),
    )
  })

  it('creates missing parent directories, initializes schema, and enables WAL mode for file-backed DB', async () => {
    const dbPath = join(tempDir, 'nested', 'storage', 'profiles.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath, busyTimeoutMs: 2500 }))

    await store.initialize()
    expect(store.getJournalMode()).toBe('wal')

    // Calling initialize a second time must be idempotent.
    await store.initialize()
    expect(store.getJournalMode()).toBe('wal')

    // Independently verify WAL mode, table schema, and composite index via a read-only handle.
    const inspector = new Database(dbPath, { readonly: true })
    try {
      const journalMode = String(inspector.pragma('journal_mode', { simple: true })).toLowerCase()
      expect(journalMode).toBe('wal')

      const columns = extractPragmaNames(inspector.pragma('table_info(profiles)'))
      expect(columns).toEqual([
        'id',
        'engine',
        'user_data_dir',
        'name',
        'version',
        'proxy_json',
        'metadata_json',
        'created_at',
        'updated_at',
      ])

      const indexes = extractPragmaNames(inspector.pragma('index_list(profiles)'))
      const hasUpdatedIndex = indexes.some((name) => !name.startsWith('sqlite_autoindex'))
      expect(hasUpdatedIndex).toBe(true)
    } finally {
      inspector.close()
    }
  })

  it('supports :memory: database mode cleanly', async () => {
    const store = trackStore(createSqliteProfileStore({ filePath: ':memory:' }))
    await store.initialize()
    expect(store.getJournalMode()).toBe('memory')

    const record = makeRecord({ id: 'mem-1' })
    const saved = await store.upsert(record)
    expect(saved).toEqual(record)
    expect(await store.get('mem-1')).toEqual(record)
  })

  it('supports upsert insert and update idempotency with string/object proxy, metadata, version, and name', async () => {
    const dbPath = join(tempDir, 'upsert.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    const profileStore: ProfileStore = store
    await store.initialize()

    // Minimal insert
    const minimal = makeRecord({ id: 'p-min' })
    const savedMinimal = await profileStore.upsert(minimal)
    expect(savedMinimal).toEqual(minimal)
    expect(Object.keys(savedMinimal).sort()).toEqual([
      'createdAt',
      'engine',
      'id',
      'updatedAt',
      'userDataDir',
    ])

    // Insert with string proxy and metadata
    const initial = makeRecord({
      id: 'p-rich',
      engine: 'chrome',
      userDataDir: join(tempDir, 'profiles', 'p-rich'),
      name: 'Account Alpha',
      version: 1,
      proxy: 'socks5://alice:secret123@proxy.example.com:1080',
      metadata: { region: 'us-east', tags: ['primary', 'warm'], retries: 2, active: true },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const inserted = await profileStore.upsert(initial)
    expect(inserted).toEqual(initial)
    expect(await profileStore.get('p-rich')).toEqual(initial)

    // Update with structured ProxyConfig object, preserving original createdAt on conflict
    const structuredProxy: ProxyConfig = {
      protocol: 'http',
      host: '203.0.113.10',
      port: 8080,
      username: 'bob',
      password: 'updated-password',
    }
    const updateInput = makeRecord({
      id: 'p-rich',
      engine: 'edge',
      userDataDir: join(tempDir, 'profiles', 'p-rich-v2'),
      name: 'Account Alpha Renamed',
      version: 2,
      proxy: structuredProxy,
      metadata: { region: 'eu-west', nested: { tier: 3 } },
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-01T12:30:00.000Z',
    })
    const updated = await profileStore.upsert(updateInput)
    expect(updated).toEqual({
      ...updateInput,
      createdAt: '2026-01-01T00:00:00.000Z',
    })

    // Re-upserting identically is idempotent and does not duplicate rows
    const updatedAgain = await profileStore.upsert(updateInput)
    expect(updatedAgain).toEqual(updated)

    const loaded = await profileStore.get('p-rich')
    expect(loaded).toEqual(updated)

    // Clearing optional fields on subsequent update resets them to omitted
    const clearedInput = makeRecord({
      id: 'p-rich',
      engine: 'chromium',
      userDataDir: join(tempDir, 'profiles', 'p-rich-v3'),
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-01T08:00:00.000Z',
    })
    const cleared = await profileStore.upsert(clearedInput)
    expect(cleared).toEqual({
      ...clearedInput,
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    expect(cleared.name).toBeUndefined()
    expect(cleared.version).toBeUndefined()
    expect(cleared.proxy).toBeUndefined()
    expect(cleared.metadata).toBeUndefined()

    const all = await profileStore.list({ limit: 50 })
    expect(all).toHaveLength(2)
  })

  it('gets existing and missing profiles safely and neutralizes SQL injection payloads', async () => {
    const dbPath = join(tempDir, 'get-and-sqli.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    await store.initialize()

    expect(await store.get('does-not-exist')).toBeUndefined()

    const safeRecord = makeRecord({ id: 'profile-safe', name: 'Normal Profile' })
    const injectionId = "' OR '1'='1'; DROP TABLE profiles; --"
    const injectionRecord = makeRecord({
      id: injectionId,
      name: "Robert'); DROP TABLE profiles;--",
    })

    await store.upsert(safeRecord)
    await store.upsert(injectionRecord)

    expect(await store.get('profile-safe')).toEqual(safeRecord)
    expect(await store.get(injectionId)).toEqual(injectionRecord)
    expect(await store.get("' OR '1'='1")).toBeUndefined()
    expect(await store.list()).toHaveLength(2)
  })

  it('enforces defensive pagination bounds and deterministic ORDER BY updated_at DESC, id ASC', async () => {
    const dbPath = join(tempDir, 'pagination.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    await store.initialize()

    // Insert 60 profiles with shared timestamps on groups of 3 to verify id ASC tie-breaking
    for (let i = 0; i < 60; i += 1) {
      const minute = String(Math.floor(i / 3)).padStart(2, '0')
      const id = `profile-${String(59 - i).padStart(3, '0')}`
      await store.upsert(
        makeRecord({
          id,
          createdAt: `2026-01-01T00:${minute}:00.000Z`,
          updatedAt: `2026-01-01T00:${minute}:00.000Z`,
        }),
      )
    }

    // Default limit is 20
    const defaultPage = await store.list()
    expect(defaultPage).toHaveLength(DEFAULT_SQLITE_LIST_LIMIT)

    // Requested limit above 50 is capped at MAX_SQLITE_LIST_LIMIT (50)
    const cappedPage = await store.list({ limit: 100 })
    expect(cappedPage).toHaveLength(MAX_SQLITE_LIST_LIMIT)

    // Limit <= 0 clamps to 1
    const zeroLimitPage = await store.list({ limit: 0 })
    expect(zeroLimitPage).toHaveLength(1)
    const negativeLimitPage = await store.list({ limit: -15 })
    expect(negativeLimitPage).toHaveLength(1)

    // Negative offset clamps to 0
    const negativeOffsetPage = await store.list({ limit: 5, offset: -10 })
    expect(negativeOffsetPage.map((r) => r.id)).toEqual(
      defaultPage.slice(0, 5).map((r) => r.id),
    )

    // Verify full deterministic ordering across two pages (50 + 10 = 60)
    const tailPage = await store.list({ limit: 20, offset: 50 })
    expect(tailPage).toHaveLength(10)

    const combined = [...cappedPage, ...tailPage]
    expect(combined).toHaveLength(60)

    for (let idx = 1; idx < combined.length; idx += 1) {
      const prev = combined[idx - 1]
      const curr = combined[idx]
      expect(prev).toBeDefined()
      expect(curr).toBeDefined()
      if (prev !== undefined && curr !== undefined) {
        if (prev.updatedAt === curr.updatedAt) {
          expect(prev.id.localeCompare(curr.id)).toBeLessThan(0)
        } else {
          expect(prev.updatedAt > curr.updatedAt).toBe(true)
        }
      }
    }

    // Specifically verify highest timestamp group (minute 19 -> ids profile-000, profile-001, profile-002)
    expect(combined.slice(0, 3).map((r) => r.id)).toEqual([
      'profile-000',
      'profile-001',
      'profile-002',
    ])
  })

  it('deletes profiles atomically returning true then false without affecting siblings', async () => {
    const dbPath = join(tempDir, 'delete.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    await store.initialize()

    await store.upsert(makeRecord({ id: 'keep-me' }))
    await store.upsert(makeRecord({ id: 'delete-me' }))

    expect(await store.delete('delete-me')).toBe(true)
    expect(await store.delete('delete-me')).toBe(false)
    expect(await store.delete('never-existed')).toBe(false)

    expect(await store.get('delete-me')).toBeUndefined()
    expect(await store.get('keep-me')).toBeDefined()
  })

  it('throws BrowserDeckError(PROFILE_STORE_ERROR) before initialize() and after close()', async () => {
    const dbPath = join(tempDir, 'lifecycle.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    const sample = makeRecord({ id: 'life-1' })

    // Before initialize()
    await expectStoreError(() => store.get('life-1'))
    await expectStoreError(() => store.upsert(sample))
    await expectStoreError(() => store.list())
    await expectStoreError(() => store.delete('life-1'))
    await expectStoreError(() => store.getJournalMode())

    await store.initialize()
    await store.upsert(sample)

    // Close idempotently
    await store.close()
    await store.close()

    // After close()
    await expectStoreError(() => store.initialize())
    await expectStoreError(() => store.get('life-1'))
    await expectStoreError(() => store.upsert(sample))
    await expectStoreError(() => store.list())
    await expectStoreError(() => store.delete('life-1'))
    await expectStoreError(() => store.getJournalMode())
  })

  it('marks store closed if close() is called before initialize()', async () => {
    const store = trackStore(createSqliteProfileStore({ filePath: ':memory:' }))
    await store.close()
    await expectStoreError(() => store.initialize())
  })

  it('persists records across store reopen and supports readonly mode', async () => {
    const dbPath = join(tempDir, 'persist.sqlite')
    const writer = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    await writer.initialize()
    const saved = await writer.upsert(makeRecord({ id: 'persisted-1', name: 'Durable' }))
    await writer.close()

    const reader = trackStore(createSqliteProfileStore({ filePath: dbPath, readonly: true }))
    await reader.initialize()
    expect(await reader.get('persisted-1')).toEqual(saved)
    expect(await reader.list()).toEqual([saved])
    expect(reader.getJournalMode()).toBe('wal')

    await expectStoreError(() => reader.upsert(makeRecord({ id: 'blocked-write' })))
    await expectStoreError(() => reader.delete('persisted-1'))
    await reader.close()
  })

  it('throws PROFILE_STORE_ERROR on corrupt proxy_json or metadata_json in database', async () => {
    const dbPath = join(tempDir, 'corrupt.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    await store.initialize()
    await store.upsert(makeRecord({ id: 'corrupt-proxy-json' }))
    await store.upsert(makeRecord({ id: 'corrupt-proxy-shape' }))
    await store.upsert(makeRecord({ id: 'corrupt-meta-json' }))
    await store.upsert(makeRecord({ id: 'corrupt-meta-array' }))
    await store.close()

    const rawDb = new Database(dbPath)
    try {
      rawDb
        .prepare('UPDATE profiles SET proxy_json = ? WHERE id = ?')
        .run('{not-valid-json', 'corrupt-proxy-json')
      rawDb
        .prepare('UPDATE profiles SET proxy_json = ? WHERE id = ?')
        .run(JSON.stringify({ host: 'proxy.example.com', port: 'bad-port' }), 'corrupt-proxy-shape')
      rawDb
        .prepare('UPDATE profiles SET metadata_json = ? WHERE id = ?')
        .run('{broken', 'corrupt-meta-json')
      rawDb
        .prepare('UPDATE profiles SET metadata_json = ? WHERE id = ?')
        .run(JSON.stringify([1, 2, 3]), 'corrupt-meta-array')
    } finally {
      rawDb.close()
    }

    const reopened = trackStore(createSqliteProfileStore({ filePath: dbPath }))
    await reopened.initialize()
    await expectStoreError(() => reopened.get('corrupt-proxy-json'))
    await expectStoreError(() => reopened.get('corrupt-proxy-shape'))
    await expectStoreError(() => reopened.get('corrupt-meta-json'))
    await expectStoreError(() => reopened.get('corrupt-meta-array'))
  })

  it('rejects invalid upsert payloads with PROFILE_STORE_ERROR', async () => {
    const store = trackStore(createSqliteProfileStore({ filePath: ':memory:' }))
    await store.initialize()

    await expectStoreError(() => store.upsert(makeRecord({ id: '   ' })))
    await expectStoreError(() => store.upsert(makeRecord({ version: 1.5 })))
    await expectStoreError(() =>
      store.upsert(makeRecord({ proxy: { host: 'proxy.example.com', port: 70000 } })),
    )

    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    await expectStoreError(() => store.upsert(makeRecord({ metadata: circular })))
  })

  it('deduplicates concurrent initialize() calls without leaking native handles', async () => {
    const subDir = join(tempDir, 'concurrent-init')
    const dbPath = join(subDir, 'profiles.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))

    await Promise.all([store.initialize(), store.initialize(), store.initialize()])
    expect(store.getJournalMode()).toBe('wal')
    expect(JSON.stringify(store)).toBe('{}')

    const record = makeRecord({ id: 'concurrent-1' })
    await store.upsert(record)
    expect(await store.get('concurrent-1')).toEqual(record)

    await store.close()
    // On Windows, any leaked native better-sqlite3 handle keeps the file locked and fails rm().
    await rm(subDir, { recursive: true })
  })

  it('rejects in-flight initialize() without opening or leaking a handle when close() races it', async () => {
    const subDir = join(tempDir, 'close-race')
    const dbPath = join(subDir, 'profiles.sqlite')
    const store = trackStore(createSqliteProfileStore({ filePath: dbPath }))

    const initPromise = store.initialize()
    await store.close()

    await expectStoreError(() => initPromise)
    await expect(access(dbPath)).rejects.toThrow()
    await expectStoreError(() => store.get('after-race'))

    await rm(subDir, { recursive: true, force: true })
  })
})
