import { NOOP_LOGGER } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import type { WindowRect } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'
import type { BrowserDeckErrorCode } from '../errors.js'
import type { ShutdownController } from '../process/shutdown.js'
import { MultiMonitorCalculator } from './monitor-grid.js'
import type { MonitorGridOptions, MonitorGridStats } from './monitor-grid.js'

/** Per-request options for `PositionPool.acquire`. */
export interface PositionAcquireOptions {
  readonly priority?: number | undefined
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

/** Configuration options for `PositionPool`. */
export interface PositionPoolOptions {
  readonly positions: readonly WindowRect[]
  readonly defaultWaitTimeoutMs?: number | undefined
  readonly shutdown?: ShutdownController | undefined
  readonly logger?: Logger | undefined
}

/** Runtime utilization metrics for `PositionPool`. */
export interface PositionPoolStats {
  readonly total: number
  readonly occupied: number
  readonly available: number
  readonly waiting: number
}

/** Configuration options for `PositionManager`. */
export interface PositionManagerConfig extends MonitorGridOptions {
  readonly maxPositions?: number | undefined
  readonly defaultWaitTimeoutMs?: number | undefined
  readonly shutdown?: ShutdownController | undefined
  readonly logger?: Logger | undefined
}

/** Combined grid and pool metrics for `PositionManager`. */
export interface PositionManagerStats {
  readonly configured: boolean
  readonly grid: MonitorGridStats | null
  readonly pool: PositionPoolStats
}

interface WaiterSubscriber {
  readonly priority: number
  readonly resolve: (rect: WindowRect) => void
  readonly reject: (error: BrowserDeckError) => void
  readonly cleanup: () => void
}

interface WaiterEntry {
  readonly key: string
  readonly seq: number
  priority: number
  readonly subscribers: Set<WaiterSubscriber>
  readonly cleanupShutdown: () => void
}

const DEFAULT_WAIT_TIMEOUT_MS = 30_000

function cloneRect(rect: WindowRect): WindowRect {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

function layoutError(
  code: BrowserDeckErrorCode,
  message: string,
  profileId?: string,
  cause?: unknown,
): BrowserDeckError {
  return new BrowserDeckError(code, message, {
    profileId,
    phase: 'layout',
    cause,
  })
}

function validateRect(rect: WindowRect, index: number): WindowRect {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    rect.width <= 0 ||
    !Number.isFinite(rect.height) ||
    rect.height <= 0
  ) {
    throw layoutError('INVALID_CONFIG', `Invalid window rect at positions[${index}]`)
  }
  return cloneRect(rect)
}

/**
 * Manages concurrent window slot leases with priority queueing, duplicate-key
 * coalescing, defensive cloning, timeout enforcement, and AbortSignal/shutdown support.
 */
export class PositionPool {
  readonly #slots: readonly WindowRect[]
  readonly #occupiedByKey = new Map<string, number>()
  readonly #occupiedSlots = new Set<number>()
  readonly #waiters: WaiterEntry[] = []
  readonly #waiterByKey = new Map<string, WaiterEntry>()
  readonly #defaultWaitTimeoutMs: number
  readonly #shutdown: ShutdownController | undefined
  readonly #logger: Logger
  #nextSeq = 0
  #destroyed = false

