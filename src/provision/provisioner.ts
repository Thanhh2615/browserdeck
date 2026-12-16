import { randomUUID } from 'node:crypto'
import { access, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { NOOP_LOGGER, emitProgress, redactProxyCredentials } from '../contracts/logger.js'
import type { Logger, ProgressCallback } from '../contracts/logger.js'
import { BrowserDeckError, isBrowserDeckError } from '../errors.js'
import { acquireProfileLock } from '../process/profile-lock.js'
import { extractArchiveSafely, parseExpectedSha512Buffer, verifyFileSha512 } from './archive.js'

const MANIFEST_FILENAME = '.browserdeck-manifest.json'
const EXTENSION_MANIFEST_FILENAME = 'manifest.json'
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000
const DEFAULT_MAX_RETRIES = 2
const SAFE_ARTIFACT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/

/** Specification for a downloadable, integrity-checked binary or extension archive. */
export interface ProvisionArtifactSpec {
  readonly id: string
  readonly version: string
  readonly url: string
  readonly sha512: string
  readonly entryCheckPath?: string | undefined
}

/** Configuration options for `BinaryProvisioner` and `ExtensionProvisioner`. */
export interface ProvisionerOptions {
  readonly installRoot: string
  readonly lockDir?: string | undefined
  readonly downloadTimeoutMs?: number | undefined
  readonly maxRetries?: number | undefined
  readonly logger?: Logger | undefined
  readonly onProgress?: ProgressCallback | undefined
  readonly fetcher?: typeof fetch | undefined
}

/** Result returned after ensuring an artifact is installed on disk. */
export interface ProvisionResult {
  readonly id: string
  readonly version: string
  readonly targetDir: string
  readonly installed: boolean
  readonly sha512: string
}

/** Per-call options for `BinaryProvisioner.ensureInstalled`. */
export interface EnsureInstalledOptions {
  readonly signal?: AbortSignal | undefined
  readonly force?: boolean | undefined
}

/** Per-call options for `ExtensionProvisioner.ensureInstalled` and `ensureAll`. */
export interface EnsureExtensionOptions extends EnsureInstalledOptions {
  readonly requireManifest?: boolean | undefined
}

interface InstalledManifest {
  readonly schemaVersion: 1
  readonly id: string
  readonly version: string
  readonly sha512: string
  readonly installedAt: string
}

interface ResolvedProvisionerConfig {
  readonly installRoot: string
  readonly lockDir: string
  readonly downloadTimeoutMs: number
  readonly maxRetries: number
  readonly logger: Logger
  readonly onProgress?: ProgressCallback | undefined
  readonly fetcher: typeof fetch
}

function readOwnProp(target: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(target, key) ? Reflect.get(target, key) : undefined
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined
  }
  return undefined
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted !== true) {
    return
  }
  throw isBrowserDeckError(signal.reason)
    ? signal.reason
    : new BrowserDeckError('DOWNLOAD_FAILED', 'Artifact provisioning aborted', {
        phase: 'provision',
        retryable: false,
        cause: signal.reason,
      })
}

function resolveProvisionerConfig(options: ProvisionerOptions): ResolvedProvisionerConfig {
  const trimmedRoot = options.installRoot.trim()
  if (trimmedRoot.length === 0) {
    throw new BrowserDeckError('INVALID_CONFIG', 'installRoot must not be empty', { phase: 'provision' })
  }
  const installRoot = resolve(trimmedRoot)
  return {
    installRoot,
    lockDir: options.lockDir !== undefined ? resolve(options.lockDir) : join(installRoot, '.locks'),
    downloadTimeoutMs: options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
    maxRetries: Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES),
    logger: options.logger ?? NOOP_LOGGER,
    onProgress: options.onProgress,
    fetcher: options.fetcher ?? globalThis.fetch,
  }
}

