import type { ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserLaunchConfig } from '../../src/contracts/types.js'
import { BrowserDeckError } from '../../src/errors.js'
import {
  ProcessLauncher,
  ProcessManager,
  getAvailableTcpPort,
} from '../../src/process/launcher.js'
import { OrphanReaper } from '../../src/process/orphan-reaper.js'
import { ShutdownController } from '../../src/process/shutdown.js'

interface FakeChildProcess extends EventEmitter {
  pid: number | undefined
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  killed: boolean
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

function createFakeChild(options?: { readonly pid?: number | undefined }): FakeChildProcess {
  const emitter = new EventEmitter() as FakeChildProcess
  emitter.pid = options && 'pid' in options ? options.pid : 50001
  emitter.exitCode = null
  emitter.signalCode = null
  emitter.killed = false
  emitter.stdout = new PassThrough()
  emitter.stderr = new PassThrough()
  emitter.kill = vi.fn((signal?: NodeJS.Signals | number) => {
    emitter.killed = true
    if (signal === 'SIGKILL') {
      emitter.signalCode = 'SIGKILL'
      emitter.emit('exit', null, 'SIGKILL')
    }
    return true
  })
  return emitter
}

function createLaunchConfig(overrides?: Partial<BrowserLaunchConfig>): BrowserLaunchConfig {
  return {
    profileId: 'prof-1',
    executablePath: '/usr/bin/chromium',
    args: ['--remote-debugging-port=9222', '--user-data-dir=/tmp/prof-1'],
    userDataDir: '/tmp/prof-1',
    debugPort: 9222,
    launchTimeoutMs: 500,
    ...overrides,
  }
}

describe('ShutdownController', () => {
  it('hides internal state with ES private fields and starts non-shutting-down', () => {
    const controller = new ShutdownController()
    expect(JSON.stringify(controller)).toBe('{}')
    expect(controller.isShuttingDown).toBe(false)
    expect(controller.signal.aborted).toBe(false)
    expect(() => controller.throwIfShuttingDown('pre-check')).not.toThrow()
  })

  it('runs all hooks collecting errors, supports idempotent unsubscribe, and deduplicates concurrent initiate()', async () => {
    const controller = new ShutdownController()
    const events: string[] = []

    const unsubRemoved = controller.onShutdown(() => {
      events.push('removed-should-not-run')
    })
    unsubRemoved()
    unsubRemoved() // idempotent

    controller.onShutdown(() => {
      events.push('sync-throw')
      throw new Error('sync hook boom')
    })

    let releaseTunnel: () => void = () => undefined
    const tunnelHook = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          events.push('tunnel-cleanup-start')
          releaseTunnel = () => {
            events.push('tunnel-cleanup-done')
            resolve()
          }
        }),
    )
    controller.onShutdown(tunnelHook)

    controller.onShutdown(async () => {
      events.push('async-reject')
      throw new Error('async hook boom')
    })

    const p1 = controller.initiate()
    const p2 = controller.initiate()
    expect(p1).toBe(p2)
    expect(controller.isShuttingDown).toBe(true)
    expect(controller.signal.aborted).toBe(true)

    expect(() => controller.throwIfShuttingDown('launch')).toThrow(BrowserDeckError)
    try {
      controller.throwIfShuttingDown('launch')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      expect((error as BrowserDeckError).code).toBe('SHUTDOWN_IN_PROGRESS')
    }

    // Let microtasks reach tunnelHook before resolving
    await new Promise((resolve) => setTimeout(resolve, 10))
    releaseTunnel()

    const errors = await p1
    expect(tunnelHook).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      'sync-throw',
      'tunnel-cleanup-start',
      'tunnel-cleanup-done',
      'async-reject',
    ])
    expect(errors).toHaveLength(2)
    expect(errors[0]?.message).toBe('sync hook boom')
    expect(errors[1]?.message).toBe('async hook boom')
  })

  it('supports reversible reset() preserving hooks by default and clearing hooks when requested', async () => {
    const controller = new ShutdownController()
    const tunnelCleanup = vi.fn(async () => undefined)
    controller.onShutdown(tunnelCleanup)

    const firstSignal = controller.signal
    await controller.initiate()
    expect(controller.isShuttingDown).toBe(true)
    expect(firstSignal.aborted).toBe(true)
    expect(tunnelCleanup).toHaveBeenCalledTimes(1)

    // Reversible reset restores reusable state while retaining registered hooks
    controller.reset()
    expect(controller.isShuttingDown).toBe(false)
    expect(controller.signal).not.toBe(firstSignal)
    expect(controller.signal.aborted).toBe(false)
    expect(() => controller.throwIfShuttingDown('after-reset')).not.toThrow()

    await controller.initiate()
    expect(tunnelCleanup).toHaveBeenCalledTimes(2)

    // reset({ clearHooks: true }) removes previously registered hooks
    controller.reset({ clearHooks: true })
    await controller.initiate()
    expect(tunnelCleanup).toHaveBeenCalledTimes(2)
  })
})