  constructor(options: PositionPoolOptions) {
    if (!Array.isArray(options.positions) || options.positions.length === 0) {
      throw layoutError('INVALID_CONFIG', 'Position pool requires at least one rect')
    }

    const defaultWaitTimeoutMs = options.defaultWaitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    if (!Number.isFinite(defaultWaitTimeoutMs) || defaultWaitTimeoutMs <= 0) {
      throw layoutError('INVALID_CONFIG', 'defaultWaitTimeoutMs must be a positive finite number')
    }

    this.#slots = options.positions.map((rect, index) => validateRect(rect, index))
    this.#defaultWaitTimeoutMs = defaultWaitTimeoutMs
    this.#shutdown = options.shutdown
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  /** Acquires a window rect for `key`, waiting in priority order if all slots are occupied. */
  acquire(key: string, options?: PositionAcquireOptions): Promise<WindowRect> {
    if (key.trim().length === 0) {
      return Promise.reject(
        layoutError('INVALID_CONFIG', 'Position key must be a non-empty string'),
      )
    }
    if (this.#destroyed) {
      return Promise.reject(layoutError('LAYOUT_UNAVAILABLE', 'Position pool has been destroyed', key))
    }
    if (this.#shutdown?.isShuttingDown === true) {
      return Promise.reject(
        layoutError('SHUTDOWN_IN_PROGRESS', 'Cannot acquire position during shutdown', key),
      )
    }

    const signal = options?.signal
    if (signal?.aborted === true) {
      return Promise.reject(this.#createAbortError(key, signal.reason))
    }

    const timeoutMs = options?.timeoutMs ?? this.#defaultWaitTimeoutMs
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(
        layoutError('INVALID_CONFIG', 'timeoutMs must be a positive finite number', key),
      )
    }

    const heldSlotIndex = this.#occupiedByKey.get(key)
    if (heldSlotIndex !== undefined) {
      const heldRect = this.#slots[heldSlotIndex]
      if (heldRect !== undefined) {
        return Promise.resolve(cloneRect(heldRect))
      }
    }

    const freeSlotIndex = this.#findLowestFreeSlot()
    if (freeSlotIndex !== undefined) {
      const freeRect = this.#slots[freeSlotIndex]
      if (freeRect !== undefined) {
        this.#occupiedSlots.add(freeSlotIndex)
        this.#occupiedByKey.set(key, freeSlotIndex)
        return Promise.resolve(cloneRect(freeRect))
      }
    }

    const rawPriority = options?.priority
    const priority = rawPriority !== undefined && Number.isFinite(rawPriority) ? rawPriority : 0
    return this.#enqueueWaiter(key, priority, timeoutMs, signal)
  }

  /** Releases the slot held by `key` and dispatches it to the highest-priority waiter. */
  release(key: string): boolean {
    if (this.#destroyed) {
      return false
    }

    const slotIndex = this.#occupiedByKey.get(key)
    if (slotIndex === undefined) {
      return false
    }

    this.#occupiedByKey.delete(key)
    this.#occupiedSlots.delete(slotIndex)

    const slot = this.#slots[slotIndex]
    if (slot !== undefined && this.#waiters.length > 0 && this.#shutdown?.isShuttingDown !== true) {
      const next = this.#waiters.shift()
      if (next !== undefined) {
        this.#waiterByKey.delete(next.key)
        this.#occupiedSlots.add(slotIndex)
        this.#occupiedByKey.set(next.key, slotIndex)
        next.cleanupShutdown()

        const subscribers = Array.from(next.subscribers)
        next.subscribers.clear()
        for (const subscriber of subscribers) {
          subscriber.cleanup()
          subscriber.resolve(cloneRect(slot))
        }
      }
    }

    return true
  }

  /** Returns current slot occupancy and waiting queue counts. */
  getStats(): PositionPoolStats {
    const occupied = this.#occupiedSlots.size
    return {
      total: this.#slots.length,
      occupied,
      available: this.#destroyed ? 0 : this.#slots.length - occupied,
      waiting: this.#waiters.length,
    }
  }

  /** Releases all occupied slots and rejects pending waiters while keeping the pool reusable. */
  releaseAll(): void {
    const pending = this.#waiters.splice(0, this.#waiters.length)
    this.#waiterByKey.clear()
    this.#occupiedByKey.clear()
    this.#occupiedSlots.clear()

    const isShutdown = this.#shutdown?.isShuttingDown === true
    for (const entry of pending) {
      entry.cleanupShutdown()
      const error = isShutdown
        ? this.#createAbortError(entry.key, this.#shutdown?.signal.reason)
        : layoutError('LAYOUT_UNAVAILABLE', 'Position pool slots released', entry.key)
      this.#rejectSubscribers(entry, error)
    }
  }

  /** Permanently destroys the pool, clears timers/listeners, and rejects all pending waiters. */
  destroy(): void {
    if (this.#destroyed) {
      return
    }
    this.#destroyed = true

    const pending = this.#waiters.splice(0, this.#waiters.length)
    this.#waiterByKey.clear()
    this.#occupiedByKey.clear()
    this.#occupiedSlots.clear()

    for (const entry of pending) {
      entry.cleanupShutdown()
      this.#rejectSubscribers(entry, layoutError('LAYOUT_UNAVAILABLE', 'Position pool destroyed', entry.key))
    }
  }

  #findLowestFreeSlot(): number | undefined {
    for (let i = 0; i < this.#slots.length; i++) {
      if (!this.#occupiedSlots.has(i)) {
        return i
      }
    }
    return undefined
  }

  #enqueueWaiter(
    key: string,
    priority: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<WindowRect> {
    let entry = this.#waiterByKey.get(key)
    if (entry === undefined) {
      entry = this.#createWaiterEntry(key, priority)
      this.#waiterByKey.set(key, entry)
      this.#waiters.push(entry)
      this.#sortWaiters()
    } else if (priority > entry.priority) {
      entry.priority = priority
      this.#sortWaiters()
    }

    const activeEntry = entry
    return new Promise<WindowRect>((resolve, reject) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined

      const onAbort = (): void => {
        settleFailure(this.#createAbortError(key, signal?.reason))
      }

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }

      const subscriber: WaiterSubscriber = {
        priority,
        resolve: (rect: WindowRect) => {
          if (settled) {
            return
          }
          settled = true
          resolve(rect)
        },
        reject: (error: BrowserDeckError) => {
          if (settled) {
            return
          }
          settled = true
          reject(error)
        },
        cleanup,
      }

      const settleFailure = (error: BrowserDeckError): void => {
        if (settled) {
          return
        }
        cleanup()
        activeEntry.subscribers.delete(subscriber)
        if (activeEntry.subscribers.size === 0) {
          this.#removeWaiterEntry(activeEntry)
        } else {
          this.#recomputeEntryPriority(activeEntry)
        }
        subscriber.reject(error)
      }

      timer = setTimeout(() => {
        this.#logger.warn('Position acquisition timed out', { profileId: key, timeoutMs })
        settleFailure(
          new BrowserDeckError(
            'LAYOUT_TIMEOUT',
            `Timed out waiting for window position after ${timeoutMs}ms`,
            { profileId: key, phase: 'layout', details: { timeoutMs } },
          ),
        )
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
      activeEntry.subscribers.add(subscriber)
    })
  }

  #createWaiterEntry(key: string, priority: number): WaiterEntry {
    const shutdownSignal = this.#shutdown?.signal
    const onShutdownAbort = (): void => {
      this.#removeWaiterEntry(entry)
      this.#rejectSubscribers(
        entry,
        layoutError(
          'SHUTDOWN_IN_PROGRESS',
          'Position acquisition cancelled by shutdown',
          key,
          shutdownSignal?.reason,
        ),
      )
    }

