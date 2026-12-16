import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import type { AddressInfo, Server as TcpServer, Socket } from 'node:net'
import { SocksClient } from 'socks'
import type { SocksProxy } from 'socks'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import { BrowserDeckError } from '../errors.js'
import { formatProxyHost } from './proxy-parser.js'
import type { ParsedProxy } from './proxy-parser.js'

const DEFAULT_LISTEN_HOST = '127.0.0.1'
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const DEFAULT_FAILURE_THRESHOLD = 5
const DEFAULT_COOLDOWN_MS = 30_000
const STOP_TIMEOUT_MS = 5_000

/** Circuit breaker state for upstream SOCKS connectivity. */
export type TunnelCircuitState = 'closed' | 'open' | 'half-open'
/** Snapshot of a `SocksTunnel`'s health, circuit breaker state, and reference count. */
export interface SocksTunnelHealth {
  readonly state: TunnelCircuitState
  readonly consecutiveFailures: number
  readonly lastError?: string | undefined
  readonly nextRetryAt?: number | undefined
  readonly activeConnections: number
  readonly refCount: number
}
/** Configuration options for `SocksTunnel`. */
export interface SocksTunnelOptions {
  readonly upstream: ParsedProxy
  readonly listenHost?: string | undefined
  readonly listenPort?: number | undefined
  readonly connectTimeoutMs?: number | undefined
  readonly failureThreshold?: number | undefined
  readonly cooldownMs?: number | undefined
  readonly now?: (() => number) | undefined
  readonly logger?: Logger | undefined
}
type SocksEndpoint = { readonly host: string; readonly port: number }
type AcquiredSocksTunnel = { readonly host: string; readonly port: number; readonly proxyUrl: string }
type SharedSocksTunnel = { readonly tunnel: SocksTunnel; readonly host: string; readonly port: number; readonly key: string; refCount: number }
type ResolvedSocksConfig = { readonly [K in keyof SocksTunnelOptions]-?: Exclude<SocksTunnelOptions[K], undefined> } & { readonly proxyType: 4 | 5 }

function resolveSocksProxyType(protocol: ParsedProxy['protocol']): 4 | 5 {
  if (protocol === 'socks4' || protocol === 'socks4a') return 4
  if (protocol === 'socks5' || protocol === 'socks5h') return 5
  throw new BrowserDeckError('PROXY_INVALID', 'SocksTunnel requires a socks4, socks4a, socks5, or socks5h upstream proxy')
}

function validatePositive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new BrowserDeckError('INVALID_CONFIG', `${name} must be a positive finite number`)
  }
  return value
}

function shutdownError(message: string, profileId?: string): BrowserDeckError {
  return new BrowserDeckError('SHUTDOWN_IN_PROGRESS', message, profileId !== undefined ? { profileId } : undefined)
}

function readExact(socket: Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (length === 0) return resolve(Buffer.alloc(0))
    if (socket.destroyed) return reject(new Error('Socket destroyed'))
    const chunks: Buffer[] = []
    let remaining = length
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      socket.removeListener('readable', onReadable)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      fn()
    }
    const onReadable = (): void => {
      while (remaining > 0) {
        const chunk = socket.read(remaining) as Buffer | null
        if (chunk === null) break
        chunks.push(chunk)
        remaining -= chunk.length
      }
      if (remaining === 0) finish(() => resolve(Buffer.concat(chunks, length)))
    }
    const onError = (err: Error): void => finish(() => reject(err))
    const onClose = (): void => finish(() => reject(new Error('Socket closed during handshake')))
    onReadable()
    if (!settled) {
      socket.on('readable', onReadable)
      socket.on('error', onError)
      socket.on('close', onClose)
    }
  })
}

function sendSocksReplyAndClose(socket: Socket, rep: number): void {
  if (socket.destroyed) return
  const reply = Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
  if (socket.writable) return void socket.end(reply, () => { if (!socket.destroyed) socket.destroy() })
  socket.destroy()
}

function buildCanonicalProxyKey(u: ParsedProxy): string {
  const parts = [u.protocol, u.host, String(u.port), u.username ?? '', u.password ?? '']
  return createHash('sha256').update(parts.map((p) => `${p.length}:${p}`).join('|')).digest('hex')
}

