import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import { createConnection, createServer as createTcpServer } from 'node:net'
import type { AddressInfo, Server as TcpServer, Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/contracts/logger.js'
import { isBrowserDeckError } from '../../src/errors.js'
import { HttpAuthTunnel, HttpAuthTunnelRegistry } from '../../src/network/http-auth-tunnel.js'
import type { HttpAuthTunnelOptions } from '../../src/network/http-auth-tunnel.js'
import type { ParsedProxy } from '../../src/network/proxy-parser.js'

const cleanupCallbacks: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()
    if (fn !== undefined) {
      await fn().catch(() => undefined)
    }
  }
})

function createMockLogger(): Logger & { readonly entries: string[] } {
  const entries: string[] = []
  const record = (message: string, context?: Readonly<Record<string, unknown>>): void => {
    entries.push(`${message} ${JSON.stringify(context ?? {})}`)
  }
  return {
    entries,
    debug: vi.fn(record),
    info: vi.fn(record),
    warn: vi.fn(record),
    error: vi.fn(record),
  }
}

async function startTcpEchoServer(): Promise<{ readonly port: number; readonly server: TcpServer }> {
  const sockets = new Set<Socket>()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  cleanupCallbacks.push(async () => {
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { port: addr.port, server }
}

interface MockProxyState {
  readonly port: number
  readonly server: HttpServer
  readonly seenHttpAuthHeaders: (string | undefined)[]
  readonly seenConnectAuthHeaders: (string | undefined)[]
  readonly seenConnectTargets: string[]
  mode: 'ok' | '407' | 'oversized-connect-header'
}

async function startMockHttpProxy(expectedAuth: string): Promise<MockProxyState> {
  const state: MockProxyState = {
    port: 0,
    server: undefined as unknown as HttpServer,
    seenHttpAuthHeaders: [],
    seenConnectAuthHeaders: [],
    seenConnectTargets: [],
    mode: 'ok',
  }
  const openSockets = new Set<Socket>()

  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const auth = req.headers['proxy-authorization']
    state.seenHttpAuthHeaders.push(typeof auth === 'string' ? auth : undefined)

    if (state.mode === '407' || auth !== expectedAuth) {
      res.writeHead(407, 'Proxy Authentication Required', {
        'proxy-authenticate': 'Basic realm="mock"',
      })
      res.end('auth required')
      return
    }

    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`proxied:${req.url ?? ''}`)
  })

  server.on('connection', (socket) => {
    openSockets.add(socket)
    socket.once('close', () => openSockets.delete(socket))
  })

  server.on('connect', (req, clientSocket, head) => {
    const auth = req.headers['proxy-authorization']
    state.seenConnectAuthHeaders.push(typeof auth === 'string' ? auth : undefined)
    state.seenConnectTargets.push(req.url ?? '')

    if (state.mode === '407' || auth !== expectedAuth) {
      clientSocket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock"\r\nConnection: close\r\n\r\n',
      )
      return
    }

    if (state.mode === 'oversized-connect-header') {
      const filler = 'X-Pad: ' + 'a'.repeat(1024) + '\r\n'
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n' + filler.repeat(4))
      return
    }

    const [host, portStr] = (req.url ?? '').split(':')
    const targetPort = Number(portStr)
    const upstream = createConnection({ host: host ?? '127.0.0.1', port: targetPort }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    openSockets.add(upstream)
    upstream.once('close', () => openSockets.delete(upstream))
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  const mutable = state as { port: number; server: HttpServer }
  mutable.port = addr.port
  mutable.server = server

  cleanupCallbacks.push(async () => {
    for (const s of openSockets) s.destroy()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  return state
}

function sendHttpViaProxy(
  proxyPort: number,
  targetUrl: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<{ readonly statusCode: number; readonly body: string; readonly headers: IncomingMessage['headers'] }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: extraHeaders,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function sendRawTcp(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(payload)
    })
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('error', (err) => {
      if (chunks.length > 0) {
        resolve(Buffer.concat(chunks).toString('utf8'))
      } else {
        reject(err)
      }
    })
  })
}

function expectPortClosed(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port })
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error(`Expected ${host}:${port} to be closed, but connection succeeded`))
    })
    socket.once('error', () => resolve())
  })
}

