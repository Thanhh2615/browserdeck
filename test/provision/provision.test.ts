import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserDeckError } from '../../src/errors.js'
import {
  BinaryProvisioner,
  ExtensionProvisioner,
  extractArchiveSafely,
  verifyFileSha512,
} from '../../src/provision/index.js'
import type { ProvisionArtifactSpec } from '../../src/provision/index.js'

interface TestZipEntry {
  readonly name: string
  readonly content: Buffer | string
  readonly compress?: boolean | undefined
  readonly externalAttrs?: number | undefined
  readonly localNameOverride?: string | undefined
}

const CRC32_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i] ?? 0
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildTestZip(entries: readonly TestZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const rawData = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content
    const method = entry.compress === true ? 8 : 0
    const payload = method === 8 ? deflateRawSync(rawData) : rawData
    const checksum = crc32(rawData)
    const cdNameBuf = Buffer.from(entry.name, 'utf8')
    const lfhNameBuf = Buffer.from(entry.localNameOverride ?? entry.name, 'utf8')
    const extAttrs = entry.externalAttrs ?? ((0o100644 << 16) >>> 0)

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0, 10)
    lfh.writeUInt16LE(0, 12)
    lfh.writeUInt32LE(checksum, 14)
    lfh.writeUInt32LE(payload.length, 18)
    lfh.writeUInt32LE(rawData.length, 22)
    lfh.writeUInt16LE(lfhNameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)

    localParts.push(lfh, lfhNameBuf, payload)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE((3 << 8) | 20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt16LE(0, 12)
    cdh.writeUInt16LE(0, 14)
    cdh.writeUInt32LE(checksum, 16)
    cdh.writeUInt32LE(payload.length, 20)
    cdh.writeUInt32LE(rawData.length, 24)
    cdh.writeUInt16LE(cdNameBuf.length, 28)
    cdh.writeUInt16LE(0, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt16LE(0, 34)
    cdh.writeUInt16LE(0, 36)
    cdh.writeUInt32LE(extAttrs, 38)
    cdh.writeUInt32LE(offset, 42)

    centralParts.push(cdh, cdNameBuf)
    offset += lfh.length + lfhNameBuf.length + payload.length
  }

  const cdBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuffer, eocd])
}

function sha512Hex(data: Buffer): string {
  return createHash('sha512').update(data).digest('hex')
}

function sha512Base64(data: Buffer): string {
  return createHash('sha512').update(data).digest('base64')
}

function flipFirstBit(hex: string): string {
  const firstNibble = Number.parseInt(hex.slice(0, 1), 16)
  const flipped = (firstNibble ^ 1).toString(16)
  return `${flipped}${hex.slice(1)}`
}

interface ArtifactHttpServer {
  readonly baseUrl: string
  readonly requestCounts: Map<string, number>
  readonly close: () => Promise<void>
}

