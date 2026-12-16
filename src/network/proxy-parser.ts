import { isIPv4, isIPv6 } from 'node:net'
import { redactProxyCredentials } from '../contracts/logger.js'
import type { ParsedProxy, ProxyConfig, ProxyProtocol } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'

export type { ParsedProxy, ProxyConfig, ProxyProtocol } from '../contracts/types.js'

const PORT_STRING_PATTERN = /^\d+$/
const DIGITS_AND_DOTS_PATTERN = /^[0-9.]+$/
const HOSTNAME_PATTERN =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/

function parseProxyProtocol(value: string): ProxyProtocol | undefined {
  switch (value.trim().toLowerCase()) {
    case 'http':
      return 'http'
    case 'https':
      return 'https'
    case 'socks4':
      return 'socks4'
    case 'socks4a':
      return 'socks4a'
    case 'socks5':
      return 'socks5'
    case 'socks5h':
      return 'socks5h'
    default:
      return undefined
  }
}

function redactInvalidProxyInput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return '<empty>'
  }

  let safe = redactProxyCredentials(trimmed)
  const schemeIdx = safe.indexOf('://')
  const authorityStart = schemeIdx >= 0 ? schemeIdx + 3 : 0
  const atIdx = safe.lastIndexOf('@')
  if (atIdx > authorityStart) {
    safe = `${safe.slice(0, authorityStart)}***:***@${safe.slice(atIdx + 1)}`
  }
  if (schemeIdx >= 0 || atIdx >= 0) {
    return safe
  }

  if (safe.startsWith('[')) {
    const closeIdx = safe.indexOf(']:')
    if (closeIdx > 1) {
      const colonIdx = safe.indexOf(':', closeIdx + 2)
      if (colonIdx >= 0) {
        return `${safe.slice(0, colonIdx)}:***:***`
      }
    }
    return safe
  }

  if (!isIPv6(safe)) {
    const parts = safe.split(':')
    if (parts.length >= 3) {
      return `${parts[0] ?? ''}:${parts[1] ?? ''}:***:***`
    }
  }
  return safe
}

function throwProxyInvalid(reason: string, rawInput?: string): never {
  const suffix = rawInput !== undefined ? `: ${redactInvalidProxyInput(rawInput)}` : ''
  throw new BrowserDeckError('PROXY_INVALID', `${reason}${suffix}`)
}

function validateHost(rawHost: string): string | undefined {
  const trimmed = rawHost.trim()
  if (trimmed.length === 0) {
    return undefined
  }
  if (trimmed.startsWith('[') || trimmed.endsWith(']')) {
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
      return undefined
    }
    const inner = trimmed.slice(1, -1)
    return isIPv6(inner) ? inner : undefined
  }
  if (isIPv6(trimmed)) {
    return trimmed
  }
  if (DIGITS_AND_DOTS_PATTERN.test(trimmed)) {
    return isIPv4(trimmed) ? trimmed : undefined
  }
  return trimmed.length <= 253 && HOSTNAME_PATTERN.test(trimmed) ? trimmed : undefined
}