function extractTlsClientHelloSni(buf: Buffer): string | undefined {
  if (buf.length < 44 || buf[0] !== 0x16 || buf[5] !== 0x01) return undefined
  let offset = 43
  const sessionIdLen = buf[offset] ?? 0
  offset += 1 + sessionIdLen
  if (offset + 2 > buf.length) return undefined
  const cipherLen = buf.readUInt16BE(offset)
  offset += 2 + cipherLen
  if (offset + 1 > buf.length) return undefined
  const compLen = buf[offset] ?? 0
  offset += 1 + compLen
  if (offset + 2 > buf.length) return undefined
  const extLen = buf.readUInt16BE(offset)
  offset += 2
  const end = Math.min(buf.length, offset + extLen)
  while (offset + 4 <= end) {
    const extType = buf.readUInt16BE(offset)
    const len = buf.readUInt16BE(offset + 2)
    offset += 4
    if (extType === 0x0000 && len >= 5 && offset + 5 <= end) {
      const nameLen = buf.readUInt16BE(offset + 3)
      if (offset + 5 + nameLen <= end) {
        return buf.subarray(offset + 5, offset + 5 + nameLen).toString('utf8')
      }
    }
    offset += len
  }
  return undefined
}

async function startTlsSniCaptureServer(): Promise<{
  readonly port: number
  readonly capturedSnis: (string | undefined)[]
}> {
  const capturedSnis: (string | undefined)[] = []
  const sockets = new Set<Socket>()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.once('data', (chunk: Buffer) => {
      capturedSnis.push(extractTlsClientHelloSni(chunk))
      socket.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  cleanupCallbacks.push(async () => {
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { port: addr.port, capturedSnis }
}

describe('HttpAuthTunnel', () => {
  it('stores all internal state in ES private fields', () => {
    const upstream: ParsedProxy = {
      protocol: 'http',
      host: '127.0.0.1',
      port: 8080,
      username: 'alice',
      password: 'secret',
    }
    const tunnel = new HttpAuthTunnel({ upstream })
    expect(JSON.stringify(tunnel)).toBe('{}')
    expect(Object.keys(tunnel)).toEqual([])
    expect(tunnel.isRunning).toBe(false)
  })

  it('injects Basic Proxy-Authorization, strips client auth header, and forwards HTTP requests', async () => {
    const expectedAuth = `Basic ${Buffer.from('proxy_user:proxy_pass_99').toString('base64')}`
    const mockProxy = await startMockHttpProxy(expectedAuth)
    const logger = createMockLogger()

    const options: HttpAuthTunnelOptions = {
      upstream: {
        protocol: 'http',
        host: '127.0.0.1',
        port: mockProxy.port,
        username: 'proxy_user',
        password: 'proxy_pass_99',
      },
      logger,
    }
    const tunnel = new HttpAuthTunnel(options)
    cleanupCallbacks.push(() => tunnel.stop())

    const endpoint = await tunnel.start()
    expect(endpoint.host).toBe('127.0.0.1')
    expect(endpoint.port).toBeGreaterThan(0)
    expect(tunnel.isRunning).toBe(true)
    expect(tunnel.localPort).toBe(endpoint.port)

    const response = await sendHttpViaProxy(endpoint.port, 'http://example.com/hello', {
      'proxy-authorization': 'Basic spoofed_client_token',
    })
    expect(response.statusCode).toBe(200)
    expect(response.body).toBe('proxied:http://example.com/hello')
    expect(mockProxy.seenHttpAuthHeaders).toEqual([expectedAuth])

    const allLogs = logger.entries.join('\n')
    expect(allLogs).not.toContain('proxy_user')
    expect(allLogs).not.toContain('proxy_pass_99')
    expect(allLogs).not.toContain(expectedAuth)

    // Idempotent stop closes listener cleanly
    await tunnel.stop()
    await tunnel.stop()
    expect(tunnel.isRunning).toBe(false)
    await expectPortClosed(endpoint.host, endpoint.port)
  })

  it('maps upstream 407 Proxy Authentication Required to 502 Bad Gateway for HTTP and CONNECT', async () => {
    const expectedAuth = `Basic ${Buffer.from('good_user:good_pass').toString('base64')}`
    const mockProxy = await startMockHttpProxy(expectedAuth)
    mockProxy.mode = '407'
    const logger = createMockLogger()

    const tunnel = new HttpAuthTunnel({
      upstream: {
        protocol: 'http',
        host: '127.0.0.1',
        port: mockProxy.port,
        username: 'wrong_user',
        password: 'wrong_password_secret',
      },
      logger,
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    const httpResp = await sendHttpViaProxy(endpoint.port, 'http://example.com/check')
    expect(httpResp.statusCode).toBe(502)
    expect(httpResp.headers['proxy-authenticate']).toBeUndefined()

    const connectResp = await sendRawTcp(
      endpoint.port,
      'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n',
    )
    expect(connectResp).toContain('HTTP/1.1 502')
    expect(connectResp).not.toContain('407')

    const allLogs = logger.entries.join('\n')
    expect(allLogs).not.toContain('wrong_user')
    expect(allLogs).not.toContain('wrong_password_secret')
  })

  it('supports HTTPS CONNECT tunneling end-to-end with Basic auth injection', async () => {
    const expectedAuth = `Basic ${Buffer.from('tunnel_u:tunnel_p').toString('base64')}`
    const mockProxy = await startMockHttpProxy(expectedAuth)
    const echoServer = await startTcpEchoServer()

    const tunnel = new HttpAuthTunnel({
      upstream: {
        protocol: 'http',
        host: '127.0.0.1',
        port: mockProxy.port,
        username: 'tunnel_u',
        password: 'tunnel_p',
      },
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    const result = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: endpoint.host, port: endpoint.port }, () => {
        socket.write(
          `CONNECT 127.0.0.1:${echoServer.port} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${echoServer.port}\r\n` +
            `Proxy-Authorization: Basic client_bogus\r\n\r\n`,
        )
      })
      let established = false
      let buf = ''
      socket.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        if (!established && buf.includes('\r\n\r\n')) {
          established = true
          expect(buf.startsWith('HTTP/1.1 200')).toBe(true)
          buf = ''
          socket.write('ping-tunnel')
          return
        }
        if (established && buf.includes('ECHO:ping-tunnel')) {
          socket.end()
          resolve(buf)
        }
      })
      socket.on('error', reject)
    })

    expect(result).toBe('ECHO:ping-tunnel')
    expect(mockProxy.seenConnectAuthHeaders).toEqual([expectedAuth])
    expect(mockProxy.seenConnectTargets).toEqual([`127.0.0.1:${echoServer.port}`])
  })

  it('rejects oversized CONNECT headers (both client and upstream) and destroys socket', async () => {
    const expectedAuth = `Basic ${Buffer.from('u:p').toString('base64')}`
    const mockProxy = await startMockHttpProxy(expectedAuth)

    const tunnel = new HttpAuthTunnel({
      upstream: {
        protocol: 'http',
        host: '127.0.0.1',
        port: mockProxy.port,
        username: 'u',
        password: 'p',
      },
      connectHeaderLimitBytes: 1024,
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    // 1. Oversized client CONNECT header -> 431/400
    const hugeHeader = 'X-Big: ' + 'x'.repeat(2048) + '\r\n'
    const clientOversizeResp = await sendRawTcp(
      endpoint.port,
      `CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n${hugeHeader}\r\n`,
    )
    expect(clientOversizeResp).toMatch(/HTTP\/1\.1 (431|400)/)

    // 2. Oversized upstream CONNECT response header -> 431/400
    mockProxy.mode = 'oversized-connect-header'
    const upstreamOversizeResp = await sendRawTcp(
      endpoint.port,
      'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n',
    )
    expect(upstreamOversizeResp).toMatch(/HTTP\/1\.1 (431|400)/)
  })

  it('enforces CONNECT handshake timeout (504) and validates upstream protocol', async () => {
    expect(() => {
      new HttpAuthTunnel({
        upstream: { protocol: 'socks5', host: '127.0.0.1', port: 1080 },
      })
    }).toThrow()

    const sockets = new Set<Socket>()
    const silentUpstream = createTcpServer((socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    await new Promise<void>((resolve, reject) => {
      silentUpstream.once('error', reject)
      silentUpstream.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = silentUpstream.address() as AddressInfo
    cleanupCallbacks.push(async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => silentUpstream.close(() => resolve()))
    })

    const tunnel = new HttpAuthTunnel({
      upstream: { protocol: 'http', host: '127.0.0.1', port: addr.port },
      connectTimeoutMs: 60,
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    const resp = await sendRawTcp(
      endpoint.port,
      'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n',
    )
    expect(resp).toContain('HTTP/1.1 504')
  })

  it('disables TLS SNI for IP-addressed HTTPS upstreams and sets SNI to hostname for domain HTTPS upstreams', async () => {
    const ipCapture = await startTlsSniCaptureServer()
    const ipTunnel = new HttpAuthTunnel({
      upstream: { protocol: 'https', host: '127.0.0.1', port: ipCapture.port, username: 'u', password: 'p' },
    })
    cleanupCallbacks.push(() => ipTunnel.stop())
    const ipEp = await ipTunnel.start()

    await sendHttpViaProxy(ipEp.port, 'http://example.com/path', { host: 'example.com' })
    await sendRawTcp(ipEp.port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n')
    expect(ipCapture.capturedSnis).toEqual([undefined, undefined])

    const hostCapture = await startTlsSniCaptureServer()
    const hostTunnel = new HttpAuthTunnel({
      upstream: { protocol: 'https', host: 'localhost', port: hostCapture.port, username: 'u', password: 'p' },
    })
    cleanupCallbacks.push(() => hostTunnel.stop())
    const hostEp = await hostTunnel.start()

    await sendHttpViaProxy(hostEp.port, 'http://example.com/path', { host: 'example.com' })
    await sendRawTcp(hostEp.port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n')
    expect(hostCapture.capturedSnis).toEqual(['localhost', 'localhost'])
  })

  it('destroys downstream response cleanly on mid-body upstream reset after headers sent without unhandled error events', async () => {
    const sockets = new Set<Socket>()
    const resettingUpstream = createTcpServer((socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.once('data', () => {
        // Send 200 OK claiming 5000 bytes, send only 10 bytes, then abruptly RST/destroy mid-body
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5000\r\n\r\n0123456789',
        )
        setTimeout(() => {
          socket.destroy()
        }, 20)
      })
    })
    await new Promise<void>((resolve, reject) => {
      resettingUpstream.once('error', reject)
      resettingUpstream.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = resettingUpstream.address() as AddressInfo
    cleanupCallbacks.push(async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => resettingUpstream.close(() => resolve()))
    })

    const tunnel = new HttpAuthTunnel({
      upstream: { protocol: 'http', host: '127.0.0.1', port: addr.port, username: 'u', password: 'p' },
    })
    cleanupCallbacks.push(() => tunnel.stop())
    const endpoint = await tunnel.start()

    const outcome = await new Promise<{ readonly cleanEnd: boolean; readonly complete: boolean }>(
      (resolve) => {
        let settled = false
        const finish = (cleanEnd: boolean, complete: boolean): void => {
          if (settled) return
          settled = true
          resolve({ cleanEnd, complete })
        }
        const req = httpRequest(
          { host: '127.0.0.1', port: endpoint.port, method: 'GET', path: 'http://example.com/trunc' },
          (res) => {
            res.on('data', () => undefined)
            res.on('error', () => finish(false, res.complete))
            res.on('aborted', () => finish(false, res.complete))
            res.on('end', () => finish(true, res.complete))
            res.on('close', () => finish(false, res.complete))
          },
        )
        req.on('error', () => finish(false, false))
        req.end()
      },
    )

    expect(outcome.complete).toBe(false)
    expect(outcome.cleanEnd).toBe(false)
  })
})

describe('HttpAuthTunnelRegistry', () => {
  it('stores all internal state in ES private fields and manages lifecycle per profile', async () => {
    const mockProxy = await startMockHttpProxy('Basic dTpw')
    const registry = new HttpAuthTunnelRegistry()
    cleanupCallbacks.push(() => registry.cleanupAll())

    expect(JSON.stringify(registry)).toBe('{}')
    expect(Object.keys(registry)).toEqual([])
    expect(registry.getActiveCount()).toBe(0)

    const first = await registry.acquire('prof-1', {
      upstream: { protocol: 'http', host: '127.0.0.1', port: mockProxy.port, username: 'u', password: 'p' },
    })
    expect(first.proxyUrl).toBe(`http://127.0.0.1:${first.port}`)
    expect(registry.has('prof-1')).toBe(true)
    expect(registry.getActiveCount()).toBe(1)

    // Re-acquiring for same profile stops previous listener cleanly
    const second = await registry.acquire('prof-1', {
      upstream: { protocol: 'http', host: '127.0.0.1', port: mockProxy.port, username: 'u', password: 'p' },
    })
    expect(registry.getActiveCount()).toBe(1)
    expect(second.port).not.toBe(first.port)
    await expectPortClosed(first.host, first.port)

    await registry.release('prof-1')
    await registry.release('prof-1') // idempotent
    expect(registry.has('prof-1')).toBe(false)
    expect(registry.getActiveCount()).toBe(0)
    await expectPortClosed(second.host, second.port)
  })

  it('cancels in-flight acquire during cleanupAll without leaking listeners or re-inserting', async () => {
    const mockProxy = await startMockHttpProxy('Basic dTpw')
    const registry = new HttpAuthTunnelRegistry()
    cleanupCallbacks.push(() => registry.cleanupAll())

    let boundEndpoint: { readonly host: string; readonly port: number } | undefined
    const origStart = HttpAuthTunnel.prototype.start
    const startSpy = vi.spyOn(HttpAuthTunnel.prototype, 'start').mockImplementation(async function (
      this: HttpAuthTunnel,
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      const ep = await origStart.call(this)
      boundEndpoint = ep
      return ep
    })

    const active = await registry.acquire('prof-active', {
      upstream: { protocol: 'http', host: '127.0.0.1', port: mockProxy.port, username: 'u', password: 'p' },
    })
    expect(registry.getActiveCount()).toBe(1)

    const inFlightAcquire = registry.acquire('prof-racing', {
      upstream: { protocol: 'http', host: '127.0.0.1', port: mockProxy.port, username: 'u', password: 'p' },
    })
    const cleanupPromise = registry.cleanupAll()

    let caught: unknown
    try {
      await inFlightAcquire
    } catch (error: unknown) {
      caught = error
    }
    await cleanupPromise
    startSpy.mockRestore()

    expect(isBrowserDeckError(caught)).toBe(true)
    const err = caught as { readonly code: string }
    expect(['SHUTDOWN_IN_PROGRESS', 'TUNNEL_FAILED']).toContain(err.code)
    expect(registry.getActiveCount()).toBe(0)
    expect(registry.has('prof-active')).toBe(false)
    expect(registry.has('prof-racing')).toBe(false)

    await expectPortClosed(active.host, active.port)
    expect(boundEndpoint).toBeDefined()
    if (boundEndpoint !== undefined) {
      await expectPortClosed(boundEndpoint.host, boundEndpoint.port)
    }
  })

  it('never returns a stopped tunnel endpoint when concurrent acquire(sameProfileId) supersedes an in-flight replacement', async () => {
    const mockProxy = await startMockHttpProxy('Basic dTpw')
    const registry = new HttpAuthTunnelRegistry()
    cleanupCallbacks.push(() => registry.cleanupAll())

    const initial = await registry.acquire('race-prof', {
      upstream: { protocol: 'http', host: '127.0.0.1', port: mockProxy.port, username: 'u', password: 'p' },
    })

    // Slow down ONLY the very first previous.stop() so acquire B overtakes acquire A while A awaits initial.stop()
    const origStop = HttpAuthTunnel.prototype.stop
    let releaseInitialStop: (() => void) | undefined
    const initialStopEntered = new Promise<void>((resolve) => {
      let intercepted = false
      vi.spyOn(HttpAuthTunnel.prototype, 'stop').mockImplementation(async function (this: HttpAuthTunnel) {
        if (!intercepted && this.localPort === initial.port) {
          intercepted = true
          resolve()
          await new Promise<void>((resume) => {
            releaseInitialStop = resume
          })
        }
        return origStop.call(this)
      })
    })

    const acquireA = registry.acquire('race-prof', {
      upstream: { protocol: 'http', host: '127.0.0.1', port: mockProxy.port, username: 'u', password: 'p' },
    })
    await initialStopEntered

    const acquireB = registry.acquire('race-prof', {
      upstream: { protocol: 'http', host: '127.0.0.1', port: mockProxy.port, username: 'u', password: 'p' },
    })
    const winnerB = await acquireB
    releaseInitialStop?.()

    await expect(acquireA).rejects.toMatchObject({ code: 'TUNNEL_FAILED' })
    vi.restoreAllMocks()

    // Winner B's tunnel must remain live and reachable
    const resp = await sendHttpViaProxy(winnerB.port, 'http://example.com/alive')
    expect(resp.statusCode).toBe(200)
    expect(registry.getActiveCount()).toBe(1)
  })
})