async function parseDestHost(socket: Socket, atyp: number): Promise<string | undefined> {
  if (atyp === 0x01) {
    const b = await readExact(socket, 4)
    return `${b[0] ?? 0}.${b[1] ?? 0}.${b[2] ?? 0}.${b[3] ?? 0}`
  }
  if (atyp === 0x03) {
    const lenBuf = await readExact(socket, 1)
    return (await readExact(socket, lenBuf[0] ?? 0)).toString('utf8')
  }
  if (atyp === 0x04) {
    const b = await readExact(socket, 16)
    const groups: string[] = []
    for (let i = 0; i < 16; i += 2) groups.push((((b[i] ?? 0) << 8) | (b[i + 1] ?? 0)).toString(16))
    return groups.join(':')
  }
  return undefined
}

function closeTcpServer(server: TcpServer): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => { server.unref(); finish() }, STOP_TIMEOUT_MS)
    timer.unref()
    server.close(() => finish())
  })
}

/**
 * Local unauthenticated SOCKS5 loopback server forwarding traffic to an upstream
 * SOCKS4/4a/5/5h proxy while preserving remote domains and enforcing a circuit breaker.
 */
export class SocksTunnel {
  readonly #cfg: ResolvedSocksConfig
  #server: TcpServer | undefined
  #startPromise: Promise<SocksEndpoint> | undefined
  #localHost: string
  #localPort = 0
  #stopGeneration = 0
  readonly #connections = new Set<Socket>()
  readonly #upstreamSockets = new Set<Socket>()
  #circuitState: TunnelCircuitState = 'closed'
  #consecutiveFailures = 0
  #lastError: string | undefined
  #nextRetryAt: number | undefined
  #halfOpenProbeInFlight = false

