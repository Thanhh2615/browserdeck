import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { BrowserDeckError } from '../errors.js'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIR_SIGNATURE = 0x02014b50
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const MAX_EOCD_COMMENT_LEN = 65_535
const EOCD_MIN_SIZE = 22
const CD_HEADER_MIN_SIZE = 46
const LOCAL_HEADER_MIN_SIZE = 30

const UNIX_FILE_TYPE_MASK = 0o170000
const UNIX_SYMLINK_MODE = 0o120000
const UNIX_REGULAR_FILE_MODE = 0o100000
const UNIX_DIRECTORY_MODE = 0o040000
const UNIX_PERMS_MASK = 0o777

const DEFAULT_MAX_FILES = 10_000
const DEFAULT_MAX_TOTAL_BYTES = 1_073_741_824
const DEFAULT_MAX_ENTRY_BYTES = 536_870_912

const CRC32_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let value = i
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[i] = value >>> 0
  }
  return table
})()

/** Safety bounds enforced while extracting a ZIP archive. */
export interface ExtractArchiveOptions {
  readonly maxFiles?: number | undefined
  readonly maxTotalBytes?: number | undefined
  readonly maxEntryBytes?: number | undefined
}

/** Summary of files and bytes written by `extractArchiveSafely`. */
export interface ExtractArchiveResult {
  readonly extractedFiles: readonly string[]
  readonly totalBytes: number
}

interface ValidatedZipEntry {
  readonly rawName: string
  readonly targetPath: string
  readonly isDirectory: boolean
  readonly compressionMethod: number
  readonly expectedCrc32: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly externalFileAttributes: number
  readonly dataOffset: number
}

interface ArchiveLimits {
  readonly maxFiles: number
  readonly maxTotalBytes: number
  readonly maxEntryBytes: number
}

function archiveErr(message: string, details?: Readonly<Record<string, unknown>>): BrowserDeckError {
  return new BrowserDeckError('ARCHIVE_SECURITY_ERROR', message, { phase: 'archive-extract', details })
}

function computeCrc32(data: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    crc = (CRC32_TABLE[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Parses an expected SHA-512 digest accepting 128-char hex or standard base64 (with optional
 * `sha512:` / `sha512-` prefix) and returns the raw 64-byte digest buffer.
 */
export function parseExpectedSha512Buffer(expectedHash: string): Buffer {
  const stripped = expectedHash.trim().replace(/^sha512[:-]/i, '').trim()
  if (stripped.length === 0) {
    throw new BrowserDeckError('INTEGRITY_CHECK_FAILED', 'Expected SHA-512 digest must not be empty', {
      phase: 'integrity-check',
    })
  }
  if (/^[0-9a-fA-F]{128}$/.test(stripped)) {
    return Buffer.from(stripped, 'hex')
  }
  if (/^[A-Za-z0-9+/]{86}(?:==)?$/.test(stripped)) {
    const decoded = Buffer.from(stripped, 'base64')
    if (decoded.length === 64 && decoded.toString('base64').replace(/=+$/, '') === stripped.replace(/=+$/, '')) {
      return decoded
    }
  }
  throw new BrowserDeckError('INTEGRITY_CHECK_FAILED', 'Invalid expected SHA-512 digest format', {
    phase: 'integrity-check',
  })
}

/**
 * Streams `filePath` through SHA-512 and compares against `expectedHash` (hex or base64)
 * using constant-time equality. Fails closed with `INTEGRITY_CHECK_FAILED` on any mismatch.
 */
export async function verifyFileSha512(filePath: string, expectedHash: string): Promise<string> {
  const expectedBuffer = parseExpectedSha512Buffer(expectedHash)
  const actualBuffer = await new Promise<Buffer>((resolveDigest, rejectDigest) => {
    const hash = createHash('sha512')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk: Buffer | string) => hash.update(chunk))
    stream.once('error', (error: Error) => {
      rejectDigest(
        BrowserDeckError.wrap(error, 'INTEGRITY_CHECK_FAILED', {
          phase: 'integrity-check',
          details: { filePath },
        }),
      )
    })
    stream.once('end', () => resolveDigest(hash.digest()))
  })

  if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
    throw new BrowserDeckError('INTEGRITY_CHECK_FAILED', 'SHA-512 integrity check failed', {
      phase: 'integrity-check',
      details: {
        filePath,
        expected: expectedBuffer.toString('hex'),
        actual: actualBuffer.toString('hex'),
      },
    })
  }
  return actualBuffer.toString('hex')
}

