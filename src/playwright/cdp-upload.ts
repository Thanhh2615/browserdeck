import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Page } from 'playwright-core'
import { BrowserDeckError } from '../errors.js'
import { unwrapRawPage } from './tracker.js'
import type { ActionExecutionTracker } from './tracker.js'

/** Structured option payload for CDP file uploads. */
export interface CdpUploadOptions {
  readonly selector: string
  readonly filePaths: readonly string[]
  readonly validateFiles?: boolean | undefined
  readonly tracker?: ActionExecutionTracker | undefined
}

/** Optional behavior flags for `uploadFilesViaCdp`. */
export interface UploadFilesViaCdpOptions {
  readonly validateFiles?: boolean | undefined
  readonly tracker?: ActionExecutionTracker | undefined
}

async function assertReadableFile(resolvedPath: string): Promise<void> {
  try {
    const fileStats = await stat(resolvedPath)
    if (!fileStats.isFile()) {
      throw new BrowserDeckError(
        'INVALID_CONFIG',
        `Upload path is not a regular file: ${resolvedPath}`,
        { phase: 'cdp-upload', details: { filePath: resolvedPath } },
      )
    }
    await access(resolvedPath, fsConstants.R_OK)
  } catch (error: unknown) {
    if (error instanceof BrowserDeckError) {
      throw error
    }
    throw new BrowserDeckError(
      'INVALID_CONFIG',
      `Upload file does not exist or is not readable: ${resolvedPath}`,
      { phase: 'cdp-upload', details: { filePath: resolvedPath }, cause: error },
    )
  }
}

function normalizeAndResolveFilePaths(filePaths: readonly string[]): string[] {
  if (filePaths.length === 0) {
    throw new BrowserDeckError('INVALID_CONFIG', 'filePaths must contain at least one file path', {
      phase: 'cdp-upload',
    })
  }
  const resolved: string[] = []
  for (const rawPath of filePaths) {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      throw new BrowserDeckError('INVALID_CONFIG', 'Every file path must be a non-empty string', {
        phase: 'cdp-upload',
      })
    }
    resolved.push(path.resolve(rawPath))
  }
  return resolved
}

/**
 * Uploads one or more local files directly via CDP `DOM.setFileInputFiles`,
 * bypassing Playwright's 50MB WebSocket payload limit when attached over CDP.
 * Always detaches the created CDP session inside `finally`.
 */
export async function uploadFilesViaCdp(
  page: Page,
  selector: string,
  filePaths: readonly string[],
  options?: UploadFilesViaCdpOptions,
): Promise<void> {
  if (typeof selector !== 'string' || selector.trim().length === 0) {
    throw new BrowserDeckError('INVALID_CONFIG', 'selector must be a non-empty string', {
      phase: 'cdp-upload',
    })
  }

  const resolvedPaths = normalizeAndResolveFilePaths(filePaths)
  const shouldValidate = options?.validateFiles !== false

  const executeUpload = async (): Promise<void> => {
    if (shouldValidate) {
      for (const resolvedPath of resolvedPaths) {
        await assertReadableFile(resolvedPath)
      }
    }

    const rawPage = unwrapRawPage(page)
    const cdpSession = await rawPage.context().newCDPSession(rawPage)
    try {
      const { root } = await cdpSession.send('DOM.getDocument')
      const { nodeId } = await cdpSession.send('DOM.querySelector', {
        nodeId: root.nodeId,
        selector,
      })
      if (nodeId <= 0) {
        throw new BrowserDeckError(
          'ACTION_FAILED',
          `File input element not found for selector "${selector}"`,
          { phase: 'cdp-upload', details: { selector } },
        )
      }
      await cdpSession.send('DOM.setFileInputFiles', {
        nodeId,
        files: resolvedPaths,
      })
    } catch (error: unknown) {
      throw BrowserDeckError.wrap(error, 'ACTION_FAILED', {
        phase: 'cdp-upload',
        details: { selector },
      })
    } finally {
      await cdpSession.detach().catch(() => undefined)
    }
  }

  if (options?.tracker !== undefined) {
    await options.tracker.track('cdpUpload', executeUpload, {
      target: selector,
      metadata: { fileCount: resolvedPaths.length },
    })
    return
  }

  await executeUpload()
}
