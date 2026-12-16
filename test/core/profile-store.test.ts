import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProfileRecord } from '../../src/contracts/index.js'
import {
  DEFAULT_PROFILE_LIST_LIMIT,
  JsonFileProfileStore,
  MAX_PROFILE_LIST_LIMIT,
  MemoryProfileStore,
} from '../../src/core/profile-store.js'
import { BrowserDeckError } from '../../src/errors.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'browserdeck-store-test-'))
  tempDirs.push(dir)
  return dir
}

function makeProfile(id: string, updatedAt: string, name?: string): ProfileRecord {
  return {
    id,
    engine: 'chromium',
    userDataDir: `/tmp/profiles/${id}`,
    ...(name !== undefined ? { name } : {}),
    metadata: { tag: id },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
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

describe('MemoryProfileStore', () => {
  it('supports CRUD, defensive clones, deterministic ordering, and clamped pagination', async () => {
    expect(DEFAULT_PROFILE_LIST_LIMIT).toBe(20)
    expect(MAX_PROFILE_LIST_LIMIT).toBe(50)

    const store = new MemoryProfileStore()
    expect(JSON.stringify(store)).toBe('{}')
    await store.initialize()

    const original = makeProfile('p-b', '2026-02-01T10:00:00.000Z', 'Beta')
    const saved = await store.upsert(original)
    expect(saved).toEqual(original)
    expect(saved).not.toBe(original)

    // Mutate returned copy -- must not affect stored record.
    ;(saved.metadata as Record<string, unknown>)['tag'] = 'mutated'
    const loaded = await store.get('p-b')
    expect(loaded?.metadata).toEqual({ tag: 'p-b' })

    // Deterministic order: updatedAt DESC, id ASC
    await store.upsert(makeProfile('p-a', '2026-02-01T10:00:00.000Z', 'Alpha'))
    await store.upsert(makeProfile('p-c', '2026-02-02T10:00:00.000Z', 'Gamma'))

    const ordered = await store.list()
    expect(ordered.map((r) => r.id)).toEqual(['p-c', 'p-a', 'p-b'])

    // Upsert updates existing record
    await store.upsert(makeProfile('p-b', '2026-02-03T10:00:00.000Z', 'Beta Updated'))
    expect((await store.get('p-b'))?.name).toBe('Beta Updated')
    expect((await store.list()).map((r) => r.id)).toEqual(['p-b', 'p-c', 'p-a'])

    // Delete works idempotently
    expect(await store.delete('p-c')).toBe(true)
    expect(await store.delete('p-c')).toBe(false)
    expect(await store.get('p-c')).toBeUndefined()

    // Pagination clamps to 1..50 with default 20
    const bulkStore = new MemoryProfileStore()
    for (let i = 0; i < 65; i++) {
      const id = `bulk-${String(i).padStart(3, '0')}`
      await bulkStore.upsert(makeProfile(id, '2026-01-01T00:00:00.000Z'))
    }
    expect(await bulkStore.list()).toHaveLength(20)
    expect(await bulkStore.list({ limit: 999 })).toHaveLength(50)
    expect(await bulkStore.list({ limit: 0 })).toHaveLength(1)
    expect(await bulkStore.list({ limit: 5, offset: 62 })).toHaveLength(3)

    await store.close()
  })
})

describe('JsonFileProfileStore', () => {
  it('persists atomically across reloads and serializes concurrent writes cleanly', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'nested', 'profiles.json')
    const store = new JsonFileProfileStore(filePath)
    expect(JSON.stringify(store)).toBe('{}')
    await store.initialize()

    // Fire 12 concurrent upserts -- serialized write queue must retain all 12 without corruption.
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.upsert(
          makeProfile(
            `prof-${String(idx).padStart(2, '0')}`,
            `2026-03-${String(idx + 1).padStart(2, '0')}T00:00:00.000Z`,
          ),
        ),
      ),
    )

    expect(await store.delete('prof-00')).toBe(true)
    expect(await store.delete('prof-00')).toBe(false)
    await store.close()

    // Ensure no leftover .tmp files remain in target directory
    const filesInDir = await readdir(join(dir, 'nested'))
    expect(filesInDir).toEqual(['profiles.json'])

    // Reload from disk in a fresh instance
    const reloaded = new JsonFileProfileStore(filePath)
    await reloaded.initialize()
    const list = await reloaded.list({ limit: 50 })
    expect(list).toHaveLength(11)
    expect(list[0]?.id).toBe('prof-11')
    expect(await reloaded.get('prof-00')).toBeUndefined()
    await reloaded.close()
  })

  it('rejects corrupt JSON files with PROFILE_STORE_ERROR', async () => {
    const dir = await createTempDir()
    const corruptPath = join(dir, 'corrupt.json')
    await writeFile(corruptPath, '{not valid json', 'utf8')

    const store = new JsonFileProfileStore(corruptPath)
    try {
      await store.initialize()
      expect.unreachable('expected PROFILE_STORE_ERROR')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      expect((error as BrowserDeckError).code).toBe('PROFILE_STORE_ERROR')
    }

    const badSchemaPath = join(dir, 'bad-schema.json')
    await writeFile(badSchemaPath, JSON.stringify({ version: 1, profiles: [{ invalid: true }] }), 'utf8')
    const badSchemaStore = new JsonFileProfileStore(badSchemaPath)
    await expect(badSchemaStore.initialize()).rejects.toMatchObject({
      code: 'PROFILE_STORE_ERROR',
    })
  })
})