function findEocdOffset(archive: Buffer): number {
  if (archive.length < EOCD_MIN_SIZE) {
    throw archiveErr('Invalid ZIP archive: file smaller than EOCD record')
  }
  const minOffset = Math.max(0, archive.length - EOCD_MIN_SIZE - MAX_EOCD_COMMENT_LEN)
  for (let pos = archive.length - EOCD_MIN_SIZE; pos >= minOffset; pos -= 1) {
    if (archive.readUInt32LE(pos) === EOCD_SIGNATURE && pos + EOCD_MIN_SIZE + archive.readUInt16LE(pos + 20) === archive.length) {
      return pos
    }
  }
  throw archiveErr('Invalid ZIP archive: End of Central Directory not found')
}

function validateAndResolveEntryPath(
  rawName: string,
  resolvedRoot: string,
  isDirectory: boolean,
): string | null {
  if (rawName.length === 0 || rawName.includes('\0')) {
    throw archiveErr('ZIP entry contains empty path or null byte', { entry: rawName })
  }
  if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[a-zA-Z]:/.test(rawName)) {
    throw archiveErr('ZIP entry uses forbidden absolute or drive-prefixed path', { entry: rawName })
  }

  const cleanSegments: string[] = []
  for (const segment of rawName.split(/[\\/]/)) {
    if (segment === '..') {
      throw archiveErr('ZIP entry attempts directory traversal', { entry: rawName })
    }
    if (segment.length > 0 && segment !== '.') {
      cleanSegments.push(segment)
    }
  }

  if (cleanSegments.length === 0) {
    if (isDirectory) {
      return null
    }
    throw archiveErr('ZIP file entry resolves to empty path', { entry: rawName })
  }

  const targetPath = resolve(resolvedRoot, cleanSegments.join('/'))
  const rel = relative(resolvedRoot, targetPath)
  if (
    rel.length === 0 ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  ) {
    throw archiveErr('ZIP entry escapes extraction root directory', { entry: rawName })
  }
  return targetPath
}

function validateUnixMode(externalFileAttributes: number, entryIndex: number): number {
  const unixFileType = (externalFileAttributes >>> 16) & UNIX_FILE_TYPE_MASK
  if (unixFileType === UNIX_SYMLINK_MODE) {
    throw archiveErr('ZIP archive contains forbidden symlink entry', { entryIndex })
  }
  if (unixFileType !== 0 && unixFileType !== UNIX_REGULAR_FILE_MODE && unixFileType !== UNIX_DIRECTORY_MODE) {
    throw archiveErr('ZIP archive contains unsupported special file mode', { entryIndex, unixFileType })
  }
  return unixFileType
}

function resolveLocalDataOffset(
  archive: Buffer,
  localHeaderOffset: number,
  cdOffset: number,
  compressedSize: number,
  rawName: string,
): number {
  if (localHeaderOffset + LOCAL_HEADER_MIN_SIZE > cdOffset || archive.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE) {
    throw archiveErr('Invalid ZIP Local File Header', { entry: rawName })
  }
  const localNameLen = archive.readUInt16LE(localHeaderOffset + 26)
  const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28)
  const localNameEnd = localHeaderOffset + LOCAL_HEADER_MIN_SIZE + localNameLen
  const dataOffset = localNameEnd + localExtraLen
  if (dataOffset + compressedSize > cdOffset) {
    throw archiveErr('ZIP entry data extends past Central Directory', { entry: rawName })
  }
  const localName = archive.subarray(localHeaderOffset + LOCAL_HEADER_MIN_SIZE, localNameEnd).toString('utf8')
  if (localName !== rawName) {
    throw archiveErr('ZIP Local File Header name does not match Central Directory', { entry: rawName })
  }
  return dataOffset
}

