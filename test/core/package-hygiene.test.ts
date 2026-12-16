import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createBrowserDeck } from '../../src/index.js'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SOFT_TARGET_SOURCE_LINES = 450
const MAX_SOURCE_LINES = 550
const ROOT_DOC_FILES = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md'] as const

const EXPECTED_DIST_FILES: readonly string[] = [
  'dist/fingerprint/index.cjs',
  'dist/fingerprint/index.d.cts',
  'dist/fingerprint/index.d.ts',
  'dist/fingerprint/index.js',
  'dist/index.cjs',
  'dist/index.d.cts',
  'dist/index.d.ts',
  'dist/index.js',
  'dist/playwright/index.cjs',
  'dist/playwright/index.d.cts',
  'dist/playwright/index.d.ts',
  'dist/playwright/index.js',
  'dist/provision/index.cjs',
  'dist/provision/index.d.cts',
  'dist/provision/index.d.ts',
  'dist/provision/index.js',
  'dist/sqlite/index.cjs',
  'dist/sqlite/index.d.cts',
  'dist/sqlite/index.d.ts',
  'dist/sqlite/index.js',
]

// Dynamically constructed patterns so zero forbidden literals appear in test/ itself.
const LEGACY_TOKEN_RE = new RegExp(
  [
    ['m', 'k', 't'].join(''),
    ['v', 'i', 't', 'e', 'c', 'h'].join(''),
    ['v', 'i', 'a', 'i'].join(''),
    ['h', 'i', 'd', 'e', 'm', 'i', 'u', 'm'].join(''),
    ['p', 'h', 'a', 'n', 'm', 'e', 'm', 'm', 'k', 't'].join(''),
    ['c', 'o', 'c', 'c', 'o', 'c'].join(''),
    ['g', 'l', 'd', 't', '-'].join(''),
    ['_', 'a', 'u', 't', 'h', 'T', 'o', 'k', 'e', 'n'].join(''),
  ].join('|'),
  'i',
)

const PRIVATE_IPV4_RE = new RegExp(
  '\\b(?:' +
    [
      ['192', '168', '\\d{1,3}', '\\d{1,3}'].join('\\.'),
      ['10', '\\d{1,3}', '\\d{1,3}', '\\d{1,3}'].join('\\.'),
      ['172', '(?:1[6-9]|2\\d|3[01])', '\\d{1,3}', '\\d{1,3}'].join('\\.'),
    ].join('|') +
    ')\\b',
)

const BANNED_DYNAMIC_API_RE = new RegExp(
  [
    ['new', '\\s+', 'Func', 'tion'].join(''),
    ['\\b', 'ev', 'al', '\\s*\\('].join(''),
    ['\\b', 'at', 'ob', '\\s*\\('].join(''),
  ].join('|'),
)

const PEER_PLAYWRIGHT = ['playwright', 'core'].join('-')
const PEER_SQLITE = ['better', 'sqlite3'].join('-')

