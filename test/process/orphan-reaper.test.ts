import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ALLOWED_EXECUTABLES,
  OrphanReaper,
  parsePosixPsOutput,
} from '../../src/process/orphan-reaper.js'
import type { ProcessEntry } from '../../src/process/orphan-reaper.js'

function createDeferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
} {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason?: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('OrphanReaper', () => {
  const tempDirs: string[] = []

  async function createProfileDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'browserdeck-orphan-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('uses ES private fields (JSON.stringify === "{}") and exports clean executable whitelist', () => {
    const reaper = new OrphanReaper()
    expect(JSON.stringify(reaper)).toBe('{}')

    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('chrome')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('chrome.exe')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('chromium')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('msedge.exe')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('brave')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('opera')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('google-chrome')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('google chrome')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('brave browser')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('microsoft edge')
    expect(DEFAULT_ALLOWED_EXECUTABLES).toContain('electron')
  })

  it('enforces executable whitelist and exact normalized profileDir match (never kills non-browsers or prefix collisions)', async () => {
    const targetDir = 'C:\\Profiles\\App-1\\'
    const entries: readonly ProcessEntry[] = [
      {
        pid: 1001,
        executableName: 'chrome.exe',
        commandLine: '"C:\\Program Files\\Chrome\\chrome.exe" --user-data-dir="c:/profiles/app-1" --headless',
      },
      {
        pid: 1002,
        executableName: 'node.exe',
        commandLine: 'node.exe worker.js --user-data-dir="c:/profiles/app-1"',
      },
      {
        pid: 1003,
        executableName: 'python.exe',
        commandLine: 'python.exe script.py --user-data-dir=C:\\Profiles\\App-1',
      },
      {
        pid: 1004,
        executableName: 'chrome.exe',
        commandLine: '"C:\\Program Files\\Chrome\\chrome.exe" --user-data-dir="C:\\Profiles\\App-10" --headless',
      },
      {
        pid: 1005,
        executableName: 'msedge.exe',
        commandLine: 'msedge.exe --remote-debugging-port=9222 --user-data-dir=C:\\Profiles\\App-1 about:blank',
      },
      {
        pid: process.pid,
        executableName: 'electron.exe',
        commandLine: 'electron.exe --user-data-dir=C:\\Profiles\\App-1',
      },
    ]

    const queryProcesses = vi.fn().mockResolvedValue(entries)
    const killProcess = vi.fn().mockResolvedValue(undefined)

    const reaper = new OrphanReaper({
      queryProcesses,
      killProcess,
      platform: 'win32',
    })

    const result = await reaper.killOrphanByProfile(targetDir)

    expect(result.usedCdpClose).toBe(false)
    expect(result.killedPids).toEqual([1001, 1005])
    expect(killProcess).toHaveBeenCalledTimes(2)
    expect(killProcess).toHaveBeenCalledWith(1001, true)
    expect(killProcess).toHaveBeenCalledWith(1005, true)
    expect(killProcess).not.toHaveBeenCalledWith(1002, expect.anything())
    expect(killProcess).not.toHaveBeenCalledWith(1003, expect.anything())
    expect(killProcess).not.toHaveBeenCalledWith(1004, expect.anything())
    expect(killProcess).not.toHaveBeenCalledWith(process.pid, expect.anything())
  })

  it('uses DevToolsActivePort graceful CDP close first and skips OS scan when it succeeds', async () => {
    const profileDir = await createProfileDir()
    await writeFile(
      join(profileDir, 'DevToolsActivePort'),
      '9333\n/devtools/browser/abc-123\n',
      'utf8',
    )

    const queryProcesses = vi.fn().mockResolvedValue([])
    const killProcess = vi.fn().mockResolvedValue(undefined)
    const cdpGracefulClose = vi.fn().mockResolvedValue(true)

    const reaper = new OrphanReaper({
      queryProcesses,
      killProcess,
      cdpGracefulClose,
    })

    const result = await reaper.killOrphanByProfile(profileDir)

    expect(result).toEqual({ killedPids: [], usedCdpClose: true })
    expect(cdpGracefulClose).toHaveBeenCalledWith(9333, '/devtools/browser/abc-123')
    expect(queryProcesses).not.toHaveBeenCalled()
    expect(killProcess).not.toHaveBeenCalled()
  })

  it('falls back to OS process scan when cdpGracefulClose fails or returns false', async () => {
    const profileDir = await createProfileDir()
    await writeFile(
      join(profileDir, 'DevToolsActivePort'),
      '9444\n/devtools/browser/dead-port\n',
      'utf8',
    )

    const queryProcesses = vi.fn().mockResolvedValue([
      {
        pid: 2042,
        executableName: 'chromium',
        commandLine: `/usr/bin/chromium --user-data-dir="${profileDir}" --no-first-run`,
      },
    ])
    const killProcess = vi.fn().mockResolvedValue(undefined)
    const cdpGracefulClose = vi.fn().mockResolvedValue(false)

    const reaper = new OrphanReaper({
      queryProcesses,
      killProcess,
      cdpGracefulClose,
    })

    const result = await reaper.killOrphanByProfile(profileDir)

    expect(cdpGracefulClose).toHaveBeenCalledWith(9444, '/devtools/browser/dead-port')
    expect(queryProcesses).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ killedPids: [2042], usedCdpClose: false })
    expect(killProcess).toHaveBeenCalledWith(2042, true)
  })

  it('enforces newest-seq cache so an older slow query never overwrites a newer snapshot', async () => {
    const slowOld = createDeferred<readonly ProcessEntry[]>()
    const fastNew = createDeferred<readonly ProcessEntry[]>()

    const queryProcesses = vi
      .fn<() => Promise<readonly ProcessEntry[]>>()
      .mockReturnValueOnce(slowOld.promise)
      .mockReturnValueOnce(fastNew.promise)

    const killProcess = vi.fn().mockResolvedValue(undefined)
    let clock = 10_000

    const reaper = new OrphanReaper({
      queryProcesses,
      killProcess,
      cacheTtlMs: 5_000,
      now: () => clock,
      platform: 'linux',
    })

    // Query #1 starts (seq=1)
    const req1 = reaper.killOrphanByProfile('/profiles/seq-test')

    // Query #2 starts with bypassCache (seq=2) and settles FIRST with newer PID 9002
    const req2 = reaper.killOrphanByProfile('/profiles/seq-test', { bypassCache: true })
    fastNew.resolve([
      {
        pid: 9002,
        executableName: 'chrome',
        commandLine: 'chrome --user-data-dir=/profiles/seq-test',
      },
    ])
    const res2 = await req2
    expect(res2.killedPids).toEqual([9002])

    // Query #1 settles LATER with stale PID 9001 -- MUST NOT overwrite seq=2 cache!
    slowOld.resolve([
      {
        pid: 9001,
        executableName: 'chrome',
        commandLine: 'chrome --user-data-dir=/profiles/seq-test',
      },
    ])
    await req1

    killProcess.mockClear()
    clock += 1_000 // still within cacheTtlMs

    // Cached lookup must serve seq=2 snapshot (PID 9002), NOT stale seq=1 (PID 9001)
    const res3 = await reaper.killOrphanByProfile('/profiles/seq-test')
    expect(queryProcesses).toHaveBeenCalledTimes(2)
    expect(res3.killedPids).toEqual([9002])
  })

  it('removes stale profile artifacts while preserving unrelated profile files and ignoring ENOENT', async () => {
    const profileDir = await createProfileDir()
    await writeFile(join(profileDir, 'DevToolsActivePort'), '9222\n/devtools/browser/1', 'utf8')
    await writeFile(join(profileDir, 'SingletonLock'), 'lock', 'utf8')
    await writeFile(join(profileDir, 'SingletonCookie'), 'cookie', 'utf8')
    await writeFile(join(profileDir, 'Preferences'), '{"ok":true}', 'utf8')

    const reaper = new OrphanReaper()
    const removed = await reaper.cleanupStaleArtifacts(profileDir)

    expect(removed).toHaveLength(3)
    expect(removed.some((p) => p.endsWith('DevToolsActivePort'))).toBe(true)
    expect(removed.some((p) => p.endsWith('SingletonLock'))).toBe(true)
    expect(removed.some((p) => p.endsWith('SingletonCookie'))).toBe(true)

    const remainingFiles = await readdir(profileDir)
    expect(remainingFiles).toEqual(['Preferences'])

    // Second run with nothing left must succeed cleanly ignoring ENOENT
    const secondRun = await reaper.cleanupStaleArtifacts(profileDir)
    expect(secondRun).toEqual([])
  })

  it('parses macOS .app space-containing ps output and kills Chrome/Brave/Edge orphans without matching spoofed args', async () => {
    const psOutput = [
      '  301 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/dev/profiles/p1 --no-first-run',
      '  302 /Applications/Brave Browser.app/Contents/MacOS/Brave Browser --user-data-dir=/Users/dev/profiles/p1',
      '  303 /Users/dev/My Apps/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --user-data-dir=/Users/dev/profiles/p1',
      '  304 /usr/bin/chromium --user-data-dir=/Users/dev/profiles/p1 --headless',
      '  305 /usr/bin/node /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/dev/profiles/p1',
      '  306 node script.js /Applications/Brave Browser.app/Contents/MacOS/Brave Browser --user-data-dir=/Users/dev/profiles/p1',
    ].join('\n')

    const parsed = parsePosixPsOutput(psOutput)
    expect(parsed.map((e) => [e.pid, e.executableName])).toEqual([
      [301, 'google chrome'],
      [302, 'brave browser'],
      [303, 'microsoft edge'],
      [304, 'chromium'],
      [305, 'node'],
      [306, 'node'],
    ])

    const killProcess = vi.fn().mockResolvedValue(undefined)
    const reaper = new OrphanReaper({
      queryProcesses: async () => parsed,
      killProcess,
      platform: 'darwin',
    })

    const result = await reaper.killOrphanByProfile('/Users/dev/profiles/p1')
    expect(result.killedPids).toEqual([301, 302, 303, 304])
    expect(killProcess).not.toHaveBeenCalledWith(305, expect.anything())
    expect(killProcess).not.toHaveBeenCalledWith(306, expect.anything())
  })

  it('uses built-in default CDP graceful Browser.close over DevToolsActivePort without custom callback', async () => {
    const { createHash } = await import('node:crypto')
    const { createServer } = await import('node:http')

    const receivedCommands: string[] = []
    const server = createServer()
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key']
      if (typeof key !== 'string') {
        socket.destroy()
        return
      }
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      socket.on('data', (chunk: Buffer) => {
        if (chunk.length < 6) {
          return
        }
        const secondByte = chunk[1] ?? 0
        const masked = (secondByte & 0x80) !== 0
        const len = secondByte & 0x7f
        if (!masked || len >= 126 || chunk.length < 6 + len) {
          return
        }
        const mask = chunk.subarray(2, 6)
        const payload = Buffer.alloc(len)
        for (let i = 0; i < len; i += 1) {
          payload[i] = (chunk[6 + i] ?? 0) ^ (mask[i % 4] ?? 0)
        }
        const text = payload.toString('utf8')
        receivedCommands.push(text)
        const reply = Buffer.from('{"id":1,"result":{}}', 'utf8')
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]))
        socket.end()
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        throw new Error('Expected TCP port')
      }
      const profileDir = await createProfileDir()
      await writeFile(
        join(profileDir, 'DevToolsActivePort'),
        `${address.port}\n/devtools/browser/default-cdp-test`,
        'utf8',
      )

      const queryProcesses = vi.fn().mockResolvedValue([])
      const reaper = new OrphanReaper({ queryProcesses })
      const result = await reaper.killOrphanByProfile(profileDir)

      expect(result.usedCdpClose).toBe(true)
      expect(receivedCommands).toHaveLength(1)
      expect(JSON.parse(receivedCommands[0] ?? '{}')).toEqual({ id: 1, method: 'Browser.close' })
      expect(queryProcesses).not.toHaveBeenCalled()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