function parseAndValidateEntries(
  archive: Buffer,
  resolvedRoot: string,
  limits: ArchiveLimits,
): readonly ValidatedZipEntry[] {
  const eocdOffset = findEocdOffset(archive)
  const diskNumber = archive.readUInt16LE(eocdOffset + 4)
  const cdDiskNumber = archive.readUInt16LE(eocdOffset + 6)
  const totalEntries = archive.readUInt16LE(eocdOffset + 10)
  const cdSize = archive.readUInt32LE(eocdOffset + 12)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)

  if (diskNumber !== 0 || cdDiskNumber !== 0) {
    throw archiveErr('Multi-disk ZIP archives are not supported')
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw archiveErr('ZIP64 archives exceed supported extraction bounds')
  }
  if (totalEntries > limits.maxFiles) {
    throw archiveErr('ZIP archive exceeds maximum allowed entry count', { totalEntries, maxFiles: limits.maxFiles })
  }
  const cdEnd = cdOffset + cdSize
  if (cdEnd > eocdOffset) {
    throw archiveErr('Invalid ZIP Central Directory bounds')
  }

  const entries: ValidatedZipEntry[] = []
  const seenFiles = new Set<string>()
  const seenDirs = new Set<string>()
  const impliedDirs = new Set<string>()
  const toKey = (filePath: string): string =>
    process.platform === 'win32' ? filePath.toLowerCase() : filePath
  const rootKey = toKey(resolvedRoot)
  let declaredTotalBytes = 0
  let offset = cdOffset

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (offset + CD_HEADER_MIN_SIZE > cdEnd || archive.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
      throw archiveErr('Corrupt ZIP Central Directory header', { entryIndex: idx })
    }

    const generalFlag = archive.readUInt16LE(offset + 8)
    const compressionMethod = archive.readUInt16LE(offset + 10)
    const expectedCrc32 = archive.readUInt32LE(offset + 16)
    const compressedSize = archive.readUInt32LE(offset + 20)
    const uncompressedSize = archive.readUInt32LE(offset + 24)
    const fileNameLen = archive.readUInt16LE(offset + 28)
    const extraLen = archive.readUInt16LE(offset + 30)
    const commentLen = archive.readUInt16LE(offset + 32)
    const externalFileAttributes = archive.readUInt32LE(offset + 38)
    const localHeaderOffset = archive.readUInt32LE(offset + 42)
    const nextOffset = offset + CD_HEADER_MIN_SIZE + fileNameLen + extraLen + commentLen

    if (nextOffset > cdEnd) {
      throw archiveErr('ZIP Central Directory entry overflows directory size', { entryIndex: idx })
    }
    if ((generalFlag & 0x0001) !== 0) {
      throw archiveErr('Encrypted ZIP entries are not supported', { entryIndex: idx })
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw archiveErr('Unsupported ZIP compression method', { compressionMethod })
    }

    const unixFileType = validateUnixMode(externalFileAttributes, idx)
    const rawName = archive.subarray(offset + CD_HEADER_MIN_SIZE, offset + CD_HEADER_MIN_SIZE + fileNameLen).toString('utf8')
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\') || unixFileType === UNIX_DIRECTORY_MODE
    const targetPath = validateAndResolveEntryPath(rawName, resolvedRoot, isDirectory)

    if (uncompressedSize > limits.maxEntryBytes) {
      throw archiveErr('ZIP entry exceeds maxEntryBytes limit', { entry: rawName, uncompressedSize })
    }
    declaredTotalBytes += uncompressedSize
    if (declaredTotalBytes > limits.maxTotalBytes) {
      throw archiveErr('ZIP archive exceeds maxTotalBytes limit', { declaredTotalBytes })
    }

    const dataOffset = resolveLocalDataOffset(archive, localHeaderOffset, cdOffset, compressedSize, rawName)
    if (targetPath !== null) {
      let ancestor = dirname(targetPath)
      while (toKey(ancestor) !== rootKey && ancestor !== dirname(ancestor)) {
        const ancestorKey = toKey(ancestor)
        if (seenFiles.has(ancestorKey)) {
          throw archiveErr('ZIP entry conflicts with an existing file ancestor', { entry: rawName })
        }
        impliedDirs.add(ancestorKey)
        ancestor = dirname(ancestor)
      }

      const key = toKey(targetPath)
      if (isDirectory) {
        if (seenFiles.has(key)) {
          throw archiveErr('Conflicting file and directory ZIP entries', { entry: rawName })
        }
        seenDirs.add(key)
      } else {
        if (seenFiles.has(key)) {
          throw archiveErr('Duplicate file entry in ZIP archive', { entry: rawName })
        }
        if (seenDirs.has(key) || impliedDirs.has(key)) {
          throw archiveErr('Conflicting file and directory ZIP entries', { entry: rawName })
        }
        seenFiles.add(key)
      }
      entries.push({
        rawName,
        targetPath,
        isDirectory,
        compressionMethod,
        expectedCrc32,
        compressedSize,
        uncompressedSize,
        externalFileAttributes,
        dataOffset,
      })
    }
    offset = nextOffset
  }

  return entries
}

