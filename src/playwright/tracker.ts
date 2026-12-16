import type { Page } from 'playwright-core'
import { redactProxyCredentials } from '../contracts/logger.js'
import { BrowserDeckError } from '../errors.js'

/** Maximum number of finished action records retained per page tracker. */
export const MAX_ACTION_HISTORY = 200

/** Internal non-enumerable symbol exposed by `ManagedPage` proxies to unwrap the underlying `Page`. */
export const RAW_PAGE_SYMBOL = Symbol.for('browserdeck.rawPage')

/** Resolves the underlying Playwright `Page` from either a raw `Page` or a `ManagedPage` proxy. */
export function unwrapRawPage(page: Page): Page {
  const candidate: unknown = Reflect.get(page, RAW_PAGE_SYMBOL)
  return typeof candidate === 'object' && candidate !== null ? (candidate as Page) : page
}

/** Lifecycle state of a tracked browser action. */
export type ActionStatus = 'running' | 'completed' | 'failed'

/** Immutable snapshot of a single tracked browser action execution. */
export interface ActionRecord {
  readonly id: string
  readonly name: string
  readonly target?: string | undefined
  readonly status: ActionStatus
  readonly startedAt: number
  readonly finishedAt?: number | undefined
  readonly durationMs?: number | undefined
  readonly error?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

/** Point-in-time aggregate metrics for a page action tracker. */
export interface ActionSnapshot {
  readonly activeCount: number
  readonly active: readonly ActionRecord[]
  readonly totalCompleted: number
  readonly totalFailed: number
  readonly isPageClosed: boolean
}

/** Optional contextual metadata attached to a tracked action invocation. */
export interface TrackActionOptions {
  readonly target?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

/** Observer callback notified whenever a tracked action completes or fails. */
export type ActionRecordListener = (record: ActionRecord) => void

function formatSafeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message || error.name : String(error)
  return redactProxyCredentials(raw)
}

/**
 * Per-page action execution monitor with bounded history, `PAGE_CLOSED` guards,
 * isolated subscriber dispatch, and automatic per-page WeakMap caching.
 */
export class ActionExecutionTracker {
  static readonly #registry = new WeakMap<Page, ActionExecutionTracker>()

  readonly #page: Page
  readonly #active = new Map<string, ActionRecord>()
  readonly #history: ActionRecord[] = []
  readonly #listeners = new Set<ActionRecordListener>()
  readonly #onPageClose: () => void
  #nextSequence = 0
  #totalCompleted = 0
  #totalFailed = 0
  #pageClosed = false
  #disposed = false

  constructor(page: Page) {
    this.#page = unwrapRawPage(page)
    this.#onPageClose = (): void => {
      this.#pageClosed = true
      this.#failAllActive('Page closed while action was running')
      this.dispose()
    }

    if (this.#isNativePageClosed()) {
      this.#pageClosed = true
    } else if (typeof this.#page.once === 'function') {
      this.#page.once('close', this.#onPageClose)
    }
  }

  /** Returns the shared tracker associated with `page`, creating one on first access. */
  static forPage(page: Page): ActionExecutionTracker {
    const rawPage = unwrapRawPage(page)
    const existing = ActionExecutionTracker.#registry.get(rawPage)
    if (existing !== undefined) {
      return existing
    }
    const created = new ActionExecutionTracker(rawPage)
    ActionExecutionTracker.#registry.set(rawPage, created)
    return created
  }

  /** Executes `fn` while tracking active state, timing, history, and `PAGE_CLOSED` guards. */
  async track<T>(
    name: string,
    fn: () => Promise<T>,
    options?: TrackActionOptions,
  ): Promise<T> {
    if (this.#isClosedOrDisposed()) {
      throw new BrowserDeckError('PAGE_CLOSED', `Page is closed; cannot execute action "${name}"`, {
        phase: name,
        details: {
          action: name,
          ...(options?.target !== undefined ? { target: options.target } : {}),
        },
      })
    }

    const id = `action-${++this.#nextSequence}`
    const runningRecord: ActionRecord = {
      id,
      name,
      status: 'running',
      startedAt: Date.now(),
      ...(options?.target !== undefined ? { target: options.target } : {}),
      ...(options?.metadata !== undefined ? { metadata: options.metadata } : {}),
    }
    this.#active.set(id, runningRecord)

    try {
      const result = await fn()
      this.#finish(runningRecord, 'completed')
      return result
    } catch (error: unknown) {
      this.#finish(runningRecord, 'failed', formatSafeErrorMessage(error))
      throw error
    }
  }

  /** Subscribes to finished action records and returns an idempotent unsubscribe function. */
  subscribe(listener: ActionRecordListener): () => void {
    if (this.#disposed) {
      return () => undefined
    }
    this.#listeners.add(listener)
    return (): void => {
      this.#listeners.delete(listener)
    }
  }

  /** Returns a point-in-time snapshot of active actions and cumulative counters. */
  getSnapshot(): ActionSnapshot {
    return {
      activeCount: this.#active.size,
      active: Array.from(this.#active.values()),
      totalCompleted: this.#totalCompleted,
      totalFailed: this.#totalFailed,
      isPageClosed: this.#pageClosed || this.#isNativePageClosed(),
    }
  }

  /** Returns a shallow copy of the bounded finished action history. */
  getHistory(): readonly ActionRecord[] {
    return [...this.#history]
  }

  /** Clears recorded action history without resetting cumulative counters. */
  clearHistory(): void {
    this.#history.length = 0
  }

  /** Detaches page listeners, evicts from WeakMap registry, and clears subscribers. */
  dispose(): void {
    if (this.#disposed) {
      return
    }
    this.#disposed = true

    if (ActionExecutionTracker.#registry.get(this.#page) === this) {
      ActionExecutionTracker.#registry.delete(this.#page)
    }

    if (typeof this.#page.off === 'function') {
      try {
        this.#page.off('close', this.#onPageClose)
      } catch {
        // Ignore teardown failures on already-closed pages
      }
    }

    this.#failAllActive('Tracker disposed while action was running')
    this.#listeners.clear()
  }

  #isNativePageClosed(): boolean {
    try {
      return this.#page.isClosed()
    } catch {
      return true
    }
  }

  #isClosedOrDisposed(): boolean {
    if (this.#disposed || this.#pageClosed) {
      return true
    }
    if (this.#isNativePageClosed()) {
      this.#pageClosed = true
      return true
    }
    return false
  }

  #failAllActive(reason: string): void {
    for (const record of Array.from(this.#active.values())) {
      this.#finish(record, 'failed', reason)
    }
  }

  #finish(
    runningRecord: ActionRecord,
    status: 'completed' | 'failed',
    errorMessage?: string,
  ): void {
    if (!this.#active.delete(runningRecord.id)) {
      return
    }

    const finishedAt = Date.now()
    const finishedRecord: ActionRecord = {
      ...runningRecord,
      status,
      finishedAt,
      durationMs: Math.max(0, finishedAt - runningRecord.startedAt),
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    }

    if (status === 'completed') {
      this.#totalCompleted += 1
    } else {
      this.#totalFailed += 1
    }

    this.#history.push(finishedRecord)
    if (this.#history.length > MAX_ACTION_HISTORY) {
      this.#history.splice(0, this.#history.length - MAX_ACTION_HISTORY)
    }

    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(finishedRecord)
      } catch {
        // Isolate subscriber failures so observers never break action execution
      }
    }
  }
}