function parsePortNumber(port: number): number | undefined {
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

function parsePortString(portRaw: string | undefined): number | undefined {
  return portRaw !== undefined && PORT_STRING_PATTERN.test(portRaw)
    ? parsePortNumber(Number(portRaw))
    : undefined
}

function buildParsedProxy(
  protocol: ProxyProtocol,
  host: string,
  port: number,
  username?: string,
  password?: string,
): ParsedProxy {
  return {
    protocol,
    host,
    port,
    ...(username !== undefined && username.length > 0 ? { username } : {}),
    ...(password !== undefined && password.length > 0 ? { password } : {}),
  }
}

function extractExplicitUrlPort(
  rawUrl: string,
  parsedUrl: URL,
  protocol: ProxyProtocol,
): number | undefined {
  if (parsedUrl.port.length > 0) {
    return parsePortString(parsedUrl.port)
  }
  if (protocol !== 'http' && protocol !== 'https') {
    return undefined
  }
  const schemeSep = rawUrl.indexOf('://')
  if (schemeSep < 0) {
    return undefined
  }
  const afterScheme = rawUrl.slice(schemeSep + 3)
  const pathStart = afterScheme.search(/[/?#]/)
  const authority = pathStart >= 0 ? afterScheme.slice(0, pathStart) : afterScheme
  const atIdx = authority.lastIndexOf('@')
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority
  const bracketEnd = hostPort.startsWith('[') ? hostPort.indexOf(']') : -1
  const colonIdx = bracketEnd >= 0 ? hostPort.indexOf(':', bracketEnd) : hostPort.lastIndexOf(':')
  return colonIdx >= 0 ? parsePortString(hostPort.slice(colonIdx + 1)) : undefined
}

function parseProxyUrl(trimmed: string): ParsedProxy {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch {
    throwProxyInvalid('Invalid proxy URL', trimmed)
  }

  const protocol = parseProxyProtocol(parsedUrl.protocol.replace(/:$/, ''))
  if (protocol === undefined) {
    throwProxyInvalid('Unsupported proxy protocol', trimmed)
  }
  if (
    (parsedUrl.pathname !== '' && parsedUrl.pathname !== '/') ||
    parsedUrl.search !== '' ||
    parsedUrl.hash !== ''
  ) {
    throwProxyInvalid('Invalid proxy URL path or query', trimmed)
  }

  const host = validateHost(parsedUrl.hostname)
  if (host === undefined) {
    throwProxyInvalid('Invalid proxy host', trimmed)
  }
  const port = extractExplicitUrlPort(trimmed, parsedUrl, protocol)
  if (port === undefined) {
    throwProxyInvalid('Invalid or missing proxy port', trimmed)
  }

  let username: string | undefined
  let password: string | undefined
  try {
    username = parsedUrl.username.length > 0 ? decodeURIComponent(parsedUrl.username) : undefined
    password = parsedUrl.password.length > 0 ? decodeURIComponent(parsedUrl.password) : undefined
  } catch {
    throwProxyInvalid('Invalid percent-encoded proxy credentials', trimmed)
  }

  return buildParsedProxy(protocol, host, port, username, password)
}

function parseBareHostPort(
  hostPort: string,
): { readonly host: string; readonly port: number } | undefined {
  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']:')
    if (closeIdx <= 1) {
      return undefined
    }
    const host = validateHost(hostPort.slice(0, closeIdx + 1))
    const port = parsePortString(hostPort.slice(closeIdx + 2))
    return host !== undefined && port !== undefined ? { host, port } : undefined
  }

  const parts = hostPort.split(':')
  if (parts.length !== 2) {
    return undefined
  }
  const host = validateHost(parts[0] ?? '')
  const port = parsePortString(parts[1])
  return host !== undefined && port !== undefined ? { host, port } : undefined
}

function tryParseBareUserInfo(trimmed: string): ParsedProxy | undefined {
  const atIdx = trimmed.lastIndexOf('@')
  if (atIdx <= 0) {
    return undefined
  }
  const parsedTarget = parseBareHostPort(trimmed.slice(atIdx + 1))
  if (parsedTarget === undefined) {
    return undefined
  }

  const userInfo = trimmed.slice(0, atIdx)
  const colonIdx = userInfo.indexOf(':')
  const username = colonIdx >= 0 ? userInfo.slice(0, colonIdx) : userInfo
  const password = colonIdx >= 0 ? userInfo.slice(colonIdx + 1) : undefined
  if (username.length === 0) {
    throwProxyInvalid('Invalid proxy credentials', trimmed)
  }
  return buildParsedProxy('http', parsedTarget.host, parsedTarget.port, username, password)
}

function parseBracketedIpv6(trimmed: string): ParsedProxy {
  const closeIdx = trimmed.indexOf(']')
  if (closeIdx <= 1 || trimmed[closeIdx + 1] !== ':') {
    throwProxyInvalid('Invalid bracketed IPv6 proxy format', trimmed)
  }
  const host = validateHost(trimmed.slice(0, closeIdx + 1))
  if (host === undefined) {
    throwProxyInvalid('Invalid bracketed IPv6 proxy host', trimmed)
  }

  const restParts = trimmed.slice(closeIdx + 2).split(':')
  const port = parsePortString(restParts[0])
  if (port === undefined) {
    throwProxyInvalid('Invalid proxy port', trimmed)
  }
  if (restParts.length === 1) {
    return buildParsedProxy('http', host, port)
  }
  if (restParts.length === 2) {
    throwProxyInvalid('Incomplete proxy credentials', trimmed)
  }

  const username = restParts[1] ?? ''
  if (username.length === 0) {
    throwProxyInvalid('Empty proxy username', trimmed)
  }
  return buildParsedProxy('http', host, port, username, restParts.slice(2).join(':'))
}

function tryParseUnbracketedIpv6(parts: readonly string[]): ParsedProxy | undefined {
  const candidateIndexes: number[] = []
  for (let idx = 2; idx <= parts.length - 3; idx++) {
    candidateIndexes.push(idx)
  }
  if (parts.length >= 3) {
    candidateIndexes.push(parts.length - 1)
  }

  for (const portIdx of candidateIndexes) {
    const port = parsePortString(parts[portIdx])
    if (port === undefined) {
      continue
    }
    const candidateHost = parts.slice(0, portIdx).join(':')
    if (!isIPv6(candidateHost)) {
      continue
    }
    if (portIdx === parts.length - 1) {
      return buildParsedProxy('http', candidateHost, port)
    }
    const username = parts[portIdx + 1] ?? ''
    if (username.length === 0) {
      return undefined
    }
    return buildParsedProxy('http', candidateHost, port, username, parts.slice(portIdx + 2).join(':'))
  }
  return undefined
}

function looksLikeHostPortCredentials(trimmed: string): boolean {
  const parts = trimmed.split(':')
  if (parts.length < 4) {
    return false
  }
  const host = parts[0] ?? ''
  if (validateHost(host) === undefined || parsePortString(parts[1]) === undefined) {
    return false
  }
  return isIPv4(host) || host.includes('.') || host.toLowerCase() === 'localhost'
}

/**
 * Parses a proxy specification from URL (`scheme://[user:pass@]host:port`),
 * bare credentials (`user:pass@host:port`), `host:port`, `[ipv6]:port`, or
 * `host:port:user:pass` (preserving colons inside passwords) into a normalized `ParsedProxy`.
 */
export function parseProxyString(raw: string): ParsedProxy {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throwProxyInvalid('Proxy string must not be empty')
  }
  if (trimmed.includes('://')) {
    return parseProxyUrl(trimmed)
  }
  if (trimmed.startsWith('[')) {
    return parseBracketedIpv6(trimmed)
  }
  if (!looksLikeHostPortCredentials(trimmed)) {
    const bareUserInfo = tryParseBareUserInfo(trimmed)
    if (bareUserInfo !== undefined) {
      return bareUserInfo
    }
  }

  const parts = trimmed.split(':')
  if (parts.length === 2) {
    const host = validateHost(parts[0] ?? '')
    const port = parsePortString(parts[1])
    if (host === undefined || port === undefined) {
      throwProxyInvalid(host === undefined ? 'Invalid proxy host' : 'Invalid proxy port', trimmed)
    }
    return buildParsedProxy('http', host, port)
  }

  if (parts.length > 2) {
    const ipv6Proxy = tryParseUnbracketedIpv6(parts)
    if (ipv6Proxy !== undefined) {
      return ipv6Proxy
    }
  }

  if (parts.length >= 4) {
    const host = validateHost(parts[0] ?? '')
    const port = parsePortString(parts[1])
    const username = parts[2] ?? ''
    if (host === undefined) {
      throwProxyInvalid('Invalid proxy host', trimmed)
    }
    if (port === undefined) {
      throwProxyInvalid('Invalid proxy port', trimmed)
    }
    if (username.length === 0) {
      throwProxyInvalid('Empty proxy username', trimmed)
    }
    return buildParsedProxy('http', host, port, username, parts.slice(3).join(':'))
  }

  throwProxyInvalid('Invalid proxy format', trimmed)
}