    shutdownSignal?.addEventListener('abort', onShutdownAbort, { once: true })

    const entry: WaiterEntry = {
      key,
      seq: this.#nextSeq++,
      priority,
      subscribers: new Set<WaiterSubscriber>(),
      cleanupShutdown: (): void => {
        shutdownSignal?.removeEventListener('abort', onShutdownAbort)
      },
    }
    return entry
  }

  #rejectSubscribers(entry: WaiterEntry, error: BrowserDeckError): void {
    const subscribers = Array.from(entry.subscribers)
    entry.subscribers.clear()
    for (const subscriber of subscribers) {
      subscriber.cleanup()
      subscriber.reject(error)
    }
  }

  #removeWaiterEntry(entry: WaiterEntry): void {
    entry.cleanupShutdown()
    if (this.#waiterByKey.get(entry.key) === entry) {
      this.#waiterByKey.delete(entry.key)
    }
    const idx = this.#waiters.indexOf(entry)
    if (idx !== -1) {
      this.#waiters.splice(idx, 1)
    }
  }

  #recomputeEntryPriority(entry: WaiterEntry): void {
    let highest = Number.NEGATIVE_INFINITY
    for (const sub of entry.subscribers) {
      if (sub.priority > highest) {
        highest = sub.priority
      }
    }
    entry.priority = Number.isFinite(highest) ? highest : 0
    this.#sortWaiters()
  }

  #sortWaiters(): void {
    this.#waiters.sort((a, b) => (a.priority !== b.priority ? b.priority - a.priority : a.seq - b.seq))
  }

  #createAbortError(key: string, reason: unknown): BrowserDeckError {
    if (reason instanceof BrowserDeckError && reason.code === 'SHUTDOWN_IN_PROGRESS') {
      return BrowserDeckError.wrap(reason, 'SHUTDOWN_IN_PROGRESS', {
        profileId: key,
        phase: 'layout',
      })
    }
    return layoutError('LAYOUT_TIMEOUT', 'Position acquisition aborted', key, reason)
  }
}

/** Ergonomic facade coordinating a `MultiMonitorCalculator` and `PositionPool`. */
export class PositionManager {
  #calculator: MultiMonitorCalculator | null = null
  #pool: PositionPool | null = null

  constructor(config?: PositionManagerConfig) {
    if (config !== undefined) {
      this.configure(config)
    }
  }

  /** Builds a fresh monitor layout and replaces any existing pool cleanly. */
  configure(config: PositionManagerConfig): void {
    const calculator = new MultiMonitorCalculator(config)
    const limit = config.maxPositions ?? calculator.getPositionsPerLayer()
    if (!Number.isInteger(limit) || limit <= 0) {
      throw layoutError('INVALID_CONFIG', 'maxPositions must be a positive integer')
    }

    const nextPool = new PositionPool({
      positions: calculator.calculateAllPositions(limit),
      defaultWaitTimeoutMs: config.defaultWaitTimeoutMs,
      shutdown: config.shutdown,
      logger: config.logger,
    })

    this.#pool?.destroy()
    this.#calculator = calculator
    this.#pool = nextPool
  }

  /** Acquires a window rect for `key` from the active pool. */
  acquire(key: string, options?: PositionAcquireOptions): Promise<WindowRect> {
    if (this.#pool === null) {
      return Promise.reject(
        layoutError('LAYOUT_UNAVAILABLE', 'PositionManager is not configured', key),
      )
    }
    return this.#pool.acquire(key, options)
  }

  /** Releases the window rect currently assigned to `key`. */
  release(key: string): boolean {
    return this.#pool?.release(key) ?? false
  }

  /** Releases all occupied slots and pending waiters while keeping the manager configured. */
  releaseAll(): void {
    this.#pool?.releaseAll()
  }

  /** Destroys the active pool and clears manager state. */
  destroy(): void {
    this.#pool?.destroy()
    this.#pool = null
    this.#calculator = null
  }

  /** Returns combined monitor grid and pool utilization statistics. */
  getStats(): PositionManagerStats {
    if (this.#pool === null || this.#calculator === null) {
      return {
        configured: false,
        grid: null,
        pool: { total: 0, occupied: 0, available: 0, waiting: 0 },
      }
    }
    return {
      configured: true,
      grid: this.#calculator.getStats(),
      pool: this.#pool.getStats(),
    }
  }
}