  constructor(options: SocksTunnelOptions) {
    const proxyType = resolveSocksProxyType(options.upstream.protocol)
    const listenHost = options.listenHost ?? DEFAULT_LISTEN_HOST
    const listenPort = options.listenPort ?? 0
    if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
      throw new BrowserDeckError('INVALID_CONFIG', 'listenPort must be an integer between 0 and 65535')
    }
    this.#cfg = {
      upstream: options.upstream,
      proxyType,
      listenHost,
      listenPort,
      connectTimeoutMs: validatePositive(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, 'connectTimeoutMs'),
      failureThreshold: Math.floor(validatePositive(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD, 'failureThreshold')),
      cooldownMs: validatePositive(options.cooldownMs ?? DEFAULT_COOLDOWN_MS, 'cooldownMs'),
      now: options.now ?? (() => Date.now()),
      logger: options.logger ?? NOOP_LOGGER,
    }
    this.#localHost = listenHost
  }

  get localHost(): string { return this.#localHost }
  get localPort(): number { return this.#localPort }
  get isRunning(): boolean { return this.#server?.listening === true }

  /** Starts the local SOCKS5 loopback TCP server. */
  async start(): Promise<SocksEndpoint> {
    if (this.#server?.listening === true) return { host: this.#localHost, port: this.#localPort }
    if (this.#startPromise !== undefined) return this.#startPromise
    const startGen = this.#stopGeneration
    const task = this.#startServer(startGen).finally(() => {
      if (this.#startPromise === task) this.#startPromise = undefined
    })
    this.#startPromise = task
    return task
  }

  /** Destroys active sockets and closes the local TCP server idempotently. */
  async stop(): Promise<void> {
    this.#stopGeneration += 1
    this.#halfOpenProbeInFlight = false
    for (const sock of this.#connections) sock.destroy()
    for (const sock of this.#upstreamSockets) sock.destroy()
    this.#connections.clear()
    this.#upstreamSockets.clear()
    const server = this.#server
    this.#server = undefined
    this.#localPort = 0
    if (server !== undefined) await closeTcpServer(server)
  }

  /** Returns the current circuit breaker and connection health snapshot. */
  getHealth(refCount = 0): SocksTunnelHealth {
    const state = this.#effectiveCircuitState()
    return {
      state,
      consecutiveFailures: this.#consecutiveFailures,
      ...(this.#lastError !== undefined ? { lastError: this.#lastError } : {}),
      ...(state === 'open' && this.#nextRetryAt !== undefined ? { nextRetryAt: this.#nextRetryAt } : {}),
      activeConnections: this.#connections.size,
      refCount,
    }
  }

  #startServer(startGen: number): Promise<SocksEndpoint> {
    return new Promise((resolve, reject) => {
      let settled = false
      const server = createServer((clientSocket) => {
        this.#connections.add(clientSocket)
        clientSocket.once('close', () => this.#connections.delete(clientSocket))
        void this.#handleConnection(clientSocket)
      })
      server.on('error', (error: Error) => {
        this.#cfg.logger.error('SOCKS tunnel server error', {
          upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}`,
          error: redactProxyCredentials(error.message),
        })
        if (!settled) {
          settled = true
          reject(new BrowserDeckError('TUNNEL_FAILED', 'SOCKS tunnel failed to listen', { cause: error }))
        }
      })
      server.listen(this.#cfg.listenPort, this.#cfg.listenHost, () => {
        if (settled) return
        settled = true
        const addr = server.address() as AddressInfo | string | null
        if (addr === null || typeof addr === 'string') {
          void closeTcpServer(server).finally(() => reject(new BrowserDeckError('TUNNEL_FAILED', 'Failed to resolve SOCKS tunnel address')))
          return
        }
        if (this.#stopGeneration !== startGen) {
          void closeTcpServer(server).finally(() => reject(shutdownError('SOCKS tunnel stopped during start')))
          return
        }
        this.#server = server
        this.#localHost = addr.address
        this.#localPort = addr.port
        this.#cfg.logger.info('SOCKS tunnel started', { listenHost: this.#localHost, listenPort: this.#localPort, upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}` })
        resolve({ host: this.#localHost, port: this.#localPort })
      })
    })
  }

  #effectiveCircuitState(): TunnelCircuitState {
    if (this.#circuitState === 'open' && this.#nextRetryAt !== undefined && this.#cfg.now() >= this.#nextRetryAt) {
      return 'half-open'
    }
    return this.#circuitState
  }

  #tryAcquireCircuitSlot(): { readonly allowed: boolean; readonly isHalfOpenProbe: boolean } {
    const state = this.#effectiveCircuitState()
    if (state === 'open') return { allowed: false, isHalfOpenProbe: false }
    if (state === 'half-open') {
      if (this.#halfOpenProbeInFlight) return { allowed: false, isHalfOpenProbe: false }
      this.#circuitState = 'half-open'
      this.#halfOpenProbeInFlight = true
      return { allowed: true, isHalfOpenProbe: true }
    }
    return { allowed: true, isHalfOpenProbe: false }
  }

  #recordUpstreamResult(success: boolean, isHalfOpenProbe: boolean, reason?: string): void {
    if (isHalfOpenProbe) this.#halfOpenProbeInFlight = false
    if (success) {
      this.#circuitState = 'closed'
      this.#consecutiveFailures = 0
      this.#lastError = undefined
      this.#nextRetryAt = undefined
      return
    }
    this.#consecutiveFailures += 1
    this.#lastError = redactProxyCredentials(reason ?? 'Upstream connect failed')
    if (isHalfOpenProbe || this.#consecutiveFailures >= this.#cfg.failureThreshold) {
      this.#circuitState = 'open'
      this.#nextRetryAt = this.#cfg.now() + this.#cfg.cooldownMs
      this.#cfg.logger.warn('SOCKS tunnel circuit opened', {
        upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}`,
        consecutiveFailures: this.#consecutiveFailures,
        cooldownMs: this.#cfg.cooldownMs,
      })
    }
  }

  async #handleConnection(clientSocket: Socket): Promise<void> {
    clientSocket.setNoDelay(true)
    clientSocket.setTimeout(this.#cfg.connectTimeoutMs)
    const onTimeout = (): void => { clientSocket.destroy() }
    clientSocket.once('timeout', onTimeout)

    try {
      const greeting = await readExact(clientSocket, 2)
      if (greeting[0] !== 0x05) return void clientSocket.destroy()
      const methods = await readExact(clientSocket, greeting[1] ?? 0)
      const selected = methods.includes(0x00) ? 0x00 : methods.includes(0x02) ? 0x02 : 0xff
      clientSocket.write(Buffer.from([0x05, selected]))
      if (selected === 0xff) return void clientSocket.destroy()
      if (selected === 0x02) {
        const authHead = await readExact(clientSocket, 2)
        await readExact(clientSocket, authHead[1] ?? 0)
        const plenBuf = await readExact(clientSocket, 1)
        await readExact(clientSocket, plenBuf[0] ?? 0)
        clientSocket.write(Buffer.from([0x01, 0x00]))
      }

      const header = await readExact(clientSocket, 4)
      if (header[0] !== 0x05 || header[1] !== 0x01) return sendSocksReplyAndClose(clientSocket, 0x07)
      const destHost = await parseDestHost(clientSocket, header[3] ?? 0)
      if (destHost === undefined) return sendSocksReplyAndClose(clientSocket, 0x08)
      const portBuf = await readExact(clientSocket, 2)
      const destPort = ((portBuf[0] ?? 0) << 8) | (portBuf[1] ?? 0)

      const slot = this.#tryAcquireCircuitSlot()
      if (!slot.allowed) return sendSocksReplyAndClose(clientSocket, 0x01)
      const stopGen = this.#stopGeneration
      const upstreamSocket = await this.#dialUpstream(destHost, destPort, slot.isHalfOpenProbe)
      if (upstreamSocket === undefined) return sendSocksReplyAndClose(clientSocket, 0x01)
      if (clientSocket.destroyed || stopGen !== this.#stopGeneration || !this.isRunning) {
        upstreamSocket.destroy()
        return
      }

      clientSocket.removeListener('timeout', onTimeout)
      clientSocket.setTimeout(0)
      upstreamSocket.setNoDelay(true)
      this.#upstreamSockets.add(upstreamSocket)
      upstreamSocket.once('close', () => this.#upstreamSockets.delete(upstreamSocket))

      clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
      clientSocket.pipe(upstreamSocket)
      upstreamSocket.pipe(clientSocket)

      const teardown = (): void => {
        if (!clientSocket.destroyed) clientSocket.destroy()
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      }
      clientSocket.once('error', teardown)
      clientSocket.once('close', teardown)
      upstreamSocket.once('error', teardown)
      upstreamSocket.once('close', teardown)
    } catch {
      clientSocket.removeListener('timeout', onTimeout)
      sendSocksReplyAndClose(clientSocket, 0x01)
    }
  }

  async #dialUpstream(destHost: string, destPort: number, isHalfOpenProbe: boolean): Promise<Socket | undefined> {
    const proxy: SocksProxy = {
      host: this.#cfg.upstream.host,
      port: this.#cfg.upstream.port,
      type: this.#cfg.proxyType,
      ...(this.#cfg.upstream.username !== undefined ? { userId: this.#cfg.upstream.username } : {}),
      ...(this.#cfg.upstream.password !== undefined ? { password: this.#cfg.upstream.password } : {}),
    }
    try {
      const { socket } = await SocksClient.createConnection({ proxy, command: 'connect', destination: { host: destHost, port: destPort }, timeout: this.#cfg.connectTimeoutMs })
      this.#recordUpstreamResult(true, isHalfOpenProbe)
      return socket
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error)
      this.#recordUpstreamResult(false, isHalfOpenProbe, reason)
      this.#cfg.logger.warn('SOCKS tunnel upstream connect failed', { upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}`, destination: `${destHost}:${destPort}`, error: redactProxyCredentials(reason) })
      return undefined
    }
  }
}

/**
 * Shared refcounted manager for `SocksTunnel` instances with concurrent `pendingByKey`
 * deduplication and a `cleanupGeneration` shutdown race guard.
 */
export class SocksTunnelManager {
  readonly #tunnelsByKey = new Map<string, SharedSocksTunnel>()
  readonly #profileToKey = new Map<string, string>()
  readonly #pendingByKey = new Map<string, Promise<SharedSocksTunnel>>()
  readonly #inFlightStarts = new Set<Promise<void>>()
  readonly #logger: Logger
  #cleanupGeneration = 0
  #cleaningUp = false
  #cleanupPromise: Promise<void> | undefined

  constructor(logger: Logger = NOOP_LOGGER) {
    this.#logger = logger
  }

  /** Acquires or shares a refcounted local SOCKS5 tunnel for `profileId`. */
  async startTunnel(profileId: string, config: ParsedProxy | SocksTunnelOptions): Promise<AcquiredSocksTunnel> {
    if (this.#cleaningUp) throw shutdownError('Cannot start SOCKS tunnel while cleanup is in progress', profileId)
    const options: SocksTunnelOptions =
      'upstream' in config ? { ...config, logger: config.logger ?? this.#logger } : { upstream: config, logger: this.#logger }
    resolveSocksProxyType(options.upstream.protocol)

    const generation = this.#cleanupGeneration
    const key = buildCanonicalProxyKey(options.upstream)
    let releaseTracker: (() => void) | undefined
    const tracker = new Promise<void>((resolve) => { releaseTracker = resolve })
    this.#inFlightStarts.add(tracker)

    try {
      if (this.#profileToKey.get(profileId) === key) {
        const current = this.#tunnelsByKey.get(key)
        if (current !== undefined) return this.#formatAcquired(current)
      }

      const active = this.#tunnelsByKey.get(key)
      if (active !== undefined) return await this.#bindProfile(profileId, key, active, generation)

      const shared = await this.#getOrCreatePending(key, options, generation)
      if (this.#cleaningUp || generation !== this.#cleanupGeneration) {
        if (shared.refCount === 0 && this.#tunnelsByKey.get(key) === shared) {
          this.#tunnelsByKey.delete(key)
          await shared.tunnel.stop().catch(() => undefined)
        }
        throw shutdownError('SOCKS tunnel acquisition cancelled by cleanup', profileId)
      }
      return await this.#bindProfile(profileId, key, shared, generation)
    } finally {
      this.#inFlightStarts.delete(tracker)
      releaseTracker?.()
    }
  }

  /** Decrements `profileId`'s reference count and stops the tunnel only when refcount reaches 0. */
  async stopTunnel(profileId: string): Promise<void> {
    const key = this.#profileToKey.get(profileId)
    if (key === undefined) return
    this.#profileToKey.delete(profileId)
    await this.#releaseTunnelRef(key)
  }

  /** Returns health metrics for `profileId`'s tunnel, or `undefined` when none is bound. */
  getHealth(profileId: string): SocksTunnelHealth | undefined {
    const key = this.#profileToKey.get(profileId)
    const shared = key !== undefined ? this.#tunnelsByKey.get(key) : undefined
    return shared?.tunnel.getHealth(shared.refCount)
  }

  /** Returns the number of physical SOCKS tunnels currently active. */
  getActiveTunnelCount(): number { return this.#tunnelsByKey.size }

  /** Increments `cleanupGeneration`, cancels in-flight starts, and stops all active tunnels. */
  async cleanupAll(): Promise<void> {
    if (this.#cleanupPromise !== undefined) return this.#cleanupPromise
    this.#cleaningUp = true
    this.#cleanupGeneration += 1
    const run = (async () => {
      try {
        await Promise.allSettled([...this.#pendingByKey.values(), ...this.#inFlightStarts])
        const entries = Array.from(new Set(this.#tunnelsByKey.values()))
        this.#tunnelsByKey.clear()
        this.#profileToKey.clear()
        this.#pendingByKey.clear()
        await Promise.allSettled(entries.map((entry) => entry.tunnel.stop()))
      } finally {
        this.#cleaningUp = false
        this.#cleanupPromise = undefined
      }
    })()
    this.#cleanupPromise = run
    return run
  }

  #formatAcquired(shared: SharedSocksTunnel): AcquiredSocksTunnel {
    return { host: shared.host, port: shared.port, proxyUrl: `socks5://${formatProxyHost(shared.host)}:${shared.port}` }
  }

  async #releaseTunnelRef(key: string): Promise<void> {
    const shared = this.#tunnelsByKey.get(key)
    if (shared === undefined) return
    shared.refCount -= 1
    if (shared.refCount <= 0) {
      this.#tunnelsByKey.delete(key)
      await shared.tunnel.stop()
    }
  }

  async #bindProfile(profileId: string, key: string, shared: SharedSocksTunnel, generation: number): Promise<AcquiredSocksTunnel> {
    const prevKey = this.#profileToKey.get(profileId)
    if (prevKey !== key) {
      shared.refCount += 1
      this.#profileToKey.set(profileId, key)
      if (prevKey !== undefined) {
        await this.#releaseTunnelRef(prevKey).catch(() => undefined)
        if (this.#cleaningUp || generation !== this.#cleanupGeneration) {
          await this.stopTunnel(profileId).catch(() => undefined)
          throw shutdownError('SOCKS tunnel acquisition cancelled by cleanup', profileId)
        }
      }
    }
    return this.#formatAcquired(shared)
  }

  #getOrCreatePending(key: string, options: SocksTunnelOptions, generation: number): Promise<SharedSocksTunnel> {
    const existing = this.#pendingByKey.get(key)
    if (existing !== undefined) return existing
    const created = this.#createSharedTunnel(key, options, generation)
    this.#pendingByKey.set(key, created)
    const clearPending = (): void => { if (this.#pendingByKey.get(key) === created) this.#pendingByKey.delete(key) }
    void created.then(clearPending, clearPending)
    return created
  }

  async #createSharedTunnel(key: string, options: SocksTunnelOptions, generation: number): Promise<SharedSocksTunnel> {
    const tunnel = new SocksTunnel(options)
    try {
      const endpoint = await tunnel.start()
      if (this.#cleaningUp || generation !== this.#cleanupGeneration) {
        await tunnel.stop().catch(() => undefined)
        throw shutdownError('SOCKS tunnel startup cancelled by cleanup')
      }
      const shared: SharedSocksTunnel = { tunnel, host: endpoint.host, port: endpoint.port, key, refCount: 0 }
      this.#tunnelsByKey.set(key, shared)
      return shared
    } catch (error: unknown) {
      await tunnel.stop().catch(() => undefined)
      throw error
    }
  }
}