function decodeEntryPayload(archive: Buffer, entry: ValidatedZipEntry, maxAllowedBytes: number): Buffer {
  const compressed = archive.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize)
  let output: Buffer
  if (entry.compressionMethod === 0) {
    if (compressed.length !== entry.uncompressedSize || compressed.length > maxAllowedBytes) {
      throw archiveErr('Stored ZIP entry size mismatch or exceeds limit', { entry: entry.rawName })
    }
    output = compressed
  } else {
    try {
      output = inflateRawSync(compressed, { maxOutputLength: Math.max(1, maxAllowedBytes) })
    } catch (error: unknown) {
      throw BrowserDeckError.wrap(error, 'ARCHIVE_SECURITY_ERROR', {
        phase: 'archive-extract',
        details: { entry: entry.rawName },
      })
    }
    if (output.length > maxAllowedBytes) {
      throw archiveErr('Inflated ZIP entry exceeds extraction byte limit', {
        entry: entry.rawName,
        actual: output.length,
        maxAllowedBytes,
      })
    }
  }

  if (output.length !== entry.uncompressedSize) {
    throw archiveErr('Inflated ZIP entry size does not match header', {
      entry: entry.rawName,
      expected: entry.uncompressedSize,
      actual: output.length,
    })
  }
  if (computeCrc32(output) !== entry.expectedCrc32) {
    throw archiveErr('ZIP entry CRC-32 verification failed', { entry: entry.rawName })
  }
  return output
}

/**
 * Extracts a ZIP archive into `targetDir` after running a strict pre-flight pass over all
 * Central Directory and Local File Headers (blocking zip-slip, symlinks, and zip bombs
 * before writing a single byte).
 */
export async function extractArchiveSafely(
  archivePath: string,
  targetDir: string,
  options?: ExtractArchiveOptions,
): Promise<ExtractArchiveResult> {
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES

  if (
    !Number.isFinite(maxFiles) ||
    maxFiles < 1 ||
    !Number.isFinite(maxTotalBytes) ||
    maxTotalBytes < 1 ||
    !Number.isFinite(maxEntryBytes) ||
    maxEntryBytes < 1
  ) {
    throw new BrowserDeckError('INVALID_CONFIG', 'Archive extraction limits must be positive numbers', {
      phase: 'archive-extract',
    })
  }

  let archive: Buffer
  try {
    archive = await readFile(archivePath)
  } catch (error: unknown) {
    throw BrowserDeckError.wrap(error, 'ARCHIVE_SECURITY_ERROR', {
      phase: 'archive-extract',
      details: { archivePath },
    })
  }

  const resolvedRoot = resolve(targetDir)
  const entries = parseAndValidateEntries(archive, resolvedRoot, {
    maxFiles,
    maxTotalBytes,
    maxEntryBytes,
  })

  const extractedFiles: string[] = []
  let totalBytes = 0

  try {
    await mkdir(resolvedRoot, { recursive: true })
    for (const entry of entries) {
      if (entry.isDirectory) {
        await mkdir(entry.targetPath, { recursive: true })
        continue
      }

      const entryBudget = Math.min(maxEntryBytes, maxTotalBytes - totalBytes)
      const payload = decodeEntryPayload(archive, entry, entryBudget)
      totalBytes += payload.length

      await mkdir(dirname(entry.targetPath), { recursive: true })
      await writeFile(entry.targetPath, payload)

      if (process.platform !== 'win32') {
        const unixPerms = (entry.externalFileAttributes >>> 16) & UNIX_PERMS_MASK
        if ((unixPerms & 0o111) !== 0) {
          await chmod(entry.targetPath, unixPerms)
        }
      }
      extractedFiles.push(entry.targetPath)
    }
  } catch (error: unknown) {
    throw BrowserDeckError.wrap(error, 'ARCHIVE_SECURITY_ERROR', {
      phase: 'archive-extract',
      details: { archivePath, targetDir },
    })
  }

  return { extractedFiles, totalBytes }
}
