import { describe, expect, it } from 'vitest'
import type { MonitorConfig, WindowRect } from '../../src/contracts/index.js'
import { BrowserDeckError } from '../../src/errors.js'
import { MultiMonitorCalculator } from '../../src/layout/monitor-grid.js'
import { PositionManager, PositionPool } from '../../src/layout/position-pool.js'
import { ShutdownController } from '../../src/process/shutdown.js'

describe('MultiMonitorCalculator', () => {
  it('encapsulates state in ES #private slots and rejects invalid configs', () => {
    const calc = new MultiMonitorCalculator({
      monitors: [{ width: 1920, height: 1080 }],
    })
    expect(JSON.stringify(calc)).toBe('{}')

    expect(() => new MultiMonitorCalculator({ monitors: [] })).toThrowError(BrowserDeckError)
    expect(() => new MultiMonitorCalculator({ monitors: [] })).toThrowError(/INVALID_CONFIG|empty/i)

    try {
      new MultiMonitorCalculator({ monitors: [{ width: 0, height: 1080 }] })
      expect.unreachable('expected INVALID_CONFIG')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      expect((error as BrowserDeckError).code).toBe('INVALID_CONFIG')
    }

    try {
      new MultiMonitorCalculator({
        monitors: [{ width: 1920, height: -100 }],
      })
      expect.unreachable('expected INVALID_CONFIG')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      expect((error as BrowserDeckError).code).toBe('INVALID_CONFIG')
    }

    try {
      calc.calculateAllPositions(-1)
      expect.unreachable('expected INVALID_CONFIG')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BrowserDeckError)
      expect((error as BrowserDeckError).code).toBe('INVALID_CONFIG')
    }
  })

  it('respects positive and negative monitor origins and subtracts taskBarHeight', () => {
    const monitors: readonly MonitorConfig[] = [
      { width: 1920, height: 1080, originX: -1920, originY: 0, columns: 2, rows: 1, taskBarHeight: 40 },
      { width: 1920, height: 1080, originX: 0, originY: 0, columns: 2, rows: 1, taskBarHeight: 80 },
      { width: 1920, height: 1080, originX: 1920, originY: 120, columns: 2, rows: 1, taskBarHeight: 0 },
    ]
    const calc = new MultiMonitorCalculator({ monitors })

    expect(calc.getPositionsPerLayer()).toBe(6)
    const positions = calc.calculateAllPositions(6)
    expect(positions).toHaveLength(6)

    // Left monitor (negative originX: -1920, taskBarHeight: 40 -> usableHeight: 1040)
    expect(positions[0]).toEqual({ x: -1920, y: 0, width: 960, height: 1040 })
    expect(positions[1]).toEqual({ x: -960, y: 0, width: 960, height: 1040 })

    // Primary monitor (originX: 0, taskBarHeight: 80 -> usableHeight: 1000)
    expect(positions[2]).toEqual({ x: 0, y: 0, width: 960, height: 1000 })
    expect(positions[3]).toEqual({ x: 960, y: 0, width: 960, height: 1000 })

    // Right monitor (originX: 1920, originY: 120, taskBarHeight: 0 -> usableHeight: 1080)
    expect(positions[4]).toEqual({ x: 1920, y: 120, width: 960, height: 1080 })
    expect(positions[5]).toEqual({ x: 2880, y: 120, width: 960, height: 1080 })
  })

  it('enforces minWidth/minHeight by clamping grid counts and clamps tiny monitors safely', () => {
    const calc = new MultiMonitorCalculator({
      monitors: [{ width: 1000, height: 640, columns: 10, rows: 10, taskBarHeight: 40 }],
      minWidth: 400,
      minHeight: 300,
    })

    // Usable is 1000x600 -> maxCols=2 (500px >= 400), maxRows=2 (300px >= 300)
    expect(calc.getPositionsPerLayer()).toBe(4)
    const stats = calc.getStats()
    expect(stats).toEqual({
      monitorCount: 1,
      positionsPerLayer: 4,
      effectiveMinWidth: 400,
      effectiveMinHeight: 300,
    })

    const positions = calc.calculateAllPositions(4)
    for (const rect of positions) {
      expect(rect.width).toBeGreaterThanOrEqual(400)
      expect(rect.height).toBeGreaterThanOrEqual(300)
      expect(rect.x + rect.width).toBeLessThanOrEqual(1000)
      expect(rect.y + rect.height).toBeLessThanOrEqual(600)
    }

    // Monitor smaller than minWidth/minHeight clamps cell size to usable monitor bounds.
    const tinyCalc = new MultiMonitorCalculator({
      monitors: [{ width: 200, height: 180, taskBarHeight: 40 }],
      minWidth: 320,
      minHeight: 240,
    })
    expect(tinyCalc.getPositionsPerLayer()).toBe(1)
    expect(tinyCalc.getStats()).toEqual({
      monitorCount: 1,
      positionsPerLayer: 1,
      effectiveMinWidth: 200,
      effectiveMinHeight: 140,
    })
    expect(tinyCalc.calculateAllPositions(1)).toEqual([{ x: 0, y: 0, width: 200, height: 140 }])
  })

  it('applies scaleFactor consistently and keeps multi-layer rollover strictly inside usable bounds', () => {
    const calc = new MultiMonitorCalculator({
      monitors: [
        { width: 3840, height: 2160, originX: 1920, originY: 100, scaleFactor: 2, columns: 2, rows: 2, taskBarHeight: 40 },
      ],
      layerOffsetX: 30,
      layerOffsetY: 25,
    })

    // Logical dimensions: 1920 x 1080, usable height: 1040, 2x2 grid => 960 x 520 cells
    expect(calc.getPositionsPerLayer()).toBe(4)
    const positions = calc.calculateAllPositions(16) // 4 layers
    expect(positions).toHaveLength(16)

    // Layer 0 vs Layer 1 first slot must shift by layerOffsetX/Y
    expect(positions[0]).toEqual({ x: 1920, y: 100, width: 960, height: 520 })
    expect(positions[4]).toEqual({ x: 1950, y: 125, width: 960, height: 520 })

    // Every layer (even deep layers) stays inside [1920..3840] x [100..1140]
    for (const rect of positions) {
      expect(rect.x).toBeGreaterThanOrEqual(1920)
      expect(rect.y).toBeGreaterThanOrEqual(100)
      expect(rect.x + rect.width).toBeLessThanOrEqual(1920 + 1920)
      expect(rect.y + rect.height).toBeLessThanOrEqual(100 + 1040)
    }

    // Fresh clones returned on every call
    const first = calc.calculateAllPositions(1)
    const second = calc.calculateAllPositions(1)
    expect(first[0]).toEqual(second[0])
    expect(first[0]).not.toBe(second[0])
  })
})

