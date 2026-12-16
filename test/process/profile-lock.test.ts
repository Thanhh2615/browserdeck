import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserDeckError } from '../../src/errors.js'
import {
  acquireProfileLock,
  normalizeLockTargetKey,
} from '../../src/process/profile-lock.js'
import type { ProfileLockHandle } from '../../src/process/profile-lock.js'

function createErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message)
  err.code = code
  return err
}

describe('normalizeLockTargetKey', () => {
  it('normalizes slashes, trailing separators, and case on win32', () => {
    const a = normalizeLockTargetKey('C:\\Profiles\\Alpha\\', 'win32')
    const b = normalizeLockTargetKey('c:/profiles/alpha', 'win32')
    const c = normalizeLockTargetKey('C:\\Profiles\\\\Alpha\\\\', 'win32')

    expect(a).toBe('c:/profiles/alpha')
    expect(b).toBe(a)
    expect(c).toBe(a)
    expect(normalizeLockTargetKey('C:\\', 'win32')).toBe('c:/')
    expect(normalizeLockTargetKey('c:/', 'win32')).toBe('c:/')
    expect(normalizeLockTargetKey('C:\\Profiles\\sub\\..\\A\\', 'win32')).toBe('c:/profiles/a')
    expect(normalizeLockTargetKey('C:\\Profiles\\.\\Alpha\\', 'win32')).toBe('c:/profiles/alpha')
  })

  it('preserves case sensitivity on POSIX while normalizing trailing separators and dot segments', () => {
    const upper = normalizeLockTargetKey('/var/profiles/Alpha/', 'linux')
    const lower = normalizeLockTargetKey('/var/profiles/alpha', 'linux')

    expect(upper).toBe('/var/profiles/Alpha')
    expect(lower).toBe('/var/profiles/alpha')
    expect(upper).not.toBe(lower)
    expect(normalizeLockTargetKey('/var/profiles//Alpha///', 'darwin')).toBe('/var/profiles/Alpha')
    expect(normalizeLockTargetKey('/var/profiles/sub/../Alpha/./', 'linux')).toBe(
      '/var/profiles/Alpha',
    )
    expect(normalizeLockTargetKey('/', 'linux')).toBe('/')
  })
})

