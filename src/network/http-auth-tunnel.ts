import { Buffer } from 'node:buffer'
import { createServer, request as httpRequest } from 'node:http'
import type {
  ClientRequest,
  IncomingMessage,
  OutgoingHttpHeaders,
  RequestOptions,
  Server as HttpServer,
  ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createConnection, isIP } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as createTlsConnection } from 'node:tls'
import { NOOP_LOGGER, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger } from '../contracts/logger.js'
import { BrowserDeckError } from '../errors.js'
import { formatProxyHost } from './proxy-parser.js'
import type { ParsedProxy } from './proxy-parser.js'

const DEFAULT_LISTEN_HOST = '127.0.0.1'
const DEFAULT_CONNECT_HEADER_LIMIT_BYTES = 65_536
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 5_000

/** Configuration options for `HttpAuthTunnel`. */
export interface HttpAuthTunnelOptions {
  readonly upstream: ParsedProxy
  readonly listenHost?: string | undefined
  readonly listenPort?: number | undefined
  readonly connectHeaderLimitBytes?: number | undefined
  readonly connectTimeoutMs?: number | undefined
  readonly logger?: Logger | undefined
}

/** Local listener coordinates returned when starting an `HttpAuthTunnel`. */
export interface HttpTunnelEndpoint {
  readonly host: string
  readonly port: number
}

/** Acquired HTTP auth tunnel handle returned by `HttpAuthTunnelRegistry.acquire`. */
export interface AcquiredHttpTunnel extends HttpTunnelEndpoint {
  readonly proxyUrl: string
}

type TunnelSocket = Socket | Duplex

interface ResolvedTunnelConfig {
  readonly upstream: ParsedProxy
  readonly secure: boolean
  readonly listenHost: string
  readonly listenPort: number
  readonly connectHeaderLimitBytes: number
  readonly connectTimeoutMs: number
  readonly logger: Logger
  readonly authHeader: string | undefined
}

function buildBasicAuthHeader(upstream: ParsedProxy): string | undefined {
  if (upstream.username === undefined && upstream.password === undefined) return undefined
  const encoded = Buffer.from(`${upstream.username ?? ''}:${upstream.password ?? ''}`, 'utf8').toString('base64')
  return `Basic ${encoded}`
}

function safeEndAndDestroy(socket: TunnelSocket, payload?: string): void {
  if (socket.destroyed) return
  if (payload !== undefined && socket.writable) {
    socket.end(payload, () => {
      if (!socket.destroyed) socket.destroy()
    })
    return
  }
  socket.destroy()
}

function validatePositive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new BrowserDeckError('INVALID_CONFIG', `${name} must be a positive finite number`)
  }
  return value
}

/**
 * Local unauthenticated HTTP proxy server that injects upstream Basic credentials,
 * converts upstream `407` responses to `502`, enforces `CONNECT` header/timeout caps,
 * and supports both HTTP and HTTPS upstream proxies.
 */
export class HttpAuthTunnel {
  readonly #cfg: ResolvedTunnelConfig
  #server: HttpServer | undefined
  #startPromise: Promise<HttpTunnelEndpoint> | undefined
  #localHost: string
  #localPort = 0
  #stopGeneration = 0
  readonly #sockets = new Set<TunnelSocket>()
  readonly #activeRequests = new Set<ClientRequest>()

