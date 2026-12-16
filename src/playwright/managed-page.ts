import type { Page } from 'playwright-core'
import { uploadFilesViaCdp } from './cdp-upload.js'
import { CompatPageActions } from './compat-actions.js'
import { SmartActions } from './smart-actions.js'
import { ActionExecutionTracker } from './tracker.js'

/** SDK extensions exposed on a `ManagedPage` proxy alongside native Playwright `Page` methods. */
export interface ManagedPageExtensions {
  readonly smartActions: SmartActions
  readonly actionMonitor: ActionExecutionTracker
  readonly compatActions: CompatPageActions
  readonly cdpUpload: (selector: string, filePaths: readonly string[]) => Promise<void>
  readonly dispose: () => void
}

/** Playwright `Page` augmented with BrowserDeck smart/compat actions, monitoring, and CDP upload. */
export type ManagedPage = Page & ManagedPageExtensions

const EXTENSION_KEYS: ReadonlySet<string | symbol> = new Set([
  'smartActions',
  'actionMonitor',
  'compatActions',
  'cdpUpload',
  'dispose',
])

const managedPageCache = new WeakMap<Page, ManagedPage>()

/**
 * Wraps a Playwright `Page` in a cached `Proxy` that preserves native method `this` binding
 * while exposing `smartActions`, `actionMonitor`, `compatActions`, `cdpUpload`, and `dispose`.
 */
export function createManagedPage(page: Page): ManagedPage {
  const existing = managedPageCache.get(page)
  if (existing !== undefined) {
    return existing
  }

  const actionMonitor = ActionExecutionTracker.forPage(page)
  const smartActions = new SmartActions(page, actionMonitor)
  const compatActions = new CompatPageActions(page, actionMonitor)
  const cdpUpload = (selector: string, filePaths: readonly string[]): Promise<void> =>
    uploadFilesViaCdp(page, selector, filePaths, { tracker: actionMonitor })

  const extensions: ManagedPageExtensions = {
    smartActions,
    actionMonitor,
    compatActions,
    cdpUpload,
    dispose: (): void => {
      managedPageCache.delete(page)
      managedPageCache.delete(managedPage)
      actionMonitor.dispose()
    },
  }

  const managedPage = new Proxy(page, {
    get(target: Page, prop: string | symbol): unknown {
      if (prop === 'smartActions') {
        return extensions.smartActions
      }
      if (prop === 'actionMonitor') {
        return extensions.actionMonitor
      }
      if (prop === 'compatActions') {
        return extensions.compatActions
      }
      if (prop === 'cdpUpload') {
        return extensions.cdpUpload
      }
      if (prop === 'dispose') {
        return extensions.dispose
      }

      const value: unknown = Reflect.get(target, prop, target)
      if (typeof value === 'function') {
        return (value as (...args: unknown[]) => unknown).bind(target)
      }
      return value
    },
    has(target: Page, prop: string | symbol): boolean {
      if (EXTENSION_KEYS.has(prop)) {
        return true
      }
      return Reflect.has(target, prop)
    },
  }) as ManagedPage

  managedPageCache.set(page, managedPage)
  managedPageCache.set(managedPage, managedPage)
  return managedPage
}