describe('acquireProfileLock', () => {
  const tempDirs: string[] = []
  const activeHandles: ProfileLockHandle[] = []

  async function createLockDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'browserdeck-lock-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (activeHandles.length > 0) {
      const handle = activeHandles.pop()
      if (handle !== undefined) {
        await handle.release().catch(() => undefined)
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('acquires exclusive lock with v1 schema, blocks contenders, and releases cleanly', async () => {
    const lockDir = await createLockDir()
    const first = await acquireProfileLock('C:\\Profiles\\UserA\\', {
      lockDir,
      heartbeatMs: 5_000,
      timeoutMs: 200,
      pollIntervalMs: 15,
    })
    activeHandles.push(first)

    const raw = await readFile(first.lockFilePath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(parsed['version']).toBe(1)
    expect(parsed['pid']).toBe(process.pid)
    expect(parsed['ownerToken']).toBe(first.ownerToken)
    expect(typeof parsed['createdAt']).toBe('number')
    expect(typeof parsed['updatedAt']).toBe('number')

    // Second contender for same key times out while first holds the lock
    await expect(
      acquireProfileLock('C:\\Profiles\\UserA\\', {
        lockDir,
        timeoutMs: 80,
        pollIntervalMs: 15,
      }),
    ).rejects.toMatchObject({
      code: 'LOCK_TIMEOUT',
    })

    // On Windows, different case/slash variant resolves to the same lock file path
    if (process.platform === 'win32') {
      await expect(
        acquireProfileLock('c:/profiles/usera', {
          lockDir,
          timeoutMs: 80,
          pollIntervalMs: 15,
        }),
      ).rejects.toMatchObject({
        code: 'LOCK_TIMEOUT',
      })
    }

    await first.release()
    // Idempotent second release
    await expect(first.release()).resolves.toBeUndefined()

    const second = await acquireProfileLock('C:\\Profiles\\UserA\\', {
      lockDir,
      heartbeatMs: 5_000,
      timeoutMs: 200,
      pollIntervalMs: 15,
    })
    activeHandles.push(second)
    expect(second.lockFilePath).toBe(first.lockFilePath)
    expect(second.ownerToken).not.toBe(first.ownerToken)
  })

  it('refreshes updatedAt via heartbeat while held', async () => {
    const lockDir = await createLockDir()
    let clock = 1_000_000
    const handle = await acquireProfileLock('/tmp/heartbeat-profile', {
      lockDir,
      heartbeatMs: 25,
      now: () => clock,
    })
    activeHandles.push(handle)

    clock += 5_000
    const deadline = Date.now() + 500
    let updatedAt = 0
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      const raw = await readFile(handle.lockFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      updatedAt = Number(parsed['updatedAt'])
      if (updatedAt >= 1_005_000) {
        break
      }
    }
    expect(updatedAt).toBeGreaterThanOrEqual(1_005_000)

    await handle.release()
  })

  it('does NOT steal a fresh corrupted or invalid-schema lock file', async () => {
    const lockDir = await createLockDir()
    const seed = await acquireProfileLock('/tmp/corrupt-profile', {
      lockDir,
      heartbeatMs: 60_000,
    })
    const lockFilePath = seed.lockFilePath
    await seed.release()

    // Malformed JSON with fresh mtime
    await writeFile(lockFilePath, '{not-valid-json', 'utf8')

    let corruptErr: unknown
    try {
      await acquireProfileLock('/tmp/corrupt-profile', {
        lockDir,
        staleMs: 30_000,
        timeoutMs: 90,
        pollIntervalMs: 15,
      })
    } catch (error: unknown) {
      corruptErr = error
    }
    expect(corruptErr).toBeInstanceOf(BrowserDeckError)
    expect((corruptErr as BrowserDeckError).code).toBe('LOCK_TIMEOUT')

    // Corrupted fresh file was NOT unlinked
    expect(await readFile(lockFilePath, 'utf8')).toBe('{not-valid-json')

    // Invalid schema JSON with fresh mtime (wrong version / missing ownerToken)
    await writeFile(
      lockFilePath,
      JSON.stringify({ version: 2, pid: 1234, updatedAt: Date.now() }),
      'utf8',
    )

    await expect(
      acquireProfileLock('/tmp/corrupt-profile', {
        lockDir,
        staleMs: 30_000,
        timeoutMs: 90,
        pollIntervalMs: 15,
      }),
    ).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' })
  })

  it('reclaims a corrupted lock file once its mtime exceeds staleMs', async () => {
    const lockDir = await createLockDir()
    const seed = await acquireProfileLock('/tmp/stale-corrupt-profile', {
      lockDir,
      heartbeatMs: 60_000,
    })
    const lockFilePath = seed.lockFilePath
    await seed.release()

    await writeFile(lockFilePath, '<<<corrupted>>>', 'utf8')
    const past = new Date(Date.now() - 60_000)
    await utimes(lockFilePath, past, past)

    const acquired = await acquireProfileLock('/tmp/stale-corrupt-profile', {
      lockDir,
      staleMs: 5_000,
      timeoutMs: 250,
      pollIntervalMs: 15,
    })
    activeHandles.push(acquired)

    const parsed = JSON.parse(await readFile(acquired.lockFilePath, 'utf8')) as Record<
      string,
      unknown
    >
    expect(parsed['version']).toBe(1)
    expect(parsed['ownerToken']).toBe(acquired.ownerToken)
  })

  it('NEVER steals a stale lock when owner PID is still alive', async () => {
    const lockDir = await createLockDir()
    const seed = await acquireProfileLock('/tmp/live-pid-profile', {
      lockDir,
      heartbeatMs: 60_000,
    })
    const lockFilePath = seed.lockFilePath
    await seed.release()

    const staleTime = Date.now() - 120_000
    await writeFile(
      lockFilePath,
      JSON.stringify({
        version: 1,
        pid: 424242,
        ownerToken: 'still-running-owner',
        target: normalizeLockTargetKey('/tmp/live-pid-profile'),
        createdAt: staleTime,
        updatedAt: staleTime,
      }),
      'utf8',
    )

    const isProcessAlive = vi.fn().mockReturnValue(true)

    await expect(
      acquireProfileLock('/tmp/live-pid-profile', {
        lockDir,
        staleMs: 30_000,
        timeoutMs: 90,
        pollIntervalMs: 15,
        isProcessAlive,
      }),
    ).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' })

    expect(isProcessAlive).toHaveBeenCalledWith(424242)
    const remaining = JSON.parse(await readFile(lockFilePath, 'utf8')) as Record<string, unknown>
    expect(remaining['ownerToken']).toBe('still-running-owner')
  })

  it('treats EPERM from default process.kill(pid, 0) as ALIVE and ESRCH as DEAD', async () => {
    const lockDir = await createLockDir()
    const seed = await acquireProfileLock('/tmp/eperm-esrch-profile', {
      lockDir,
      heartbeatMs: 60_000,
    })
    const lockFilePath = seed.lockFilePath
    await seed.release()

    const staleTime = Date.now() - 120_000
    await writeFile(
      lockFilePath,
      JSON.stringify({
        version: 1,
        pid: 777777,
        ownerToken: 'other-user-owner',
        target: normalizeLockTargetKey('/tmp/eperm-esrch-profile'),
        createdAt: staleTime,
        updatedAt: staleTime,
      }),
      'utf8',
    )

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw createErrnoError('EPERM', 'Operation not permitted')
    })

    await expect(
      acquireProfileLock('/tmp/eperm-esrch-profile', {
        lockDir,
        staleMs: 30_000,
        timeoutMs: 80,
        pollIntervalMs: 15,
      }),
    ).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' })

    // Now simulate ESRCH (dead PID): stale lock must be stolen
    killSpy.mockImplementation(() => {
      throw createErrnoError('ESRCH', 'No such process')
    })

    const stolen = await acquireProfileLock('/tmp/eperm-esrch-profile', {
      lockDir,
      staleMs: 30_000,
      timeoutMs: 250,
      pollIntervalMs: 15,
    })
    activeHandles.push(stolen)
    expect(stolen.ownerToken).not.toBe('other-user-owner')
  })

  it('safely steals a stale lock whose owner PID is dead', async () => {
    const lockDir = await createLockDir()
    const seed = await acquireProfileLock('/tmp/dead-pid-profile', {
      lockDir,
      heartbeatMs: 60_000,
    })
    const lockFilePath = seed.lockFilePath
    await seed.release()

    const staleTime = Date.now() - 120_000
    await writeFile(
      lockFilePath,
      JSON.stringify({
        version: 1,
        pid: 888888,
        ownerToken: 'dead-owner-token',
        target: normalizeLockTargetKey('/tmp/dead-pid-profile'),
        createdAt: staleTime,
        updatedAt: staleTime,
      }),
      'utf8',
    )

    const isProcessAlive = vi.fn().mockReturnValue(false)

    const acquired = await acquireProfileLock('/tmp/dead-pid-profile', {
      lockDir,
      staleMs: 30_000,
      timeoutMs: 250,
      pollIntervalMs: 15,
      isProcessAlive,
    })
    activeHandles.push(acquired)

    expect(isProcessAlive).toHaveBeenCalledWith(888888)
    const parsed = JSON.parse(await readFile(acquired.lockFilePath, 'utf8')) as Record<
      string,
      unknown
    >
    expect(parsed['ownerToken']).toBe(acquired.ownerToken)
    expect(parsed['pid']).toBe(process.pid)
  })

  it('verifies ownerToken before unlinking in release() and never deletes another owner lock', async () => {
    const lockDir = await createLockDir()
    const handle = await acquireProfileLock('/tmp/owner-token-profile', {
      lockDir,
      heartbeatMs: 60_000,
    })

    // Simulate another owner replacing the lock file on disk
    await writeFile(
      handle.lockFilePath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        ownerToken: 'different-owner-token',
        target: normalizeLockTargetKey('/tmp/owner-token-profile'),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf8',
    )

    await handle.release()

    // Lock file must still exist with the new owner token intact
    const fileStat = await stat(handle.lockFilePath)
    expect(fileStat.isFile()).toBe(true)
    const remaining = JSON.parse(await readFile(handle.lockFilePath, 'utf8')) as Record<
      string,
      unknown
    >
    expect(remaining['ownerToken']).toBe('different-owner-token')
  })

  it('aborts waiting immediately when signal is aborted', async () => {
    const lockDir = await createLockDir()
    const first = await acquireProfileLock('/tmp/abort-lock-profile', {
      lockDir,
      heartbeatMs: 60_000,
    })
    activeHandles.push(first)

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)

    const start = Date.now()
    await expect(
      acquireProfileLock('/tmp/abort-lock-profile', {
        lockDir,
        timeoutMs: 5_000,
        pollIntervalMs: 500,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(BrowserDeckError)
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(1_000)
  })

  it('reclaims a dead stale lock on immediate retry even when timeoutMs is 0', async () => {
    const lockDir = await createLockDir()
    const seed = await acquireProfileLock('/tmp/zero-timeout-dead', {
      lockDir,
      heartbeatMs: 60_000,
    })
    const lockFilePath = seed.lockFilePath
    await seed.release()

    const staleTime = Date.now() - 120_000
    await writeFile(
      lockFilePath,
      JSON.stringify({
        version: 1,
        pid: 919191,
        ownerToken: 'dead-zero-timeout',
        updatedAt: staleTime,
      }),
      'utf8',
    )

    const acquired = await acquireProfileLock('/tmp/zero-timeout-dead', {
      lockDir,
      staleMs: 10_000,
      timeoutMs: 0,
      isProcessAlive: () => false,
    })
    activeHandles.push(acquired)
    expect(acquired.ownerToken).not.toBe('dead-zero-timeout')
  })

  it('grants exclusive ownership to AT MOST ONE contender when multiple contenders race to reclaim a dead stale lock', async () => {
    const lockDir = await createLockDir()

    for (let round = 0; round < 8; round += 1) {
      const targetKey = `/tmp/stale-race-round-${round}`
      const seed = await acquireProfileLock(targetKey, { lockDir, heartbeatMs: 60_000 })
      const lockFilePath = seed.lockFilePath
      await seed.release()

      const staleTime = Date.now() - 120_000
      await writeFile(
        lockFilePath,
        JSON.stringify({
          version: 1,
          pid: 999_000 + round,
          ownerToken: `dead-race-${round}`,
          target: normalizeLockTargetKey(targetKey),
          createdAt: staleTime,
          updatedAt: staleTime,
        }),
        'utf8',
      )

      const contenders = Array.from({ length: 6 }, () =>
        acquireProfileLock(targetKey, {
          lockDir,
          staleMs: 5_000,
          heartbeatMs: 60_000,
          timeoutMs: 120,
          pollIntervalMs: 15,
          isProcessAlive: (pid) => pid === process.pid,
        }),
      )

      const settled = await Promise.allSettled(contenders)
      const winners = settled
        .filter((r): r is PromiseFulfilledResult<ProfileLockHandle> => r.status === 'fulfilled')
        .map((r) => r.value)

      for (const winner of winners) {
        activeHandles.push(winner)
      }

      expect(winners).toHaveLength(1)
      const winner = winners[0]
      expect(winner).toBeDefined()
      if (winner !== undefined) {
        const onDisk = JSON.parse(await readFile(winner.lockFilePath, 'utf8')) as Record<
          string,
          unknown
        >
        expect(onDisk['ownerToken']).toBe(winner.ownerToken)
        await winner.release()
      }
    }
  })
})