function validateRelativeSubpath(baseDir: string, relativeSubpath: string): string {
  if (
    relativeSubpath.length === 0 ||
    relativeSubpath.includes('\0') ||
    relativeSubpath.startsWith('/') ||
    relativeSubpath.startsWith('\\') ||
    /^[a-zA-Z]:/.test(relativeSubpath)
  ) {
    throw new BrowserDeckError('INVALID_CONFIG', 'entryCheckPath must be a safe relative path', { phase: 'provision' })
  }
  const resolvedBase = resolve(baseDir)
  const target = resolve(resolvedBase, relativeSubpath)
  const rel = relative(resolvedBase, target)
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new BrowserDeckError('INVALID_CONFIG', 'entryCheckPath escapes artifact target directory', { phase: 'provision' })
  }
  return target
}

function validateSpec(spec: ProvisionArtifactSpec): string {
  if (spec.id.length === 0 || spec.id === '.' || spec.id === '..' || !SAFE_ARTIFACT_ID_PATTERN.test(spec.id)) {
    throw new BrowserDeckError('INVALID_CONFIG', 'Artifact id must be a safe path segment', {
      phase: 'provision',
      details: { id: spec.id },
    })
  }
  if (spec.version.trim().length === 0) {
    throw new BrowserDeckError('INVALID_CONFIG', 'Artifact version must not be empty', {
      phase: 'provision',
      details: { id: spec.id },
    })
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(spec.url)
  } catch {
    throw new BrowserDeckError('INVALID_CONFIG', 'Artifact url must be a valid HTTP(S) URL', {
      phase: 'provision',
      details: { id: spec.id },
    })
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new BrowserDeckError('INVALID_CONFIG', 'Artifact url protocol must be http or https', {
      phase: 'provision',
      details: { id: spec.id, protocol: parsedUrl.protocol },
    })
  }
  return parseExpectedSha512Buffer(spec.sha512).toString('hex')
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

async function hasValidExtensionManifest(dirPath: string): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dirPath, EXTENSION_MANIFEST_FILENAME), 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

async function isAlreadyInstalled(
  targetDir: string,
  spec: ProvisionArtifactSpec,
  expectedSha512Hex: string,
  requireExtensionManifest: boolean,
): Promise<boolean> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(join(targetDir, MANIFEST_FILENAME), 'utf8'))
  } catch {
    return false
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return false
  }
  if (
    readOwnProp(parsed, 'schemaVersion') !== 1 ||
    readOwnProp(parsed, 'id') !== spec.id ||
    readOwnProp(parsed, 'version') !== spec.version ||
    readOwnProp(parsed, 'sha512') !== expectedSha512Hex
  ) {
    return false
  }
  if (spec.entryCheckPath !== undefined && !(await pathExists(validateRelativeSubpath(targetDir, spec.entryCheckPath)))) {
    return false
  }
  return !requireExtensionManifest || hasValidExtensionManifest(targetDir)
}

function createAttemptSignal(
  timeoutMs: number,
  outerSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController()
  if (outerSignal?.aborted === true) {
    controller.abort(outerSignal.reason)
    return { signal: controller.signal, dispose: () => undefined }
  }
  const onOuterAbort = (): void => controller.abort(outerSignal?.reason)
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(new BrowserDeckError('DOWNLOAD_FAILED', `Download timed out after ${timeoutMs}ms`, { phase: 'download' }))
  }, timeoutMs)

  return {
    signal: controller.signal,
    dispose: (): void => {
      clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onOuterAbort)
    },
  }
}

async function writeResponseBodyToFile(response: Response, destPath: string): Promise<void> {
  const fileHandle = await open(destPath, 'w')
  try {
    if (response.body === null) {
      await fileHandle.writeFile(Buffer.from(await response.arrayBuffer()))
      return
    }
    const reader = response.body.getReader()
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) {
          break
        }
        await fileHandle.write(chunk.value)
      }
    } finally {
      reader.releaseLock()
    }
  } finally {
    await fileHandle.close()
  }
}