describe('PositionPool', () => {
  const twoSlots: readonly WindowRect[] = [
    { x: 0, y: 0, width: 640, height: 480 },
    { x: 640, y: 0, width: 640, height: 480 },
  ]

  it('encapsulates state in #private slots and defensively clones rects on construction and acquire', async () => {
    const mutableInput = [{ x: 10, y: 20, width: 500, height: 400 }]
    const pool = new PositionPool({ positions: mutableInput })
    expect(JSON.stringify(pool)).toBe('{}')

    // Mutate input after construction -- must not corrupt pool state.
    const inputRect = mutableInput[0]
    if (inputRect !== undefined) {
      inputRect.x = 9999
    }

    const acquired = await pool.acquire('prof-1')
    expect(acquired).toEqual({ x: 10, y: 20, width: 500, height: 400 })

    // Mutate returned rect -- idempotent re-acquire and subsequent acquires must stay clean.
    ;(acquired as { x: number }).x = -555
    const reacquired = await pool.acquire('prof-1')
    expect(reacquired).toEqual({ x: 10, y: 20, width: 500, height: 400 })
    expect(reacquired).not.toBe(acquired)

    expect(pool.release('prof-1')).toBe(true)
    expect(pool.release('prof-1')).toBe(false)

    const next = await pool.acquire('prof-2')
    expect(next).toEqual({ x: 10, y: 20, width: 500, height: 400 })
    pool.destroy()
  })

  it('orders waiting requests by priority (positive > zero > negative) with FIFO tie-breaking', async () => {
    const pool = new PositionPool({ positions: [{ x: 0, y: 0, width: 400, height: 300 }] })
    await pool.acquire('holder')

    const grantedOrder: string[] = []

    const pNeg = pool.acquire('neg', { priority: -5 }).then((rect) => {
      grantedOrder.push('neg')
      return rect
    })
    const pZeroFirst = pool.acquire('zero-1', { priority: 0 }).then((rect) => {
      grantedOrder.push('zero-1')
      return rect
    })
    const pHigh = pool.acquire('high', { priority: 10 }).then((rect) => {
      grantedOrder.push('high')
      return rect
    })
    const pZeroSecond = pool.acquire('zero-2', { priority: Number.NaN }).then((rect) => {
      grantedOrder.push('zero-2')
      return rect
    })
    const pLow = pool.acquire('low', { priority: -20 }).then((rect) => {
      grantedOrder.push('low')
      return rect
    })

    expect(pool.getStats()).toEqual({ total: 1, occupied: 1, available: 0, waiting: 5 })

    pool.release('holder')
    await pHigh
    pool.release('high')
    await pZeroFirst
    pool.release('zero-1')
    await pZeroSecond
    pool.release('zero-2')
    await pNeg
    pool.release('neg')
    await pLow
    pool.release('low')

    expect(grantedOrder).toEqual(['high', 'zero-1', 'zero-2', 'neg', 'low'])
    expect(pool.getStats()).toEqual({ total: 1, occupied: 0, available: 1, waiting: 0 })
    pool.destroy()
  })

  it('coalesces duplicate acquire(sameKey) requests without orphaning any promise and promotes priority', async () => {
    const pool = new PositionPool({ positions: [{ x: 100, y: 50, width: 640, height: 480 }] })
    await pool.acquire('holder')

    const order: string[] = []
    const firstWaiter = pool.acquire('dup-key', { priority: 1 }).then((rect) => {
      order.push('dup-1')
      return rect
    })
    const otherWaiter = pool.acquire('mid-key', { priority: 5 }).then((rect) => {
      order.push('mid')
      return rect
    })
    // Duplicate key promotes priority from 1 -> 10 so both dup promises settle BEFORE mid-key.
    const secondWaiter = pool.acquire('dup-key', { priority: 10 }).then((rect) => {
      order.push('dup-2')
      return rect
    })

    expect(pool.getStats().waiting).toBe(2)

    pool.release('holder')
    const [r1, r2] = await Promise.all([firstWaiter, secondWaiter])
    expect(r1).toEqual({ x: 100, y: 50, width: 640, height: 480 })
    expect(r2).toEqual({ x: 100, y: 50, width: 640, height: 480 })
    expect(r1).not.toBe(r2)

    pool.release('dup-key')
    await otherWaiter
    expect(order).toEqual(['dup-1', 'dup-2', 'mid'])
    pool.release('mid-key')

    // If one coalesced duplicate aborts, the remaining subscriber stays queued with updated priority.
    await pool.acquire('holder-2')
    const acHigh = new AbortController()
    const dupLow = pool.acquire('shared', { priority: 1 })
    const dupHigh = pool.acquire('shared', { priority: 20, signal: acHigh.signal })
    const competitor = pool.acquire('competitor', { priority: 5 })

    acHigh.abort()
    await expect(dupHigh).rejects.toMatchObject({ code: 'LAYOUT_TIMEOUT' })

    const secondOrder: string[] = []
    const compDone = competitor.then(() => {
      secondOrder.push('competitor')
    })
    const dupDone = dupLow.then(() => {
      secondOrder.push('shared')
    })

    pool.release('holder-2')
    await compDone
    pool.release('competitor')
    await dupDone
    expect(secondOrder).toEqual(['competitor', 'shared'])
    pool.destroy()
  })

  it('rejects waiting requests on timeout with LAYOUT_TIMEOUT and cleans up the queue', async () => {
    const pool = new PositionPool({
      positions: [{ x: 0, y: 0, width: 400, height: 300 }],
      defaultWaitTimeoutMs: 40,
    })
    await pool.acquire('holder')

    await expect(pool.acquire('timed-out')).rejects.toMatchObject({
      name: 'BrowserDeckError',
      code: 'LAYOUT_TIMEOUT',
      profileId: 'timed-out',
    })

    expect(pool.getStats()).toEqual({ total: 1, occupied: 1, available: 0, waiting: 0 })
    pool.destroy()
  })

  it('rejects immediately or mid-wait on AbortSignal and ShutdownController', async () => {
    const shutdown = new ShutdownController()
    const pool = new PositionPool({
      positions: [{ x: 0, y: 0, width: 400, height: 300 }],
      shutdown,
    })

    // Already-aborted signal rejects immediately
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(pool.acquire('pre', { signal: preAborted.signal })).rejects.toMatchObject({
      code: 'LAYOUT_TIMEOUT',
    })

    await pool.acquire('holder')

    // Abort mid-wait removes only the aborted waiter
    const ac = new AbortController()
    const abortedWait = pool.acquire('abort-me', { signal: ac.signal })
    const shutdownWait = pool.acquire('shutdown-me')

    ac.abort(new Error('cancelled by caller'))
    await expect(abortedWait).rejects.toMatchObject({
      name: 'BrowserDeckError',
      code: 'LAYOUT_TIMEOUT',
      profileId: 'abort-me',
    })
    expect(pool.getStats().waiting).toBe(1)

    // Shutdown aborts all remaining waiters with SHUTDOWN_IN_PROGRESS
    await shutdown.initiate()
    await expect(shutdownWait).rejects.toMatchObject({
      name: 'BrowserDeckError',
      code: 'SHUTDOWN_IN_PROGRESS',
      profileId: 'shutdown-me',
    })

    // Subsequent acquires while shutting down reject immediately
    await expect(pool.acquire('after-shutdown')).rejects.toMatchObject({
      code: 'SHUTDOWN_IN_PROGRESS',
    })

    // After shutdown.reset(), the pool recovers cleanly with the fresh signal.
    shutdown.reset()
    pool.release('holder')
    const recovered = await pool.acquire('after-reset')
    expect(recovered).toEqual({ x: 0, y: 0, width: 400, height: 300 })

    pool.destroy()
  })

  it('rejects all pending waiters on destroy() with LAYOUT_UNAVAILABLE and rejects future acquires', async () => {
    const pool = new PositionPool({ positions: twoSlots })
    await pool.acquire('p1')
    await pool.acquire('p2')

    const w1 = pool.acquire('w1')
    const w2 = pool.acquire('w2')
    const w2Dup = pool.acquire('w2')

    pool.destroy()

    await expect(w1).rejects.toMatchObject({ code: 'LAYOUT_UNAVAILABLE' })
    await expect(w2).rejects.toMatchObject({ code: 'LAYOUT_UNAVAILABLE' })
    await expect(w2Dup).rejects.toMatchObject({ code: 'LAYOUT_UNAVAILABLE' })
    await expect(pool.acquire('after-destroy')).rejects.toMatchObject({
      code: 'LAYOUT_UNAVAILABLE',
    })
    expect(pool.getStats()).toEqual({ total: 2, occupied: 0, available: 0, waiting: 0 })
  })
})