  constructor(options: HttpAuthTunnelOptions) {
    const protocol = options.upstream.protocol
    if (protocol !== 'http' && protocol !== 'https') {
      throw new BrowserDeckError('PROXY_INVALID', 'HttpAuthTunnel requires an http or https upstream proxy')
    }
    const listenHost = options.listenHost ?? DEFAULT_LISTEN_HOST
    const listenPort = options.listenPort ?? 0
    if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
      throw new BrowserDeckError('INVALID_CONFIG', 'listenPort must be an integer between 0 and 65535')
    }
    this.#cfg = {
      upstream: options.upstream,
      secure: protocol === 'https',
      listenHost,
      listenPort,
      connectHeaderLimitBytes: Math.floor(
        validatePositive(
          options.connectHeaderLimitBytes ?? DEFAULT_CONNECT_HEADER_LIMIT_BYTES,
          'connectHeaderLimitBytes',
        ),
      ),
      connectTimeoutMs: validatePositive(
        options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        'connectTimeoutMs',
      ),
      logger: options.logger ?? NOOP_LOGGER,
      authHeader: buildBasicAuthHeader(options.upstream),
    }
    this.#localHost = listenHost
  }

  /** Local bound IP/hostname for the tunnel listener. */
  get localHost(): string {
    return this.#localHost
  }

  /** Local bound TCP port (`0` when stopped). */
  get localPort(): number {
    return this.#localPort
  }

  /** Whether the local HTTP server is actively listening. */
  get isRunning(): boolean {
    return this.#server?.listening === true
  }

  /** Starts the local HTTP auth tunnel server on loopback. */
  async start(): Promise<HttpTunnelEndpoint> {
    if (this.#server?.listening === true) return { host: this.#localHost, port: this.#localPort }
    if (this.#startPromise !== undefined) return this.#startPromise

    const startGen = this.#stopGeneration
    const task = this.#startServer(startGen).finally(() => {
      if (this.#startPromise === task) this.#startPromise = undefined
    })
    this.#startPromise = task
    return task
  }

  /** Destroys active sockets/requests and stops the local HTTP server idempotently. */
  async stop(): Promise<void> {
    this.#stopGeneration += 1
    for (const req of this.#activeRequests) req.destroy()
    this.#activeRequests.clear()
    for (const sock of this.#sockets) sock.destroy()
    this.#sockets.clear()

    const server = this.#server
    this.#server = undefined
    this.#localPort = 0
    if (server !== undefined) await this.#closeServer(server)
  }

  #startServer(startGen: number): Promise<HttpTunnelEndpoint> {
    return new Promise((resolve, reject) => {
      let settled = false
      const server = createServer(
        { maxHeaderSize: this.#cfg.connectHeaderLimitBytes },
        (req, res) => this.#handleHttpRequest(req, res),
      )

      server.on('connect', (req, clientSocket, head) => this.#handleConnect(req, clientSocket, head))
      server.on('connection', (socket) => this.#trackSocket(socket))
      server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
        const status =
          err.code === 'HPE_HEADER_OVERFLOW'
            ? 'HTTP/1.1 431 Request Header Fields Too Large'
            : 'HTTP/1.1 400 Bad Request'
        safeEndAndDestroy(socket, `${status}\r\nConnection: close\r\n\r\n`)
      })
      server.on('error', (error: Error) => {
        this.#cfg.logger.error('HTTP auth tunnel server error', {
          upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}`,
          error: redactProxyCredentials(error.message),
        })
        if (!settled) {
          settled = true
          reject(new BrowserDeckError('TUNNEL_FAILED', 'HTTP auth tunnel failed to listen', { cause: error }))
        }
      })

      server.listen(this.#cfg.listenPort, this.#cfg.listenHost, () => {
        if (settled) return
        settled = true
        const address = server.address() as AddressInfo | string | null
        if (address === null || typeof address === 'string') {
          void this.#closeServer(server).finally(() =>
            reject(new BrowserDeckError('TUNNEL_FAILED', 'Failed to resolve HTTP auth tunnel address')),
          )
          return
        }
        if (this.#stopGeneration !== startGen) {
          void this.#closeServer(server).finally(() =>
            reject(new BrowserDeckError('SHUTDOWN_IN_PROGRESS', 'HTTP auth tunnel stopped during start')),
          )
          return
        }
        this.#server = server
        this.#localHost = address.address
        this.#localPort = address.port
        this.#cfg.logger.info('HTTP auth tunnel started', {
          listenHost: this.#localHost,
          listenPort: this.#localPort,
          upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}`,
        })
        resolve({ host: this.#localHost, port: this.#localPort })
      })
    })
  }

  #closeServer(server: HttpServer): Promise<void> {
    server.closeAllConnections?.()
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        server.unref()
        finish()
      }, STOP_TIMEOUT_MS)
      timer.unref()
      server.close(() => finish())
    })
  }

  #trackSocket(socket: TunnelSocket): void {
    this.#sockets.add(socket)
    socket.once('close', () => this.#sockets.delete(socket))
  }

  #handleHttpRequest(request: IncomingMessage, response: ServerResponse): void {
    const headers: OutgoingHttpHeaders = { ...request.headers }
    delete headers['proxy-authorization']
    delete headers['proxy-authenticate']
    if (this.#cfg.authHeader !== undefined) headers['proxy-authorization'] = this.#cfg.authHeader

    const reqOptions: RequestOptions & { servername?: string } = {
      host: this.#cfg.upstream.host,
      port: this.#cfg.upstream.port,
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers,
      timeout: this.#cfg.connectTimeoutMs,
      ...(this.#cfg.secure
        ? { servername: isIP(this.#cfg.upstream.host) === 0 ? this.#cfg.upstream.host : '' }
        : {}),
    }

    let timedOut = false
    const upstreamReq = (this.#cfg.secure ? httpsRequest : httpRequest)(reqOptions, (upstreamRes) => {
      if (upstreamRes.statusCode === 407) {
        upstreamRes.resume()
        response.writeHead(502, 'Bad Gateway', { connection: 'close' })
        response.end('Upstream proxy authentication failed')
        return
      }
      const respHeaders: OutgoingHttpHeaders = { ...upstreamRes.headers }
      delete respHeaders['proxy-authenticate']
      response.writeHead(upstreamRes.statusCode ?? 502, respHeaders)
      upstreamRes.on('error', () => {
        if (!response.destroyed) response.destroy()
      })
      upstreamRes.pipe(response)
    })

    this.#activeRequests.add(upstreamReq)
    upstreamReq.once('socket', (sock) => this.#trackSocket(sock))
    upstreamReq.once('close', () => this.#activeRequests.delete(upstreamReq))
    upstreamReq.once('timeout', () => {
      timedOut = true
      upstreamReq.destroy(new Error('HTTP auth tunnel upstream request timeout'))
    })
    upstreamReq.on('error', (error: Error) => {
      this.#cfg.logger.warn('HTTP auth tunnel upstream request failed', {
        upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}`,
        error: redactProxyCredentials(error.message),
      })
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(timedOut ? 504 : 502, timedOut ? 'Gateway Timeout' : 'Bad Gateway', {
          connection: 'close',
        })
        response.end()
      } else if (!response.destroyed) {
        response.destroy()
      }
    })
    request.on('error', () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy()
    })
    response.on('error', () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy()
    })
    request.pipe(upstreamReq)
  }

  #createUpstreamSocket(): Socket {
    if (!this.#cfg.secure) {
      return createConnection({ host: this.#cfg.upstream.host, port: this.#cfg.upstream.port })
    }
    return createTlsConnection({
      host: this.#cfg.upstream.host,
      port: this.#cfg.upstream.port,
      servername: isIP(this.#cfg.upstream.host) === 0 ? this.#cfg.upstream.host : '',
    })
  }

  #handleConnect(request: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    this.#trackSocket(clientSocket)
    const target = request.url
    if (target === undefined || target.length === 0 || /[\r\n\s]/.test(target)) {
      safeEndAndDestroy(clientSocket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    const upstreamSocket = this.#createUpstreamSocket()
    this.#trackSocket(upstreamSocket)
    upstreamSocket.setTimeout(this.#cfg.connectTimeoutMs)

    let buffer = Buffer.alloc(0)
    let settled = false

    const clearHandshake = (): void => {
      if (settled) return
      settled = true
      upstreamSocket.removeListener('data', onData)
      upstreamSocket.removeListener('error', onError)
      upstreamSocket.removeListener('timeout', onTimeout)
      upstreamSocket.removeListener('close', onPrematureClose)
    }
    const fail = (statusLine: string): void => {
      if (settled) return
      clearHandshake()
      upstreamSocket.on('error', () => undefined)
      upstreamSocket.destroy()
      safeEndAndDestroy(clientSocket, `${statusLine}\r\nConnection: close\r\n\r\n`)
    }
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > this.#cfg.connectHeaderLimitBytes) {
        fail('HTTP/1.1 431 Request Header Fields Too Large')
        return
      }
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return

      const statusLine = buffer.subarray(0, headerEnd).toString('latin1').split('\r\n')[0] ?? ''
      const statusCode = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine)?.[1] ?? 0)
      if (statusCode !== 200) {
        fail('HTTP/1.1 502 Bad Gateway')
        return
      }

      const remaining = buffer.subarray(headerEnd + 4)
      clearHandshake()
      upstreamSocket.setTimeout(0)
      upstreamSocket.on('error', () => clientSocket.destroy())
      upstreamSocket.once('close', () => clientSocket.destroy())

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (remaining.length > 0) clientSocket.write(remaining)
      if (head.length > 0) upstreamSocket.write(head)
      clientSocket.pipe(upstreamSocket)
      upstreamSocket.pipe(clientSocket)
    }
    const onError = (error: Error): void => {
      this.#cfg.logger.warn('HTTP auth tunnel CONNECT upstream error', {
        upstream: `${this.#cfg.upstream.host}:${this.#cfg.upstream.port}`,
        error: redactProxyCredentials(error.message),
      })
      fail('HTTP/1.1 502 Bad Gateway')
    }
    const onTimeout = (): void => fail('HTTP/1.1 504 Gateway Timeout')
    const onPrematureClose = (): void => fail('HTTP/1.1 502 Bad Gateway')

    upstreamSocket.once(this.#cfg.secure ? 'secureConnect' : 'connect', () => {
      const authLine =
        this.#cfg.authHeader !== undefined ? `Proxy-Authorization: ${this.#cfg.authHeader}\r\n` : ''
      upstreamSocket.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n${authLine}\r\n`,
      )
    })
    upstreamSocket.on('data', onData)
    upstreamSocket.once('error', onError)
    upstreamSocket.once('timeout', onTimeout)
    upstreamSocket.once('close', onPrematureClose)
    clientSocket.on('error', () => upstreamSocket.destroy())
    clientSocket.once('close', () => upstreamSocket.destroy())
  }
}

/**
 * Profile-scoped registry managing `HttpAuthTunnel` instances with a `cleanupGeneration`
 * race guard so `cleanupAll()` cancels and stops in-flight acquisitions cleanly.
 */
export class HttpAuthTunnelRegistry {
  readonly #tunnels = new Map<string, HttpAuthTunnel>()
  readonly #inFlight = new Set<Promise<void>>()
  readonly #logger: Logger
  #cleanupGeneration = 0
  #cleaningUp = false
  #cleanupPromise: Promise<void> | undefined

  constructor(logger: Logger = NOOP_LOGGER) {
    this.#logger = logger
  }

  /** Acquires a local HTTP auth tunnel for `profileId`, replacing any prior tunnel cleanly. */
  async acquire(profileId: string, options: HttpAuthTunnelOptions): Promise<AcquiredHttpTunnel> {
    if (this.#cleaningUp) {
      throw new BrowserDeckError(
        'SHUTDOWN_IN_PROGRESS',
        'Cannot acquire HTTP auth tunnel while cleanup is in progress',
        { profileId },
      )
    }
    const generation = this.#cleanupGeneration
    let releaseTracker: (() => void) | undefined
    const tracker = new Promise<void>((resolve) => {
      releaseTracker = resolve
    })
    this.#inFlight.add(tracker)

    const tunnel = new HttpAuthTunnel({ ...options, logger: options.logger ?? this.#logger })
    try {
      const endpoint = await tunnel.start()
      if (this.#cleaningUp || generation !== this.#cleanupGeneration) {
        await tunnel.stop().catch(() => undefined)
        throw new BrowserDeckError(
          'SHUTDOWN_IN_PROGRESS',
          'HTTP auth tunnel acquisition cancelled by cleanup',
          { profileId },
        )
      }
      const previous = this.#tunnels.get(profileId)
      this.#tunnels.set(profileId, tunnel)
      if (previous !== undefined) await previous.stop().catch(() => undefined)

      if (this.#cleaningUp || generation !== this.#cleanupGeneration) {
        if (this.#tunnels.get(profileId) === tunnel) this.#tunnels.delete(profileId)
        await tunnel.stop().catch(() => undefined)
        throw new BrowserDeckError(
          'SHUTDOWN_IN_PROGRESS',
          'HTTP auth tunnel acquisition cancelled by cleanup',
          { profileId },
        )
      }
      if (this.#tunnels.get(profileId) !== tunnel) {
        await tunnel.stop().catch(() => undefined)
        throw new BrowserDeckError(
          'TUNNEL_FAILED',
          'HTTP auth tunnel acquisition superseded by a concurrent operation',
          { profileId },
        )
      }
      return {
        host: endpoint.host,
        port: endpoint.port,
        proxyUrl: `http://${formatProxyHost(endpoint.host)}:${endpoint.port}`,
      }
    } finally {
      this.#inFlight.delete(tracker)
      releaseTracker?.()
    }
  }

  /** Releases and stops the tunnel associated with `profileId` idempotently. */
  async release(profileId: string): Promise<void> {
    const tunnel = this.#tunnels.get(profileId)
    if (tunnel === undefined) return
    this.#tunnels.delete(profileId)
    await tunnel.stop()
  }

  /** Returns the number of active tunnels currently tracked by the registry. */
  getActiveCount(): number {
    return this.#tunnels.size
  }

  /** Returns whether `profileId` currently holds an active tunnel. */
  has(profileId: string): boolean {
    return this.#tunnels.has(profileId)
  }

  /** Increments `cleanupGeneration`, cancels in-flight acquires, and stops all active tunnels. */
  async cleanupAll(): Promise<void> {
    if (this.#cleanupPromise !== undefined) return this.#cleanupPromise
    this.#cleaningUp = true
    this.#cleanupGeneration += 1
    const run = (async () => {
      try {
        await Promise.allSettled(Array.from(this.#inFlight))
        const active = Array.from(this.#tunnels.values())
        this.#tunnels.clear()
        await Promise.allSettled(active.map((tunnel) => tunnel.stop()))
      } finally {
        this.#cleaningUp = false
        this.#cleanupPromise = undefined
      }
    })()
    this.#cleanupPromise = run
    return run
  }
}