async function downloadAttemptToFile(
  url: string,
  destPath: string,
  config: ResolvedProvisionerConfig,
  outerSignal?: AbortSignal,
): Promise<void> {
  const attempt = createAttemptSignal(config.downloadTimeoutMs, outerSignal)
  try {
    const response = await config.fetcher(url, { signal: attempt.signal })
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500
      throw new BrowserDeckError(
        'DOWNLOAD_FAILED',
        `Download failed with HTTP ${response.status} for ${redactProxyCredentials(url)}`,
        { phase: 'download', retryable, details: { status: response.status } },
      )
    }
    await writeResponseBodyToFile(response, destPath)
  } catch (error: unknown) {
    throwIfAborted(outerSignal)
    throw BrowserDeckError.wrap(error, 'DOWNLOAD_FAILED', { phase: 'download' })
  } finally {
    attempt.dispose()
  }
}

async function downloadWithRetries(
  url: string,
  destPath: string,
  config: ResolvedProvisionerConfig,
  signal?: AbortSignal,
): Promise<void> {
  let lastError: BrowserDeckError | undefined
  for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
    try {
      await downloadAttemptToFile(url, destPath, config, signal)
      return
    } catch (error: unknown) {
      const wrapped = BrowserDeckError.wrap(error, 'DOWNLOAD_FAILED', { phase: 'download' })
      lastError = wrapped
      if (!wrapped.retryable || signal?.aborted === true || attempt >= config.maxRetries) {
        throw wrapped
      }
      config.logger.warn('Artifact download failed; retrying', { attempt: attempt + 1, error: wrapped.message })
    }
  }
  throw lastError ?? new BrowserDeckError('DOWNLOAD_FAILED', 'Artifact download failed', { phase: 'download' })
}

async function swapDirectoryAtomically(stagingDir: string, targetDir: string, workDir: string): Promise<void> {
  const backupDir = join(workDir, 'backup')
  let hasExisting = false
  try {
    await stat(targetDir)
    hasExisting = true
  } catch (error: unknown) {
    if (getErrnoCode(error) !== 'ENOENT') {
      throw error
    }
  }

  if (hasExisting) {
    await rename(targetDir, backupDir)
  }
  try {
    await rename(stagingDir, targetDir)
  } catch (swapError: unknown) {
    if (hasExisting) {
      await rename(backupDir, targetDir).catch(() => undefined)
    }
    throw BrowserDeckError.wrap(swapError, 'DOWNLOAD_FAILED', { phase: 'atomic-swap', details: { targetDir } })
  }
}

async function validateStagedContents(
  stagingDir: string,
  spec: ProvisionArtifactSpec,
  requireExtensionManifest: boolean,
): Promise<void> {
  if (spec.entryCheckPath !== undefined) {
    const stagedEntry = validateRelativeSubpath(stagingDir, spec.entryCheckPath)
    if (!(await pathExists(stagedEntry))) {
      throw new BrowserDeckError(
        'ARCHIVE_SECURITY_ERROR',
        `Extracted archive is missing expected entry "${spec.entryCheckPath}"`,
        { phase: 'validate', details: { id: spec.id, entryCheckPath: spec.entryCheckPath } },
      )
    }
  }
  if (requireExtensionManifest && !(await hasValidExtensionManifest(stagingDir))) {
    throw new BrowserDeckError(
      'ARCHIVE_SECURITY_ERROR',
      `Extension archive "${spec.id}" is missing a valid manifest.json`,
      { phase: 'validate', details: { id: spec.id } },
    )
  }
}