describe('PositionManager', () => {
  it('coordinates MultiMonitorCalculator and PositionPool with #private encapsulation', async () => {
    const manager = new PositionManager()
    expect(JSON.stringify(manager)).toBe('{}')
    expect(manager.getStats().configured).toBe(false)
    await expect(manager.acquire('p1')).rejects.toMatchObject({ code: 'LAYOUT_UNAVAILABLE' })

    manager.configure({
      monitors: [{ width: 1280, height: 760, columns: 2, rows: 1, taskBarHeight: 40 }],
      maxPositions: 2,
    })

    expect(manager.getStats()).toEqual({
      configured: true,
      grid: {
        monitorCount: 1,
        positionsPerLayer: 2,
        effectiveMinWidth: 320,
        effectiveMinHeight: 240,
      },
      pool: { total: 2, occupied: 0, available: 2, waiting: 0 },
    })

    const r1 = await manager.acquire('p1')
    const r2 = await manager.acquire('p2')
    expect(r1).toEqual({ x: 0, y: 0, width: 640, height: 720 })
    expect(r2).toEqual({ x: 640, y: 0, width: 640, height: 720 })

    // Invalid reconfigure throws INVALID_CONFIG without destroying the active pool.
    expect(() => manager.configure({ monitors: [] })).toThrowError(BrowserDeckError)
    expect(manager.getStats().pool.occupied).toBe(2)

    expect(manager.release('p1')).toBe(true)
    const r3 = await manager.acquire('p3')
    expect(r3).toEqual({ x: 0, y: 0, width: 640, height: 720 })

    manager.destroy()
    expect(manager.getStats().configured).toBe(false)
    await expect(manager.acquire('p4')).rejects.toMatchObject({ code: 'LAYOUT_UNAVAILABLE' })
  })

  it('supports reversible releaseAll() clearing slots/waiters while keeping manager reusable after shutdown.reset()', async () => {
    const shutdown = new ShutdownController()
    const manager = new PositionManager({
      monitors: [{ width: 1280, height: 760, columns: 1, rows: 1, taskBarHeight: 40 }],
      maxPositions: 1,
      shutdown,
    })

    const rect1 = await manager.acquire('p1')
    expect(rect1).toEqual({ x: 0, y: 0, width: 1280, height: 720 })
    const waiting = manager.acquire('p2')

    manager.releaseAll()
    await expect(waiting).rejects.toMatchObject({ code: 'LAYOUT_UNAVAILABLE' })
    expect(manager.getStats().configured).toBe(true)
    expect(manager.getStats().pool).toEqual({ total: 1, occupied: 0, available: 1, waiting: 0 })

    // Remains usable immediately without reconfiguring
    const rect2 = await manager.acquire('p3')
    expect(rect2).toEqual({ x: 0, y: 0, width: 1280, height: 720 })
  })
})