async function startArtifactServer(
  routes: ReadonlyMap<string, { readonly body: Buffer; readonly delayMs?: number | undefined; readonly status?: number | undefined }>,
): Promise<ArtifactHttpServer> {
  const requestCounts = new Map<string, number>()

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqPath = req.url ?? '/'
    requestCounts.set(reqPath, (requestCounts.get(reqPath) ?? 0) + 1)
    const route = routes.get(reqPath)
    if (route === undefined) {
      res.statusCode = 404
      res.end('Not found')
      return
    }
    const send = (): void => {
      res.statusCode = route.status ?? 200
      res.setHeader('content-type', 'application/zip')
      res.setHeader('content-length', String(route.body.length))
      res.end(route.body)
    }
    if (route.delayMs !== undefined && route.delayMs > 0) {
      setTimeout(send, route.delayMs)
    } else {
      send()
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server')
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requestCounts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('browserdeck/provision archive integrity and zip security', () => {
  const tempDirs: string[] = []

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'browserdeck-provision-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('verifies SHA-512 across hex, prefixed hex, and base64 digests and fails closed on mismatch or invalid format', async () => {
    const dir = await makeTempDir()
    const filePath = join(dir, 'sample.bin')
    const data = Buffer.from('browserdeck deterministic payload', 'utf8')
    await writeFile(filePath, data)

    const hex = sha512Hex(data)
    const b64 = sha512Base64(data)

    expect(await verifyFileSha512(filePath, hex)).toBe(hex)
    expect(await verifyFileSha512(filePath, hex.toUpperCase())).toBe(hex)
    expect(await verifyFileSha512(filePath, `sha512:${hex}`)).toBe(hex)
    expect(await verifyFileSha512(filePath, `sha512-${b64}`)).toBe(hex)
    expect(await verifyFileSha512(filePath, b64)).toBe(hex)

    // 1-bit tamper must fail closed
    await expect(verifyFileSha512(filePath, flipFirstBit(hex))).rejects.toMatchObject({
      code: 'INTEGRITY_CHECK_FAILED',
    })

    // Malformed / empty digest must fail closed
    await expect(verifyFileSha512(filePath, 'not-a-valid-sha512')).rejects.toMatchObject({
      code: 'INTEGRITY_CHECK_FAILED',
    })
    await expect(verifyFileSha512(filePath, '')).rejects.toMatchObject({
      code: 'INTEGRITY_CHECK_FAILED',
    })
  })

  it('extracts stored and deflated ZIP archives safely and enforces zip-bomb limits', async () => {
    const dir = await makeTempDir()
    const zipPath = join(dir, 'valid.zip')
    const targetDir = join(dir, 'out')

    const zipBytes = buildTestZip([
      { name: 'bin/browser', content: '#!/bin/sh\necho ok\n', compress: false, externalAttrs: (0o100755 << 16) >>> 0 },
      { name: 'resources/config.json', content: JSON.stringify({ ok: true }).repeat(50), compress: true },
    ])
    await writeFile(zipPath, zipBytes)

    const result = await extractArchiveSafely(zipPath, targetDir)
    expect(result.extractedFiles).toHaveLength(2)
    expect(await readFile(join(targetDir, 'bin', 'browser'), 'utf8')).toBe('#!/bin/sh\necho ok\n')
    expect(await readFile(join(targetDir, 'resources', 'config.json'), 'utf8')).toContain('"ok":true')

    if (process.platform !== 'win32') {
      const mode = (await stat(join(targetDir, 'bin', 'browser'))).mode
      expect(mode & 0o100).toBe(0o100)
      await chmod(join(targetDir, 'bin', 'browser'), 0o644)
    }

    // Zip-bomb entry cap blocks oversized extraction
    const bombTarget = join(dir, 'bomb-out')
    await expect(
      extractArchiveSafely(zipPath, bombTarget, { maxEntryBytes: 32 }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_SECURITY_ERROR' })
  })

  it('rejects zip-slip traversal, absolute paths, and null bytes BEFORE writing any file', async () => {
    const dir = await makeTempDir()
    const targetDir = join(dir, 'extract-root')
    const escapedPath = join(dir, 'evil.txt')

    const traversalCases = [
      '../evil.txt',
      'nested/../../evil.txt',
      '/etc/passwd',
      'C:\\Windows\\evil.txt',
      'safe\0evil.txt',
    ]

    for (const badName of traversalCases) {
      const zipPath = join(dir, `bad-${traversalCases.indexOf(badName)}.zip`)
      const zipBytes = buildTestZip([
        { name: 'innocent-first.txt', content: 'should never be written' },
        { name: badName, content: 'pwned' },
      ])
      await writeFile(zipPath, zipBytes)

      await expect(extractArchiveSafely(zipPath, targetDir)).rejects.toMatchObject({
        code: 'ARCHIVE_SECURITY_ERROR',
      })
    }

    // Neither the escaped file nor the preceding innocent entry was written
    await expect(stat(escapedPath)).rejects.toThrow()
    await expect(stat(join(targetDir, 'innocent-first.txt'))).rejects.toThrow()
  })

  it('rejects symlink ZIP entries BEFORE writing any file', async () => {
    const dir = await makeTempDir()
    const zipPath = join(dir, 'symlink.zip')
    const targetDir = join(dir, 'symlink-out')

    const zipBytes = buildTestZip([
      { name: 'normal.txt', content: 'hello' },
      {
        name: 'sneaky-link',
        content: '/etc/passwd',
        externalAttrs: (0o120777 << 16) >>> 0,
      },
    ])
    await writeFile(zipPath, zipBytes)

    await expect(extractArchiveSafely(zipPath, targetDir)).rejects.toMatchObject({
      code: 'ARCHIVE_SECURITY_ERROR',
    })
    await expect(stat(join(targetDir, 'normal.txt'))).rejects.toThrow()
  })

  it('rejects local-vs-central filename spoofing and corrupted CRC-32 entries', async () => {
    const dir = await makeTempDir()
    const spoofZip = join(dir, 'spoof.zip')
    await writeFile(
      spoofZip,
      buildTestZip([{ name: 'safe.txt', localNameOverride: '../evil.txt', content: 'spoof' }]),
    )

    await expect(extractArchiveSafely(spoofZip, join(dir, 'spoof-out'))).rejects.toMatchObject({
      code: 'ARCHIVE_SECURITY_ERROR',
    })

    const badCrcBytes = buildTestZip([{ name: 'data.txt', content: 'abcdef', compress: false }])
    // Flip a byte inside the stored payload to invalidate CRC-32
    const payloadPos = badCrcBytes.indexOf(Buffer.from('abcdef', 'utf8'))
    badCrcBytes[payloadPos] = (badCrcBytes[payloadPos] ?? 0) ^ 0xff
    const badCrcZip = join(dir, 'bad-crc.zip')
    await writeFile(badCrcZip, badCrcBytes)

    await expect(extractArchiveSafely(badCrcZip, join(dir, 'crc-out'))).rejects.toMatchObject({
      code: 'ARCHIVE_SECURITY_ERROR',
    })
  })

  it('rejects duplicate file entries and file-as-ancestor conflicts pre-flight with 0 files written, and allows 0-byte deflated entry at exact maxTotalBytes', async () => {
    const dir = await makeTempDir()

    // 1. Duplicate file entry rejected pre-flight with zero writes
    const dupZip = join(dir, 'dup.zip')
    const dupOut = join(dir, 'dup-out')
    await writeFile(
      dupZip,
      buildTestZip([
        { name: 'innocent.txt', content: 'none' },
        { name: 'same.txt', content: 'first' },
        { name: 'same.txt', content: 'second' },
      ]),
    )
    await expect(extractArchiveSafely(dupZip, dupOut)).rejects.toMatchObject({
      code: 'ARCHIVE_SECURITY_ERROR',
    })
    await expect(stat(join(dupOut, 'innocent.txt'))).rejects.toThrow()

    // 2. File-as-ancestor conflict (file 'a' followed by 'a/b.txt') rejected pre-flight with zero writes
    const ancestorForwardZip = join(dir, 'ancestor-fwd.zip')
    const ancestorForwardOut = join(dir, 'ancestor-fwd-out')
    await writeFile(
      ancestorForwardZip,
      buildTestZip([
        { name: 'a', content: 'i am a file' },
        { name: 'a/b.txt', content: 'child under file' },
      ]),
    )
    await expect(extractArchiveSafely(ancestorForwardZip, ancestorForwardOut)).rejects.toMatchObject({
      code: 'ARCHIVE_SECURITY_ERROR',
    })
    await expect(stat(join(ancestorForwardOut, 'a'))).rejects.toThrow()

    // 3. Reverse file-as-ancestor conflict ('a/b.txt' followed by file 'a') rejected pre-flight with zero writes
    const ancestorRevZip = join(dir, 'ancestor-rev.zip')
    const ancestorRevOut = join(dir, 'ancestor-rev-out')
    await writeFile(
      ancestorRevZip,
      buildTestZip([
        { name: 'a/b.txt', content: 'child first' },
        { name: 'a', content: 'conflicting file' },
      ]),
    )
    await expect(extractArchiveSafely(ancestorRevZip, ancestorRevOut)).rejects.toMatchObject({
      code: 'ARCHIVE_SECURITY_ERROR',
    })
    await expect(stat(join(ancestorRevOut, 'a', 'b.txt'))).rejects.toThrow()

    // 4. Valid 0-byte deflated entry when entryBudget === 0 (exact maxTotalBytes reached) succeeds
    const zeroDeflateZip = join(dir, 'zero-deflate.zip')
    const zeroDeflateOut = join(dir, 'zero-deflate-out')
    await writeFile(
      zeroDeflateZip,
      buildTestZip([
        { name: 'full.bin', content: '1234567890', compress: true },
        { name: 'empty.txt', content: '', compress: true },
      ]),
    )
    const extracted = await extractArchiveSafely(zeroDeflateZip, zeroDeflateOut, { maxTotalBytes: 10 })
    expect(extracted.totalBytes).toBe(10)
    expect(extracted.extractedFiles).toHaveLength(2)
    expect(await readFile(join(zeroDeflateOut, 'empty.txt'), 'utf8')).toBe('')
  })
})

describe('BinaryProvisioner and ExtensionProvisioner', () => {
  const tempDirs: string[] = []
  const servers: ArtifactHttpServer[] = []

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'browserdeck-prov-e2e-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()
      if (srv !== undefined) {
        await srv.close().catch(() => undefined)
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('uses ES private fields so JSON.stringify returns "{}" for both provisioners', async () => {
    const root = await makeTempDir()
    const binProv = new BinaryProvisioner({ installRoot: root })
    const extProv = new ExtensionProvisioner({ installRoot: root })
    expect(JSON.stringify(binProv)).toBe('{}')
    expect(JSON.stringify(extProv)).toBe('{}')
  })

  it('downloads valid binary, verifies hex and base64 SHA-512, extracts safely, writes manifest, and skips second download', async () => {
    const root = await makeTempDir()
    const zipBytes = buildTestZip([
      { name: 'bin/chromium', content: 'binary-v1', compress: true },
      { name: 'LICENSE.txt', content: 'MIT', compress: false },
    ])
    const expectedHex = sha512Hex(zipBytes)
    const expectedB64 = `sha512-${sha512Base64(zipBytes)}`

    const srv = await startArtifactServer(new Map([['/chromium-1.zip', { body: zipBytes }]]))
    servers.push(srv)

    const provisioner = new BinaryProvisioner({ installRoot: root })
    const spec: ProvisionArtifactSpec = {
      id: 'chromium-core',
      version: '130.0.0',
      url: `${srv.baseUrl}/chromium-1.zip`,
      sha512: expectedB64,
      entryCheckPath: 'bin/chromium',
    }

    const first = await provisioner.ensureInstalled(spec)
    expect(first.installed).toBe(true)
    expect(first.sha512).toBe(expectedHex)
    expect(await readFile(join(first.targetDir, 'bin', 'chromium'), 'utf8')).toBe('binary-v1')
    const manifest = JSON.parse(
      await readFile(join(first.targetDir, '.browserdeck-manifest.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest['id']).toBe('chromium-core')
    expect(manifest['version']).toBe('130.0.0')
    expect(manifest['sha512']).toBe(expectedHex)
    expect(srv.requestCounts.get('/chromium-1.zip')).toBe(1)

    // Second call with hex digest matches manifest and skips HTTP download
    const second = await provisioner.ensureInstalled({ ...spec, sha512: expectedHex })
    expect(second.installed).toBe(false)
    expect(second.targetDir).toBe(first.targetDir)
    expect(srv.requestCounts.get('/chromium-1.zip')).toBe(1)
  })

  it('provisions valid extensions verifying manifest.json and rejects extensions missing manifest.json', async () => {
    const root = await makeTempDir()
    const goodExtZip = buildTestZip([
      { name: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'Helper', version: '1.0.0' }), compress: true },
      { name: 'background.js', content: 'export const ok = true;', compress: true },
    ])
    const noManifestZip = buildTestZip([
      { name: 'background.js', content: 'export const broken = true;', compress: false },
    ])

    const srv = await startArtifactServer(
      new Map([
        ['/ext-good.zip', { body: goodExtZip }],
        ['/ext-bad.zip', { body: noManifestZip }],
      ]),
    )
    servers.push(srv)

    const extProvisioner = new ExtensionProvisioner({ installRoot: root })

    const results = await extProvisioner.ensureAll([
      {
        id: 'ext-helper',
        version: '1.0.0',
        url: `${srv.baseUrl}/ext-good.zip`,
        sha512: sha512Hex(goodExtZip),
      },
    ])
    expect(results).toHaveLength(1)
    expect(results[0]?.installed).toBe(true)
    expect(await readFile(join(results[0]?.targetDir ?? '', 'background.js'), 'utf8')).toBe(
      'export const ok = true;',
    )

    // Missing manifest.json is rejected before swapping into targetDir
    await expect(
      extProvisioner.ensureInstalled({
        id: 'ext-missing-manifest',
        version: '1.0.0',
        url: `${srv.baseUrl}/ext-bad.zip`,
        sha512: sha512Hex(noManifestZip),
      }),
    ).rejects.toBeInstanceOf(BrowserDeckError)
    await expect(stat(join(root, 'ext-missing-manifest'))).rejects.toThrow()
  })

  it('fails closed on 1-bit SHA-512 tamper AND preserves existing healthy install untouched', async () => {
    const root = await makeTempDir()
    const v1Zip = buildTestZip([{ name: 'bin/app', content: 'healthy-v1' }])
    const v2Zip = buildTestZip([{ name: 'bin/app', content: 'tampered-v2' }])

    const srv = await startArtifactServer(
      new Map([
        ['/v1.zip', { body: v1Zip }],
        ['/v2.zip', { body: v2Zip }],
      ]),
    )
    servers.push(srv)

    const provisioner = new BinaryProvisioner({ installRoot: root })
    const initial = await provisioner.ensureInstalled({
      id: 'engine',
      version: '1.0.0',
      url: `${srv.baseUrl}/v1.zip`,
      sha512: sha512Hex(v1Zip),
      entryCheckPath: 'bin/app',
    })
    expect(initial.installed).toBe(true)

    await expect(
      provisioner.ensureInstalled({
        id: 'engine',
        version: '2.0.0',
        url: `${srv.baseUrl}/v2.zip`,
        sha512: flipFirstBit(sha512Hex(v2Zip)),
        entryCheckPath: 'bin/app',
      }),
    ).rejects.toMatchObject({ code: 'INTEGRITY_CHECK_FAILED' })

    // Existing healthy v1 binary and manifest remain completely intact
    expect(await readFile(join(initial.targetDir, 'bin', 'app'), 'utf8')).toBe('healthy-v1')
    const manifest = JSON.parse(
      await readFile(join(initial.targetDir, '.browserdeck-manifest.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest['version']).toBe('1.0.0')
  })

  it('rejects malicious ../evil.txt zip-slip archive, writes zero files outside targetDir, and preserves existing healthy install', async () => {
    const root = await makeTempDir()
    const healthyZip = buildTestZip([{ name: 'bin/app', content: 'healthy-v1' }])
    const evilZip = buildTestZip([
      { name: 'bin/app', content: 'overwrite-attempt' },
      { name: '../evil.txt', content: 'escaped-payload' },
    ])

    const srv = await startArtifactServer(
      new Map([
        ['/healthy.zip', { body: healthyZip }],
        ['/evil.zip', { body: evilZip }],
      ]),
    )
    servers.push(srv)

    const provisioner = new BinaryProvisioner({ installRoot: root })
    const initial = await provisioner.ensureInstalled({
      id: 'engine',
      version: '1.0.0',
      url: `${srv.baseUrl}/healthy.zip`,
      sha512: sha512Hex(healthyZip),
      entryCheckPath: 'bin/app',
    })

    // Even when SHA-512 matches the malicious archive, zip-slip guard rejects it!
    await expect(
      provisioner.ensureInstalled({
        id: 'engine',
        version: '2.0.0',
        url: `${srv.baseUrl}/evil.zip`,
        sha512: sha512Hex(evilZip),
      }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_SECURITY_ERROR' })

    // Zero escaped files anywhere in installRoot or staging
    await expect(stat(join(root, 'evil.txt'))).rejects.toThrow()
    // Healthy v1 remains untouched
    expect(await readFile(join(initial.targetDir, 'bin', 'app'), 'utf8')).toBe('healthy-v1')
  })

  it('deduplicates concurrent ensureInstalled calls via cross-process lock with ONLY 1 HTTP download', async () => {
    const root = await makeTempDir()
    const zipBytes = buildTestZip([{ name: 'bin/app', content: 'concurrent-v1', compress: true }])

    const srv = await startArtifactServer(
      new Map([['/concurrent.zip', { body: zipBytes, delayMs: 60 }]]),
    )
    servers.push(srv)

    const provisioner = new BinaryProvisioner({ installRoot: root })
    const spec: ProvisionArtifactSpec = {
      id: 'concurrent-engine',
      version: '1.0.0',
      url: `${srv.baseUrl}/concurrent.zip`,
      sha512: sha512Hex(zipBytes),
      entryCheckPath: 'bin/app',
    }

    const [r1, r2] = await Promise.all([
      provisioner.ensureInstalled(spec),
      provisioner.ensureInstalled(spec),
    ])

    expect(srv.requestCounts.get('/concurrent.zip')).toBe(1)
    expect([r1.installed, r2.installed].sort()).toEqual([false, true])
    expect(await readFile(join(r1.targetDir, 'bin', 'app'), 'utf8')).toBe('concurrent-v1')
  })

  it('upgrades atomically from v1 to v2, supports force reinstall, requireManifest:false, transient 500 retry, and rejects unsafe spec.id', async () => {
    const root = await makeTempDir()
    const v1Zip = buildTestZip([{ name: 'bin/app', content: 'version-1' }])
    const v2Zip = buildTestZip([{ name: 'bin/app', content: 'version-2' }])
    const noManifestZip = buildTestZip([{ name: 'script.js', content: 'export const plain = 1;' }])

    let flakyCalls = 0
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/flaky.zip') {
        flakyCalls += 1
        if (flakyCalls === 1) {
          res.statusCode = 500
          res.end('transient error')
          return
        }
        res.statusCode = 200
        res.end(v2Zip)
        return
      }
      if (req.url === '/v1.zip') {
        res.statusCode = 200
        res.end(v1Zip)
        return
      }
      if (req.url === '/ext-plain.zip') {
        res.statusCode = 200
        res.end(noManifestZip)
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    if (addr === null || typeof addr === 'string') {
      throw new Error('Failed to bind server')
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`
    servers.push({
      baseUrl,
      requestCounts: new Map(),
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    })

    const binProv = new BinaryProvisioner({ installRoot: root, maxRetries: 2 })
    const r1 = await binProv.ensureInstalled({
      id: 'engine',
      version: '1.0.0',
      url: `${baseUrl}/v1.zip`,
      sha512: sha512Hex(v1Zip),
      entryCheckPath: 'bin/app',
    })
    expect(r1.installed).toBe(true)

    // Upgrade via flaky endpoint (HTTP 500 once, then 200) -> atomically replaces v1 with v2
    const r2 = await binProv.ensureInstalled({
      id: 'engine',
      version: '2.0.0',
      url: `${baseUrl}/flaky.zip`,
      sha512: sha512Hex(v2Zip),
      entryCheckPath: 'bin/app',
    })
    expect(r2.installed).toBe(true)
    expect(flakyCalls).toBe(2)
    expect(await readFile(join(r2.targetDir, 'bin', 'app'), 'utf8')).toBe('version-2')

    // force: true reinstalls even when manifest already matches
    const forced = await binProv.ensureInstalled(
      {
        id: 'engine',
        version: '2.0.0',
        url: `${baseUrl}/flaky.zip`,
        sha512: sha512Hex(v2Zip),
        entryCheckPath: 'bin/app',
      },
      { force: true },
    )
    expect(forced.installed).toBe(true)
    expect(flakyCalls).toBe(3)

    // Unsafe spec.id and reserved dot-prefixed IDs rejected before network or disk touch
    for (const forbiddenId of ['../escape', '.locks', '.staging', '.hidden']) {
      await expect(
        binProv.ensureInstalled({
          id: forbiddenId,
          version: '1.0.0',
          url: `${baseUrl}/v1.zip`,
          sha512: sha512Hex(v1Zip),
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    }

    // ExtensionProvisioner with requireManifest: false permits archive without manifest.json
    const extProv = new ExtensionProvisioner({ installRoot: root })
    const plainExt = await extProv.ensureInstalled(
      {
        id: 'plain-ext',
        version: '1.0.0',
        url: `${baseUrl}/ext-plain.zip`,
        sha512: sha512Hex(noManifestZip),
      },
      { requireManifest: false },
    )
    expect(plainExt.installed).toBe(true)
    expect(await readFile(join(plainExt.targetDir, 'script.js'), 'utf8')).toBe('export const plain = 1;')
  })
})