/**
 * Normalizes either a proxy string or a structured `ProxyConfig` into a validated `ParsedProxy`.
 */
export function normalizeProxyConfig(input: ProxyConfig | string): ParsedProxy {
  if (typeof input === 'string') {
    return parseProxyString(input)
  }
  const protocol =
    input.protocol === undefined ? 'http' : parseProxyProtocol(String(input.protocol))
  if (protocol === undefined) {
    throwProxyInvalid('Unsupported proxy protocol')
  }
  const host = validateHost(input.host)
  if (host === undefined) {
    throwProxyInvalid('Invalid proxy host')
  }
  const port = parsePortNumber(input.port)
  if (port === undefined) {
    throwProxyInvalid('Invalid proxy port')
  }
  return buildParsedProxy(protocol, host, port, input.username, input.password)
}

/**
 * Converts a `ProxyProtocol` into a Chromium-compatible `--proxy-server` scheme.
 * Maps `socks5h` to `socks5` and `socks4a` to `socks4`.
 */
export function toChromiumProxyScheme(protocol: ProxyProtocol | string): string {
  const parsed = parseProxyProtocol(protocol)
  if (parsed === undefined) {
    throwProxyInvalid('Unsupported proxy scheme', protocol)
  }
  if (parsed === 'socks5h') {
    return 'socks5'
  }
  return parsed === 'socks4a' ? 'socks4' : parsed
}

/**
 * Wraps an unbracketed IPv6 host in square brackets without double-bracketing,
 * leaving IPv4 addresses and hostnames unchanged.
 */
export function formatProxyHost(host: string): string {
  const trimmed = host.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
  }
  return trimmed.includes(':') ? `[${trimmed}]` : trimmed
}
