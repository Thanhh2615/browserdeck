import { isIPv6 } from 'node:net'

/** Structured logger contract injected by host applications. */
export interface Logger {
  debug(message: string, context?: Readonly<Record<string, unknown>>): void
  info(message: string, context?: Readonly<Record<string, unknown>>): void
  warn(message: string, context?: Readonly<Record<string, unknown>>): void
  error(message: string, context?: Readonly<Record<string, unknown>>): void
}

const noop = (): void => {}

/** Silent default logger used when the caller does not provide a `Logger`. */
export const NOOP_LOGGER: Logger = {
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
}

/** Progress event payload emitted during browser lifecycle and provisioning flows. */
export interface ProgressEvent {
  readonly stage: string
  readonly progress?: number | undefined
  readonly message?: string | undefined
  readonly profileId?: string | undefined
  readonly details?: Readonly<Record<string, unknown>> | undefined
}

/** Optional callback receiving structured lifecycle progress events. */
export type ProgressCallback = (event: ProgressEvent) => void

const URL_AUTHORITY_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s"'`<>/?#,;]+)/g
const NON_WHITESPACE_TOKEN_PATTERN = /[^\s"'`<>]+/g
const HOST_PORT_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+):\d{1,5}$/
const HOST_LABEL_PATTERN = /^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+$|^[a-zA-Z][a-zA-Z0-9-]{2,}$/
const PORT_DIGITS_PATTERN = /^\d{1,5}$/

function isProxyListSegment(segment: string): boolean {
  return (
    segment.includes('://') ||
    segment.includes('@') ||
    segment.includes('=') ||
    HOST_PORT_PATTERN.test(segment)
  )
}

function redactToken(token: string): string {
  if (token.includes(';') || token.includes(',')) {
    const parts = token.split(/([,;])/)
    const proxyLikeCount = parts.filter(
      (segment) => segment !== ';' && segment !== ',' && isProxyListSegment(segment),
    ).length
    if (token.includes('://') || proxyLikeCount >= 2) {
      return parts
        .map((segment) => (segment === ';' || segment === ',' ? segment : redactToken(segment)))
        .join('')
    }
  }
  if (token.includes('://')) {
    return token
  }

  let leading = ''
  let trailing = ''
  let core = token
  if (core.startsWith('(') && core.length > 1) {
    leading = '('
    core = core.slice(1)
    if (core.endsWith(')') && core.length > 1) {
      trailing = ')'
      core = core.slice(0, -1)
    }
  }

  let eqIndex = core.indexOf('=')
  while (eqIndex > 0) {
    const prefix = core.slice(0, eqIndex)
    if (prefix.includes(':') || prefix.includes('@') || !/^[a-zA-Z0-9_.-]+$/.test(prefix)) {
      break
    }
    leading += `${prefix}=`
    core = core.slice(eqIndex + 1)
    eqIndex = core.indexOf('=')
  }

  const atIndex = core.lastIndexOf('@')
  if (atIndex > 0) {
    const userinfo = core.slice(0, atIndex)
    const afterAt = core.slice(atIndex + 1)
    const punctMatch = /[,;.)]+$/.exec(afterAt)
    const trailingPunct = punctMatch ? punctMatch[0] : ''
    const hostPort = trailingPunct.length > 0 ? afterAt.slice(0, -trailingPunct.length) : afterAt
    if (userinfo.includes(':') && HOST_PORT_PATTERN.test(hostPort)) {
      return `${leading}***:***@${hostPort}${trailingPunct}${trailing}`
    }
  }

  if (core.startsWith('[')) {
    const closeIdx = core.indexOf(']:')
    if (closeIdx > 1) {
      const ipv6Host = core.slice(1, closeIdx)
      const restParts = core.slice(closeIdx + 2).split(':')
      const port = restParts[0]
      if (
        isIPv6(ipv6Host) &&
        port !== undefined &&
        PORT_DIGITS_PATTERN.test(port) &&
        restParts.length >= 3
      ) {
        return `${leading}[${ipv6Host}]:${port}:***:***${trailing}`
      }
    }
    return token
  }

  const parts = core.split(':')
  if (parts.length < 4 || isIPv6(core)) {
    return token
  }

  for (let portIdx = 2; portIdx <= parts.length - 3; portIdx++) {
    const candidatePort = parts[portIdx]
    if (candidatePort === undefined || !PORT_DIGITS_PATTERN.test(candidatePort)) {
      continue
    }
    const candidateHost = parts.slice(0, portIdx).join(':')
    if (isIPv6(candidateHost)) {
      return `${leading}${candidateHost}:${candidatePort}:***:***${trailing}`
    }
  }

  const host = parts[0]
  const port = parts[1]
  if (
    host !== undefined &&
    port !== undefined &&
    HOST_LABEL_PATTERN.test(host) &&
    PORT_DIGITS_PATTERN.test(port)
  ) {
    return `${leading}${host}:${port}:***:***${trailing}`
  }

  return token
}

/**
 * Redacts embedded proxy credentials across URL (`scheme://user:pass@host`),
 * colon (`host:port:user:pass`, IPv6), and bare (`user:pass@host:port`) formats
 * while preserving non-credential URLs and strings intact.
 */
export function redactProxyCredentials(input: string): string {
  const afterUrlPass = input.replace(
    URL_AUTHORITY_PATTERN,
    (match: string, scheme: string, authority: string) => {
      const atIndex = authority.lastIndexOf('@')
      if (atIndex <= 0) {
        return match
      }
      const userinfo = authority.slice(0, atIndex)
      const hostPart = authority.slice(atIndex + 1)
      if (hostPart.length === 0) {
        return match
      }
      const redactedUserinfo = userinfo.includes(':') ? '***:***' : '***'
      return `${scheme}${redactedUserinfo}@${hostPart}`
    },
  )

  return afterUrlPass.replace(NON_WHITESPACE_TOKEN_PATTERN, redactToken)
}

/** Dispatches a progress event safely without allowing callback failures to crash launches. */
export function emitProgress(
  callback: ProgressCallback | undefined,
  event: ProgressEvent,
  logger?: Logger,
): void {
  if (callback === undefined) {
    return
  }

  const logCallbackError = (error: unknown): void => {
    const raw = error instanceof Error ? error.message : String(error)
    logger?.warn('Progress callback failed', {
      stage: event.stage,
      error: redactProxyCredentials(raw),
    })
  }

  try {
    const result: unknown = callback(event)
    if (
      result !== null &&
      typeof result === 'object' &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      Promise.resolve(result).catch(logCallbackError)
    }
  } catch (error: unknown) {
    logCallbackError(error)
  }
}