const EMBEDDED_IMAGE_RE = /<svg|<img|!\[[^\]]*\]\(/i
const RELATIVE_MD_LINK_RE = /\[[^\]]+\]\((?!https?:|mailto:|#)([^)#]+)(?:#[^)]+)?\)/g
const DIST_SIZE_ROW_RE = /`(dist\/[^`]+)`\s*\(`(\d+\.\d{2})\s*KB`\)/g

async function walkFiles(dirPath: string): Promise<string[]> {
  if (!existsSync(dirPath)) {
    return []
  }
  const entries = await readdir(dirPath, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(fullPath)))
    } else if (entry.isFile()) {
      files.push(fullPath)
    }
  }
  return files.sort()
}

function toPosixRelative(filePath: string): string {
  return relative(PACKAGE_ROOT, filePath).replace(/\\/g, '/')
}

function findLineMatches(content: string, pattern: RegExp, relPath: string): string[] {
  const hits: string[] = []
  const lines = content.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const match = pattern.exec(line)
    if (match !== null) {
      hits.push(`${relPath}:${index + 1} (${match[0]})`)
    }
  }
  return hits
}

function findNonAsciiLines(content: string, relPath: string): string[] {
  const hits: string[] = []
  const lines = content.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    for (let col = 0; col < line.length; col += 1) {
      const code = line.charCodeAt(col)
      if (code !== 0x09 && (code < 0x20 || code > 0x7e)) {
        const hex = code.toString(16).toUpperCase().padStart(4, '0')
        hits.push(`${relPath}:${index + 1}:${col + 1} (U+${hex})`)
        break
      }
    }
  }
  return hits
}

async function collectDocFiles(): Promise<string[]> {
  const docsDirFiles = await walkFiles(join(PACKAGE_ROOT, 'docs'))
  const rootDocs = ROOT_DOC_FILES.map((name) => join(PACKAGE_ROOT, name)).filter((filePath) =>
    existsSync(filePath),
  )
  return [...docsDirFiles, ...rootDocs]
}

async function collectWorkflowFiles(): Promise<string[]> {
  return walkFiles(join(PACKAGE_ROOT, '.github'))
}

function collectExportTargets(node: unknown, out: string[]): void {
  if (typeof node === 'string') {
    out.push(node)
    return
  }
  if (typeof node === 'object' && node !== null) {
    for (const value of Object.values(node)) {
      collectExportTargets(value, out)
    }
  }
}

describe('package hygiene and build isolation invariants', () => {
  it(`enforces <= ${MAX_SOURCE_LINES} LOC ceiling (soft ~${SOFT_TARGET_SOURCE_LINES}) and zero banned dynamic APIs`, async () => {
    const srcTsFiles = (await walkFiles(join(PACKAGE_ROOT, 'src'))).filter((f) => f.endsWith('.ts'))
    const testTsFiles = (await walkFiles(join(PACKAGE_ROOT, 'test'))).filter((f) => f.endsWith('.ts'))
    const distFiles = await walkFiles(join(PACKAGE_ROOT, 'dist'))
    expect(srcTsFiles.length).toBeGreaterThan(0)

    const locViolations: string[] = []
    for (const filePath of srcTsFiles) {
      const relPath = toPosixRelative(filePath)
      const content = await readFile(filePath, 'utf8')
      const lineCount = content.split(/\r?\n/).length
      if (lineCount > MAX_SOURCE_LINES) {
        locViolations.push(`${relPath} (${lineCount} lines > ${MAX_SOURCE_LINES})`)
      }
    }

    const dynamicApiHits: string[] = []
    for (const filePath of [...srcTsFiles, ...testTsFiles, ...distFiles]) {
      const content = await readFile(filePath, 'utf8')
      dynamicApiHits.push(...findLineMatches(content, BANNED_DYNAMIC_API_RE, toPosixRelative(filePath)))
    }

    expect(locViolations).toEqual([])
    expect(dynamicApiHits).toEqual([])
  })

  it('contains zero forbidden legacy tokens, zero non-ASCII bytes, and zero RFC1918 private IPv4 literals', async () => {
    const srcFiles = await walkFiles(join(PACKAGE_ROOT, 'src'))
    const testFiles = await walkFiles(join(PACKAGE_ROOT, 'test'))
    const docFiles = await collectDocFiles()
    const workflowFiles = await collectWorkflowFiles()
    const distFiles = await walkFiles(join(PACKAGE_ROOT, 'dist'))
    const pkgFile = join(PACKAGE_ROOT, 'package.json')

    const asciiTargets = [...srcFiles, ...testFiles, ...docFiles, ...workflowFiles]
    const legacyTargets = [...asciiTargets, pkgFile, ...distFiles]
    const ipTargets = [...srcFiles, ...testFiles, ...docFiles, pkgFile, ...distFiles]

    const nonAsciiHits: string[] = []
    for (const filePath of asciiTargets) {
      const content = await readFile(filePath, 'utf8')
      nonAsciiHits.push(...findNonAsciiLines(content, toPosixRelative(filePath)))
    }

    const legacyHits: string[] = []
    for (const filePath of legacyTargets) {
      const content = await readFile(filePath, 'utf8')
      legacyHits.push(...findLineMatches(content, LEGACY_TOKEN_RE, toPosixRelative(filePath)))
    }

    const privateIpHits: string[] = []
    for (const filePath of ipTargets) {
      const content = await readFile(filePath, 'utf8')
      privateIpHits.push(...findLineMatches(content, PRIVATE_IPV4_RE, toPosixRelative(filePath)))
    }

    expect(nonAsciiHits).toEqual([])
    expect(legacyHits).toEqual([])
    expect(privateIpHits).toEqual([])
  })

  it('enforces minimal runtime deps and strict optional peer isolation in src/ and dist/', async () => {
    const pkg = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >
    expect(pkg['name']).toBe('browserdeck')
    expect(pkg['license']).toBe('AGPL-3.0-only')
    expect(pkg['sideEffects']).toBe(false)
    expect(pkg['dependencies']).toEqual({ socks: '^2.8.3' })
    expect(pkg['peerDependenciesMeta']).toEqual({
      [PEER_PLAYWRIGHT]: { optional: true },
      [PEER_SQLITE]: { optional: true },
    })

    const srcFiles = (await walkFiles(join(PACKAGE_ROOT, 'src'))).filter((f) => f.endsWith('.ts'))
    const distFiles = await walkFiles(join(PACKAGE_ROOT, 'dist'))
    const playwrightLeaks: string[] = []
    const sqliteLeaks: string[] = []

    for (const filePath of [...srcFiles, ...distFiles]) {
      const rel = toPosixRelative(filePath)
      const content = await readFile(filePath, 'utf8')
      if (!rel.startsWith('src/playwright/') && !rel.startsWith('dist/playwright/') && content.includes(PEER_PLAYWRIGHT)) {
        playwrightLeaks.push(rel)
      }
      if (!rel.startsWith('src/sqlite/') && !rel.startsWith('dist/sqlite/') && content.includes(PEER_SQLITE)) {
        sqliteLeaks.push(rel)
      }
    }

    expect(playwrightLeaks).toEqual([])
    expect(sqliteLeaks).toEqual([])
  })

  it('verifies exact 20 dist/ build artifacts, zero .map files, export targets, and README KB parity', async () => {
    const distDir = join(PACKAGE_ROOT, 'dist')
    expect(existsSync(distDir), 'dist/ is missing; run pnpm run build before pnpm test').toBe(true)

    const actualDistFiles = (await walkFiles(distDir)).map(toPosixRelative)
    expect(actualDistFiles.filter((f) => f.endsWith('.map'))).toEqual([])
    expect(actualDistFiles).toEqual(EXPECTED_DIST_FILES)

    const pkg = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >
    const exportTargets: string[] = []
    collectExportTargets(pkg['exports'], exportTargets)
    const missingExports = exportTargets.filter((target) => !existsSync(resolve(PACKAGE_ROOT, target)))
    expect(missingExports).toEqual([])

    const readme = await readFile(join(PACKAGE_ROOT, 'README.md'), 'utf8')
    const mismatches: string[] = []
    let checked = 0
    DIST_SIZE_ROW_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = DIST_SIZE_ROW_RE.exec(readme)) !== null) {
      const relFile = match[1]
      const listedKb = match[2]
      if (relFile === undefined || listedKb === undefined) {
        continue
      }
      checked += 1
      const info = await stat(join(PACKAGE_ROOT, relFile))
      const actualKb = (info.size / 1024).toFixed(2)
      if (actualKb !== listedKb) {
        mismatches.push(`${relFile}: README=${listedKb} KB actual=${actualKb} KB`)
      }
    }

    expect(checked).toBe(20)
    expect(mismatches).toEqual([])
  })

  it('keeps markdown documentation free of embedded images/SVGs and broken relative links', async () => {
    const docFiles = (await collectDocFiles()).filter((filePath) => filePath.endsWith('.md'))
    expect(docFiles).toHaveLength(12)

    const imageHits: string[] = []
    const brokenLinks: string[] = []

    for (const filePath of docFiles) {
      const content = await readFile(filePath, 'utf8')
      if (EMBEDDED_IMAGE_RE.test(content)) {
        imageHits.push(toPosixRelative(filePath))
      }

      RELATIVE_MD_LINK_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = RELATIVE_MD_LINK_RE.exec(content)) !== null) {
        const relTarget = match[1]
        if (relTarget === undefined || relTarget.length === 0) {
          continue
        }
        if (!existsSync(resolve(dirname(filePath), relTarget))) {
          brokenLinks.push(`${toPosixRelative(filePath)} -> ${relTarget}`)
        }
      }
    }

    expect(imageHits).toEqual([])
    expect(brokenLinks).toEqual([])
  })

  it('verifies runtime ES #private encapsulation on createBrowserDeck()', () => {
    const deck = createBrowserDeck()
    expect(JSON.stringify(deck)).toBe('{}')
    expect(Object.keys(deck)).toHaveLength(0)
  })

  it('preserves BrowserDeckError instanceof, isBrowserDeckError, and wrap() across all 5 built dist/ bundles (ESM and CJS)', async () => {
    interface DistRootMod {
      readonly BrowserDeckError: {
        new (
          code: string,
          message: string,
          options?: { readonly profileId?: string; readonly phase?: string },
        ): Error & {
          readonly code: string
          readonly retryable: boolean
          readonly phase?: string
          readonly details?: Readonly<Record<string, unknown>>
        }
        wrap(
          error: unknown,
          fallbackCode: string,
          options?: { readonly profileId?: string; readonly phase?: string },
        ): Error & {
          readonly code: string
          readonly retryable: boolean
          readonly phase?: string
          readonly details?: Readonly<Record<string, unknown>>
        }
      }
      readonly isBrowserDeckError: (value: unknown) => boolean
    }
    interface DistPlaywrightMod {
      readonly PlaywrightCdpAdapter: new (options: {
        readonly processManager: unknown
        readonly pagePollAttempts?: number
      }) => {
        acquirePage(browser: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>
      }
    }
    interface DistFingerprintMod {
      readonly ExtendedParamsStrategy: new (options: { readonly fingerprint?: unknown }) => unknown
      readonly generateFingerprintProfile: (options: {
        readonly os: 'mac' | 'win' | 'linux'
        readonly seed: string
      }) => Record<string, unknown>
    }
    interface DistProvisionMod {
      readonly parseExpectedSha512Buffer: (expectedHash: string) => Buffer
      readonly BinaryProvisioner: new (options: { readonly installRoot: string }) => {
        ensureInstalled(spec: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>
      }
    }
    interface DistSqliteMod {
      readonly createSqliteProfileStore: (options: { readonly filePath: string }) => unknown
    }

    const captureThrown = (fn: () => unknown): unknown => {
      try {
        fn()
      } catch (error: unknown) {
        return error
      }
      throw new Error('Expected function to throw a BrowserDeckError')
    }

    const verifyBundleSet = async (
      label: string,
      root: DistRootMod,
      pw: DistPlaywrightMod,
      fp: DistFingerprintMod,
      prov: DistProvisionMod,
      sql: DistSqliteMod,
    ): Promise<void> => {
      const macFp = fp.generateFingerprintProfile({ os: 'mac', seed: 'cross-subpath' })
      const samples: readonly { readonly subpath: string; readonly expectedCode: string; readonly error: unknown }[] = [
        {
          subpath: `${label}:playwright`,
          expectedCode: 'INVALID_CONFIG',
          error: captureThrown(() => new pw.PlaywrightCdpAdapter({ processManager: {}, pagePollAttempts: 0 })),
        },
        {
          subpath: `${label}:fingerprint`,
          expectedCode: 'FINGERPRINT_ERROR',
          error: captureThrown(
            () =>
              new fp.ExtendedParamsStrategy({
                fingerprint: { ...macFp, os: 'win', platform: 'Win32' },
              }),
          ),
        },
        {
          subpath: `${label}:provision`,
          expectedCode: 'INTEGRITY_CHECK_FAILED',
          error: captureThrown(() => prov.parseExpectedSha512Buffer('')),
        },
        {
          subpath: `${label}:sqlite`,
          expectedCode: 'PROFILE_STORE_ERROR',
          error: captureThrown(() => sql.createSqliteProfileStore({ filePath: '' })),
        },
      ]

      for (const sample of samples) {
        expect(sample.error, sample.subpath).toBeInstanceOf(root.BrowserDeckError)
        expect(root.isBrowserDeckError(sample.error), sample.subpath).toBe(true)
        const original = sample.error as Error & {
          readonly code: string
          readonly retryable: boolean
          readonly phase?: string
          readonly details?: Readonly<Record<string, unknown>>
        }
        expect(original.code, sample.subpath).toBe(sample.expectedCode)
        expect(JSON.stringify(original)).not.toContain('browserdeck.BrowserDeckError')

        const wrapped = root.BrowserDeckError.wrap(original, 'PROCESS_LAUNCH_FAILED', {
          profileId: 'cross-prof',
        })
        expect(wrapped, sample.subpath).toBeInstanceOf(root.BrowserDeckError)
        expect(wrapped.code, sample.subpath).toBe(sample.expectedCode)
        expect(wrapped.retryable, sample.subpath).toBe(original.retryable)
        expect(wrapped.phase, sample.subpath).toBe(original.phase)
        expect(wrapped.details, sample.subpath).toEqual(original.details)
        expect(wrapped.stack, sample.subpath).toBe(original.stack)
      }

      // Reverse direction: root SHUTDOWN_IN_PROGRESS abort reason preserved inside subpath guards
      const abortCtrl = new AbortController()
      abortCtrl.abort(new root.BrowserDeckError('SHUTDOWN_IN_PROGRESS', 'Shutdown active'))
      const pwAdapter = new pw.PlaywrightCdpAdapter({ processManager: {} })
      await expect(pwAdapter.acquirePage({}, { signal: abortCtrl.signal })).rejects.toMatchObject({
        code: 'SHUTDOWN_IN_PROGRESS',
      })
      const binProv = new prov.BinaryProvisioner({ installRoot: join(PACKAGE_ROOT, 'dist') })
      await expect(
        binProv.ensureInstalled(
          { id: 'x', version: '1', url: 'https://example.test/x.zip', sha512: '0'.repeat(128) },
          { signal: abortCtrl.signal },
        ),
      ).rejects.toMatchObject({ code: 'SHUTDOWN_IN_PROGRESS' })
    }

    const importDist = async <T>(relPath: string): Promise<T> =>
      (await import(pathToFileURL(join(PACKAGE_ROOT, relPath)).href)) as T

    await verifyBundleSet(
      'esm',
      await importDist<DistRootMod>('dist/index.js'),
      await importDist<DistPlaywrightMod>('dist/playwright/index.js'),
      await importDist<DistFingerprintMod>('dist/fingerprint/index.js'),
      await importDist<DistProvisionMod>('dist/provision/index.js'),
      await importDist<DistSqliteMod>('dist/sqlite/index.js'),
    )

    const requireFromRoot = createRequire(import.meta.url)
    await verifyBundleSet(
      'cjs',
      requireFromRoot(join(PACKAGE_ROOT, 'dist/index.cjs')) as DistRootMod,
      requireFromRoot(join(PACKAGE_ROOT, 'dist/playwright/index.cjs')) as DistPlaywrightMod,
      requireFromRoot(join(PACKAGE_ROOT, 'dist/fingerprint/index.cjs')) as DistFingerprintMod,
      requireFromRoot(join(PACKAGE_ROOT, 'dist/provision/index.cjs')) as DistProvisionMod,
      requireFromRoot(join(PACKAGE_ROOT, 'dist/sqlite/index.cjs')) as DistSqliteMod,
    )
  })
})
