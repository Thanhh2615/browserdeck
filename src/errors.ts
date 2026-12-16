import { redactProxyCredentials } from './contracts/logger.js'

const BROWSERDECK_ERROR_BRAND = Symbol.for('browserdeck.BrowserDeckError')

/** Machine-readable error codes covering all BrowserDeck SDK phases. */
export type BrowserDeckErrorCode =
  | 'INVALID_CONFIG'
  | 'SHUTDOWN_IN_PROGRESS'
  | 'LOCK_TIMEOUT'
  | 'LOCK_ERROR'
  | 'PROCESS_LAUNCH_FAILED'
  | 'PROCESS_TERMINATION_FAILED'
  | 'ORPHAN_CLEANUP_FAILED'
  | 'PORT_ALLOCATION_FAILED'
  | 'CDP_CONNECTION_FAILED'
  | 'PAGE_ACQUISITION_FAILED'
  | 'PAGE_CLOSED'
  | 'PROXY_INVALID'
  | 'PROXY_UNREACHABLE'
  | 'TUNNEL_FAILED'
  | 'TUNNEL_CIRCUIT_OPEN'
  | 'SSRF_BLOCKED'
  | 'EXIT_IP_FAILED'
  | 'LAYOUT_UNAVAILABLE'
  | 'LAYOUT_TIMEOUT'
  | 'ARG_POLICY_VIOLATION'
  | 'PROFILE_STORE_ERROR'
  | 'REMOTE_SYNC_FAILED'
  | 'FINGERPRINT_ERROR'
  | 'DOWNLOAD_FAILED'
  | 'INTEGRITY_CHECK_FAILED'
  | 'ARCHIVE_SECURITY_ERROR'
  | 'ACTION_FAILED'
  | 'INTERNAL_ERROR'

/** Error codes considered transient and safe to retry by default. */
export const RETRYABLE_ERROR_CODES: ReadonlySet<BrowserDeckErrorCode> = new Set<BrowserDeckErrorCode>([
  'LOCK_TIMEOUT',
  'PORT_ALLOCATION_FAILED',
  'CDP_CONNECTION_FAILED',
  'PAGE_ACQUISITION_FAILED',
  'PROXY_UNREACHABLE',
  'TUNNEL_FAILED',
  'TUNNEL_CIRCUIT_OPEN',
  'EXIT_IP_FAILED',
  'LAYOUT_TIMEOUT',
  'REMOTE_SYNC_FAILED',
  'DOWNLOAD_FAILED',
])

/** Optional metadata attached to a `BrowserDeckError`. */
export interface BrowserDeckErrorOptions {
  readonly profileId?: string | undefined
  readonly phase?: string | undefined
  readonly retryable?: boolean | undefined
  readonly details?: Readonly<Record<string, unknown>> | undefined
  readonly cause?: unknown
}

function areDetailsUnchanged(
  existing: Readonly<Record<string, unknown>> | undefined,
  incoming: Readonly<Record<string, unknown>>,
): boolean {
  if (existing === undefined) {
    return false
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (!Object.prototype.hasOwnProperty.call(existing, key) || !Object.is(existing[key], value)) {
      return false
    }
  }
  return true
}

function hasBrowserDeckErrorBrand(value: unknown): value is BrowserDeckError {
  return (
    value instanceof Error &&
    Reflect.get(value, BROWSERDECK_ERROR_BRAND) === true &&
    typeof Reflect.get(value, 'code') === 'string'
  )
}

/** Structured SDK error carrying an explicit machine-readable `code` and retryability flag. */
export class BrowserDeckError extends Error {
  static {
    Object.defineProperty(BrowserDeckError.prototype, BROWSERDECK_ERROR_BRAND, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    })
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    return hasBrowserDeckErrorBrand(value)
  }

  readonly code: BrowserDeckErrorCode
  readonly profileId?: string | undefined
  readonly phase?: string | undefined
  readonly retryable: boolean
  readonly details?: Readonly<Record<string, unknown>> | undefined

  constructor(
    code: BrowserDeckErrorCode,
    message: string,
    options?: BrowserDeckErrorOptions,
  ) {
    const safeMessage = redactProxyCredentials(message)
    super(safeMessage, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = new.target.name
    this.code = code
    this.retryable = options?.retryable ?? RETRYABLE_ERROR_CODES.has(code)
    if (options?.profileId !== undefined) {
      this.profileId = options.profileId
    }
    if (options?.phase !== undefined) {
      this.phase = options.phase
    }
    if (options?.details !== undefined) {
      this.details = options.details
    }
    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(this, new.target)
    }
  }

  /** Formats a single-line diagnostic summary without leaking proxy credentials. */
  getDetailedMessage(): string {
    const parts = [`${this.name}[${this.code}]: ${redactProxyCredentials(this.message)}`]

    if (this.profileId !== undefined) {
      parts.push(`profile=${this.profileId}`)
    }
    if (this.phase !== undefined) {
      parts.push(`phase=${this.phase}`)
    }
    if (this.cause !== undefined) {
      const causeText =
        this.cause instanceof Error
          ? `${this.cause.name}: ${redactProxyCredentials(this.cause.message)}`
          : redactProxyCredentials(String(this.cause))
      parts.push(`cause=${causeText}`)
    }

    return parts.join(' | ')
  }

  /**
   * Wraps an unknown thrown value into a `BrowserDeckError`.
   * Returns existing `BrowserDeckError` instances unchanged when no new metadata needs merging.
   */
  static wrap(
    error: unknown,
    fallbackCode: BrowserDeckErrorCode,
    options?: BrowserDeckErrorOptions,
  ): BrowserDeckError {
    if (hasBrowserDeckErrorBrand(error)) {
      if (options === undefined) {
        return error
      }
      const nextProfileId = error.profileId ?? options.profileId
      const nextPhase = error.phase ?? options.phase
      const nextRetryable = options.retryable ?? error.retryable
      const nextCause = error.cause !== undefined ? error.cause : options.cause
      const detailsChanged =
        options.details !== undefined && !areDetailsUnchanged(error.details, options.details)

      if (
        nextProfileId === error.profileId &&
        nextPhase === error.phase &&
        nextRetryable === error.retryable &&
        Object.is(nextCause, error.cause) &&
        !detailsChanged
      ) {
        return error
      }

      const nextDetails =
        options.details !== undefined ? { ...error.details, ...options.details } : error.details
      const enriched = new BrowserDeckError(error.code, error.message, {
        profileId: nextProfileId,
        phase: nextPhase,
        retryable: nextRetryable,
        details: nextDetails,
        cause: nextCause,
      })
      if (error.stack !== undefined) {
        enriched.stack = error.stack
      }
      return enriched
    }

    const rawMessage = error instanceof Error ? error.message || fallbackCode : String(error)
    return new BrowserDeckError(fallbackCode, rawMessage, {
      ...options,
      cause: options?.cause !== undefined ? options.cause : error,
    })
  }
}

/** Type guard checking whether an unknown thrown value is a `BrowserDeckError`. */
export function isBrowserDeckError(error: unknown): error is BrowserDeckError {
  return hasBrowserDeckErrorBrand(error)
}