async function provisionArtifact(
  config: ResolvedProvisionerConfig,
  spec: ProvisionArtifactSpec,
  options: { readonly signal?: AbortSignal | undefined; readonly force: boolean; readonly requireExtensionManifest: boolean },
): Promise<ProvisionResult> {
  throwIfAborted(options.signal)
  const expectedSha512Hex = validateSpec(spec)
  const targetDir = join(config.installRoot, spec.id)
  if (spec.entryCheckPath !== undefined) {
    validateRelativeSubpath(targetDir, spec.entryCheckPath)
  }

  if (!options.force && (await isAlreadyInstalled(targetDir, spec, expectedSha512Hex, options.requireExtensionManifest))) {
    return { id: spec.id, version: spec.version, targetDir, installed: false, sha512: expectedSha512Hex }
  }

  const lock = await acquireProfileLock(targetDir, {
    lockDir: config.lockDir,
    signal: options.signal,
    logger: config.logger,
  })

  try {
    if (!options.force && (await isAlreadyInstalled(targetDir, spec, expectedSha512Hex, options.requireExtensionManifest))) {
      return { id: spec.id, version: spec.version, targetDir, installed: false, sha512: expectedSha512Hex }
    }

    const workDir = join(config.installRoot, '.staging', `${spec.id}-${randomUUID()}`)
    const tmpArchive = join(workDir, 'artifact.zip')
    const stagingDir = join(workDir, 'extracted')
    await mkdir(workDir, { recursive: true })

    try {
      emitProgress(config.onProgress, { stage: 'download', message: `Downloading ${spec.id}@${spec.version}` }, config.logger)
      await downloadWithRetries(spec.url, tmpArchive, config, options.signal)

      emitProgress(config.onProgress, { stage: 'verify', message: `Verifying SHA-512 for ${spec.id}@${spec.version}` }, config.logger)
      const verifiedSha512 = await verifyFileSha512(tmpArchive, expectedSha512Hex)

      emitProgress(config.onProgress, { stage: 'extract', message: `Extracting ${spec.id}@${spec.version}` }, config.logger)
      await extractArchiveSafely(tmpArchive, stagingDir)
      await validateStagedContents(stagingDir, spec, options.requireExtensionManifest)

      const manifest: InstalledManifest = {
        schemaVersion: 1,
        id: spec.id,
        version: spec.version,
        sha512: verifiedSha512,
        installedAt: new Date().toISOString(),
      }
      await writeFile(join(stagingDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2), 'utf8')

      throwIfAborted(options.signal)
      await mkdir(config.installRoot, { recursive: true })
      await swapDirectoryAtomically(stagingDir, targetDir, workDir)

      emitProgress(config.onProgress, { stage: 'complete', progress: 100, message: `Installed ${spec.id}@${spec.version}` }, config.logger)
      return { id: spec.id, version: spec.version, targetDir, installed: true, sha512: verifiedSha512 }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
    }
  } finally {
    await lock.release()
  }
}

/**
 * Provisions versioned browser binaries with cross-process locking, fail-closed SHA-512
 * verification, zip-slip/symlink protection, and atomic staging-to-target swaps.
 */
export class BinaryProvisioner {
  readonly #config: ResolvedProvisionerConfig

  constructor(options: ProvisionerOptions) {
    this.#config = resolveProvisionerConfig(options)
  }

  /** Ensures the specified binary artifact is installed and verified under `installRoot`. */
  ensureInstalled(spec: ProvisionArtifactSpec, options?: EnsureInstalledOptions): Promise<ProvisionResult> {
    return provisionArtifact(this.#config, spec, {
      signal: options?.signal,
      force: options?.force === true,
      requireExtensionManifest: false,
    })
  }
}

/**
 * Provisions browser extensions with fail-closed SHA-512 verification, zip-slip protection,
 * cross-process locking, atomic swaps, and optional `manifest.json` verification.
 */
export class ExtensionProvisioner {
  readonly #config: ResolvedProvisionerConfig

  constructor(options: ProvisionerOptions) {
    this.#config = resolveProvisionerConfig(options)
  }

  /** Ensures a single browser extension artifact is installed and verified. */
  ensureInstalled(spec: ProvisionArtifactSpec, options?: EnsureExtensionOptions): Promise<ProvisionResult> {
    return provisionArtifact(this.#config, spec, {
      signal: options?.signal,
      force: options?.force === true,
      requireExtensionManifest: options?.requireManifest !== false,
    })
  }

  /** Ensures all specified extension artifacts are installed, preserving input order. */
  ensureAll(
    specs: readonly ProvisionArtifactSpec[],
    options?: EnsureExtensionOptions,
  ): Promise<readonly ProvisionResult[]> {
    return Promise.all(specs.map((spec) => this.ensureInstalled(spec, options)))
  }
}