describe('getAvailableTcpPort', () => {
  it('allocates a free ephemeral port on 127.0.0.1 that is immediately bindable', async () => {
    const port = await getAvailableTcpPort('127.0.0.1')
    expect(Number.isInteger(port)).toBe(true)
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThanOrEqual(65535)

    // Verify the probe server actually closed and released the port
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => resolve())
    })
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
})

describe('ProcessManager and ProcessLauncher', () => {
  const activeManagers: ProcessManager[] = []

  afterEach(async () => {
    while (activeManagers.length > 0) {
      const manager = activeManagers.pop()
      if (manager !== undefined) {
        await manager.terminateAll(true).catch(() => undefined)
      }
    }
  })

  it('uses ES private fields and exports ProcessLauncher alias', () => {
    const manager = new ProcessManager()
    const launcher = new ProcessLauncher()
    expect(JSON.stringify(manager)).toBe('{}')
    expect(JSON.stringify(launcher)).toBe('{}')
  })

  it('blocks launch when ShutdownController is shutting down without spawning', async () => {
    const shutdown = new ShutdownController()
    await shutdown.initiate()

    const spawnFn = vi.fn()
    const manager = new ProcessManager({
      shutdown,
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
    })

    await expect(manager.launch(createLaunchConfig())).rejects.toMatchObject({
      code: 'SHUTDOWN_IN_PROGRESS',
    })
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it('spawns with shell:false, scrapes DevTools ws:// endpoint, tracks active process, and cleans artifacts on exit', async () => {
    const fakeChild = createFakeChild({ pid: 61001 })
    const spawnFn = vi.fn(() => {
      queueMicrotask(() => {
        fakeChild.stderr.write('some startup info\n')
        fakeChild.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc\r\n')
      })
      return fakeChild as unknown as ChildProcess
    })

    const orphanReaper = new OrphanReaper()
    const cleanupSpy = vi.spyOn(orphanReaper, 'cleanupStaleArtifacts').mockResolvedValue([])
    const killProcess = vi.fn().mockResolvedValue(undefined)

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
      orphanReaper,
    })
    activeManagers.push(manager)

    const info = await manager.launch(createLaunchConfig())

    expect(spawnFn).toHaveBeenCalledWith(
      '/usr/bin/chromium',
      ['--remote-debugging-port=9222', '--user-data-dir=/tmp/prof-1'],
      expect.objectContaining({
        shell: false,
        detached: false,
        windowsHide: true,
      }),
    )
    expect(info.profileId).toBe('prof-1')
    expect(info.pid).toBe(61001)
    expect(info.debugPort).toBe(9222)
    expect(info.wsEndpoint).toBe('ws://127.0.0.1:9222/devtools/browser/abc')
    expect(manager.getProcess('prof-1')).toEqual(info)
    expect(manager.listActiveIds()).toEqual(['prof-1'])

    // Child exits -> removed from active map and stale artifacts cleaned
    fakeChild.exitCode = 0
    fakeChild.emit('exit', 0, null)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(manager.getProcess('prof-1')).toBeUndefined()
    expect(manager.listActiveIds()).toEqual([])
    expect(cleanupSpy).toHaveBeenCalledWith('/tmp/prof-1')
  })

  it('DOA guard rejects when child exits before wsEndpoint and never registers dead process', async () => {
    const deadChild = createFakeChild({ pid: 62001 })
    const spawnFn = vi.fn(() => {
      queueMicrotask(() => {
        deadChild.stderr.write('Fatal: profile lock error\n')
        deadChild.exitCode = 21
        deadChild.stderr.end()
        deadChild.emit('exit', 21, null)
      })
      return deadChild as unknown as ChildProcess
    })

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess: vi.fn().mockResolvedValue(undefined),
    })

    await expect(manager.launch(createLaunchConfig())).rejects.toMatchObject({
      code: 'PROCESS_LAUNCH_FAILED',
    })
    expect(manager.getProcess('prof-1')).toBeUndefined()
    expect(manager.listActiveIds()).toEqual([])
  })

  it('DOA guard rejects when spawned process has undefined pid', async () => {
    const noPidChild = createFakeChild({ pid: undefined })
    const spawnFn = vi.fn(() => noPidChild as unknown as ChildProcess)

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess: vi.fn().mockResolvedValue(undefined),
    })

    await expect(manager.launch(createLaunchConfig())).rejects.toMatchObject({
      code: 'PROCESS_LAUNCH_FAILED',
    })
    expect(manager.listActiveIds()).toEqual([])
  })

  it('retries launch at most ONCE on transient CDP 1006 / session-closed errors and terminates failed attempt', async () => {
    const child1 = createFakeChild({ pid: 63001 })
    const child2 = createFakeChild({ pid: 63002 })
    let spawnCount = 0

    const spawnFn = vi.fn(() => {
      spawnCount += 1
      const current = spawnCount === 1 ? child1 : child2
      queueMicrotask(() => {
        current.stderr.write(`DevTools listening on ws://127.0.0.1:9222/devtools/browser/try-${spawnCount}\n`)
      })
      return current as unknown as ChildProcess
    })

    const killProcess = vi.fn(async (pid: number) => {
      const target = pid === 63001 ? child1 : child2
      target.exitCode = 1
      target.emit('exit', 1, null)
    })

    const orphanReaper = new OrphanReaper({
      queryProcesses: vi.fn().mockResolvedValue([]),
      killProcess,
    })
    const reapSpy = vi.spyOn(orphanReaper, 'killOrphanByProfile')

    const connectFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('WebSocket error: closed with code=1006'))
      .mockResolvedValueOnce(undefined)

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
      orphanReaper,
      retryDelayMs: 5,
    })
    activeManagers.push(manager)

    const info = await manager.launch(createLaunchConfig(), connectFn)

    expect(spawnFn).toHaveBeenCalledTimes(2)
    expect(connectFn).toHaveBeenCalledTimes(2)
    expect(killProcess).toHaveBeenCalledWith(63001, true)
    expect(reapSpy).toHaveBeenCalledWith('/tmp/prof-1', { bypassCache: true })
    expect(info.pid).toBe(63002)
    expect(manager.getProcess('prof-1')?.pid).toBe(63002)
  })

  it('stops after exactly 1 retry when CDP session-closed persists on both attempts', async () => {
    let nextPid = 64000
    const children: FakeChildProcess[] = []

    const spawnFn = vi.fn(() => {
      nextPid += 1
      const child = createFakeChild({ pid: nextPid })
      children.push(child)
      queueMicrotask(() => {
        child.stderr.write(`DevTools listening on ws://127.0.0.1:9222/devtools/browser/${nextPid}\n`)
      })
      return child as unknown as ChildProcess
    })

    const killProcess = vi.fn(async (pid: number) => {
      const target = children.find((c) => c.pid === pid)
      if (target !== undefined) {
        target.exitCode = 1
        target.emit('exit', 1, null)
      }
    })

    const connectFn = vi.fn().mockRejectedValue(new Error('Target closed: session closed'))

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
      retryDelayMs: 5,
    })

    await expect(manager.launch(createLaunchConfig(), connectFn)).rejects.toMatchObject({
      code: 'CDP_CONNECTION_FAILED',
    })

    expect(spawnFn).toHaveBeenCalledTimes(2)
    expect(connectFn).toHaveBeenCalledTimes(2)
    expect(killProcess).toHaveBeenCalledWith(64001, true)
    expect(killProcess).toHaveBeenCalledWith(64002, true)
    expect(manager.listActiveIds()).toEqual([])
  })

  it('does NOT retry on non-transient connectFn errors', async () => {
    const child = createFakeChild({ pid: 65001 })
    const spawnFn = vi.fn(() => {
      queueMicrotask(() => {
        child.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/non-retry\n')
      })
      return child as unknown as ChildProcess
    })
    const killProcess = vi.fn(async () => {
      child.exitCode = 1
      child.emit('exit', 1, null)
    })

    const connectFn = vi.fn().mockRejectedValue(new Error('Invalid authentication token'))

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
      retryDelayMs: 5,
    })

    await expect(manager.launch(createLaunchConfig(), connectFn)).rejects.toBeInstanceOf(
      BrowserDeckError,
    )
    expect(spawnFn).toHaveBeenCalledTimes(1)
    expect(connectFn).toHaveBeenCalledTimes(1)
    expect(killProcess).toHaveBeenCalledWith(65001, true)
    expect(manager.listActiveIds()).toEqual([])
  })

  it('supports requestGracefulQuit, terminateById escalation, and terminateAll', async () => {
    const cooperativeChild = createFakeChild({ pid: 66001 })
    const stubbornChild = createFakeChild({ pid: 66002 })

    const spawnFn = vi
      .fn()
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          cooperativeChild.stderr.write('DevTools listening on ws://127.0.0.1:9221/devtools/browser/c1\n')
        })
        return cooperativeChild as unknown as ChildProcess
      })
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          stubbornChild.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/c2\n')
        })
        return stubbornChild as unknown as ChildProcess
      })

    const killProcess = vi.fn(async (pid: number, force?: boolean) => {
      if (pid === 66001) {
        cooperativeChild.exitCode = 0
        cooperativeChild.emit('exit', 0, null)
        return
      }
      if (pid === 66002 && force === true) {
        stubbornChild.signalCode = 'SIGKILL'
        stubbornChild.emit('exit', null, 'SIGKILL')
      }
    })

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
    })
    activeManagers.push(manager)

    await manager.launch(createLaunchConfig({ profileId: 'coop', debugPort: 9221 }))
    await manager.launch(createLaunchConfig({ profileId: 'stubborn', debugPort: 9222 }))
    expect(manager.listActiveIds()).toEqual(['coop', 'stubborn'])

    const quitCoop = await manager.requestGracefulQuit('coop', 100)
    expect(quitCoop).toBe(true)
    expect(killProcess).toHaveBeenCalledWith(66001, false)
    expect(manager.getProcess('coop')).toBeUndefined()

    const quitStubborn = await manager.requestGracefulQuit('stubborn', 40)
    expect(quitStubborn).toBe(false)
    expect(manager.getProcess('stubborn')?.pid).toBe(66002)

    await manager.terminateAll(true)
    expect(killProcess).toHaveBeenCalledWith(66002, true)
    expect(manager.listActiveIds()).toEqual([])
  })

  it('launches and cleanly terminates a real node child process emitting DevTools endpoint', async () => {
    const manager = new ProcessManager()
    activeManagers.push(manager)

    const port = await getAvailableTcpPort('127.0.0.1')
    const script = [
      `process.stderr.write('DevTools listening on ws://127.0.0.1:${port}/devtools/browser/real-smoke\\n');`,
      'const keepAlive = setInterval(() => {}, 1000);',
      'process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0); });',
    ].join(' ')

    const info = await manager.launch({
      profileId: 'real-node-smoke',
      executablePath: process.execPath,
      args: ['-e', script],
      userDataDir: '/tmp/real-node-smoke-unused',
      debugPort: port,
      launchTimeoutMs: 5_000,
    })

    expect(info.pid).toBeGreaterThan(0)
    expect(info.wsEndpoint).toBe(`ws://127.0.0.1:${port}/devtools/browser/real-smoke`)
    expect(manager.listActiveIds()).toEqual(['real-node-smoke'])

    await manager.terminateById('real-node-smoke', true)
    expect(manager.getProcess('real-node-smoke')).toBeUndefined()
    expect(manager.listActiveIds()).toEqual([])
  })

  it('aborts in-flight launch on ShutdownController.initiate(), invokes tunnel hook, and recovers after reset()', async () => {
    const shutdown = new ShutdownController()
    const tunnelCleanup = vi.fn(async () => undefined)
    shutdown.onShutdown(tunnelCleanup)

    const hangingChild = createFakeChild({ pid: 67001 })
    const recoveredChild = createFakeChild({ pid: 67002 })
    let calls = 0
    const spawnFn = vi.fn(() => {
      calls += 1
      if (calls === 1) {
        return hangingChild as unknown as ChildProcess
      }
      queueMicrotask(() => {
        recoveredChild.stderr.write('DevTools listening on ws://127.0.0.1:9229/devtools/browser/ok\n')
      })
      return recoveredChild as unknown as ChildProcess
    })
    const killProcess = vi.fn(async (pid: number) => {
      const target = pid === 67001 ? hangingChild : recoveredChild
      target.signalCode = 'SIGKILL'
      target.emit('exit', null, 'SIGKILL')
    })

    const manager = new ProcessManager({
      shutdown,
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
    })
    activeManagers.push(manager)

    const inFlight = manager.launch(createLaunchConfig({ launchTimeoutMs: 5_000 }))
    await new Promise((resolve) => setTimeout(resolve, 15))
    const errors = await shutdown.initiate()

    expect(errors).toEqual([])
    expect(tunnelCleanup).toHaveBeenCalledTimes(1)
    await expect(inFlight).rejects.toMatchObject({ code: 'SHUTDOWN_IN_PROGRESS' })
    expect(killProcess).toHaveBeenCalledWith(67001, true)
    expect(manager.listActiveIds()).toEqual([])

    shutdown.reset()
    const info = await manager.launch(createLaunchConfig({ debugPort: 9229 }))
    expect(info.pid).toBe(67002)
    expect(manager.listActiveIds()).toEqual(['prof-1'])
  })

  it('kills unresponsive child on launchTimeoutMs and rejects DOA child exiting during connectFn', async () => {
    const silentChild = createFakeChild({ pid: 68001 })
    const doaAfterConnectChild = createFakeChild({ pid: 68002 })

    const spawnFn = vi
      .fn()
      .mockReturnValueOnce(silentChild as unknown as ChildProcess)
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          doaAfterConnectChild.stderr.write(
            'DevTools listening on ws://127.0.0.1:9222/devtools/browser/doa\n',
          )
        })
        return doaAfterConnectChild as unknown as ChildProcess
      })

    const killProcess = vi.fn(async (pid: number) => {
      if (pid === 68001) {
        silentChild.signalCode = 'SIGKILL'
        silentChild.emit('exit', null, 'SIGKILL')
      }
    })

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
    })

    await expect(
      manager.launch(createLaunchConfig({ launchTimeoutMs: 40 })),
    ).rejects.toMatchObject({ code: 'PROCESS_LAUNCH_FAILED' })
    expect(killProcess).toHaveBeenCalledWith(68001, true)
    expect(manager.listActiveIds()).toEqual([])

    await expect(
      manager.launch(createLaunchConfig(), async () => {
        doaAfterConnectChild.exitCode = 1
        doaAfterConnectChild.emit('exit', 1, null)
      }),
    ).rejects.toMatchObject({ code: 'PROCESS_LAUNCH_FAILED' })
    expect(manager.listActiveIds()).toEqual([])
  })

  it('rejects duplicate concurrent launch for the same profileId', async () => {
    const child = createFakeChild({ pid: 69001 })
    const spawnFn = vi.fn(() => {
      setTimeout(() => {
        child.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/single\n')
      }, 30)
      return child as unknown as ChildProcess
    })

    const manager = new ProcessManager({
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess: vi.fn(async () => {
        child.signalCode = 'SIGKILL'
        child.emit('exit', null, 'SIGKILL')
      }),
    })
    activeManagers.push(manager)

    const first = manager.launch(createLaunchConfig())
    await expect(manager.launch(createLaunchConfig())).rejects.toMatchObject({
      code: 'PROCESS_LAUNCH_FAILED',
    })

    const info = await first
    expect(info.pid).toBe(69001)
    expect(spawnFn).toHaveBeenCalledTimes(1)
  })

  it('kills child and refuses to register if shutdown fires while connectFn resolves', async () => {
    const shutdown = new ShutdownController()
    const child = createFakeChild({ pid: 70001 })
    const spawnFn = vi.fn(() => {
      queueMicrotask(() => {
        child.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/race\n')
      })
      return child as unknown as ChildProcess
    })
    const killProcess = vi.fn(async () => {
      child.signalCode = 'SIGKILL'
      child.emit('exit', null, 'SIGKILL')
    })

    const manager = new ProcessManager({
      shutdown,
      spawnFn: spawnFn as unknown as typeof nodeSpawn,
      killProcess,
    })

    await expect(
      manager.launch(createLaunchConfig(), async () => {
        await shutdown.initiate()
      }),
    ).rejects.toMatchObject({ code: 'SHUTDOWN_IN_PROGRESS' })

    expect(killProcess).toHaveBeenCalledWith(70001, true)
    expect(manager.listActiveIds()).toEqual([])
  })
})
