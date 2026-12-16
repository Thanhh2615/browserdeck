import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import { BrowserDeckError } from '../errors.js'

/** Cleanup callback invoked when shutdown is initiated. */
export type ShutdownHook = () => Promise<void> | void

/** Options controlling reversible state reset on `ShutdownController`. */
export interface ShutdownResetOptions {
  readonly clearHooks?: boolean | undefined
}

interface RegisteredShutdownHook {
  readonly fn: ShutdownHook
}

/**
 * Coordinates graceful shutdown across SDK subsystems with an AbortSignal,
 * idempotent initiation, error-collecting hook execution, and reversible reset.
 */
export class ShutdownController {
  #isShuttingDown = false
  #abortController = new AbortController()
  readonly #hooks = new Set<RegisteredShutdownHook>()
  #inFlight: Promise<readonly Error[]> | null = null
  readonly #logger: Logger

  constructor(logger?: Logger) {
    this.#logger = logger ?? NOOP_LOGGER
  }

  /** Whether shutdown has been initiated and not yet reset. */
  get isShuttingDown(): boolean {
    return this.#isShuttingDown
  }

  /** AbortSignal aborted as soon as `initiate()` begins. */
  get signal(): AbortSignal {
    return this.#abortController.signal
  }

  /**
   * Registers a teardown hook to run on `initiate()`.
   * Returns an idempotent unsubscribe function.
   */
  onShutdown(hook: ShutdownHook): () => void {
    const entry: RegisteredShutdownHook = { fn: hook }
    this.#hooks.add(entry)
    let removed = false

    return (): void => {
      if (removed) {
        return
      }
      removed = true
      this.#hooks.delete(entry)
    }
  }

  /**
   * Initiates shutdown, aborts the signal, and runs all registered hooks safely.
   * Concurrent or repeated calls before `reset()` share the same promise.
   */
  initiate(): Promise<readonly Error[]> {
    if (this.#inFlight !== null) {
      return this.#inFlight
    }

    this.#isShuttingDown = true
    this.#abortController.abort(
      new BrowserDeckError('SHUTDOWN_IN_PROGRESS', 'Shutdown initiated', {
        phase: 'shutdown',
      }),
    )

    const snapshot = Array.from(this.#hooks)
    const run = Promise.resolve().then(() => this.#runHooks(snapshot))
    this.#inFlight = run
    return run
  }

  /**
   * Restores a clean non-shutting-down state with a fresh AbortController.
   * Preserves registered teardown hooks by default unless `clearHooks: true` is passed.
   */
  reset(options?: ShutdownResetOptions): void {
    this.#isShuttingDown = false
    this.#abortController = new AbortController()
    this.#inFlight = null
    if (options?.clearHooks === true) {
      this.#hooks.clear()
    }
  }

  /** Throws `BrowserDeckError('SHUTDOWN_IN_PROGRESS')` if shutdown is active. */
  throwIfShuttingDown(context?: string): void {
    if (!this.#isShuttingDown) {
      return
    }
    const message =
      context !== undefined && context.length > 0
        ? `Shutdown in progress during ${context}`
        : 'Shutdown in progress'
    throw new BrowserDeckError('SHUTDOWN_IN_PROGRESS', message, {
      phase: context,
      details: context !== undefined ? { context } : undefined,
    })
  }

  async #runHooks(hooks: readonly RegisteredShutdownHook[]): Promise<readonly Error[]> {
    const errors: Error[] = []

    for (const entry of hooks) {
      try {
        await entry.fn()
      } catch (error: unknown) {
        const normalized = error instanceof Error ? error : new Error(String(error))
        errors.push(normalized)
        this.#logger.warn('Shutdown hook failed', { error: redactProxyCredentials(normalized.message) })
      }
    }

    return errors
  }
}
