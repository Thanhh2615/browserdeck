import type { Locator, Page } from 'playwright-core'
import { uploadFilesViaCdp } from './cdp-upload.js'
import { ActionExecutionTracker } from './tracker.js'

/** Click options for `CompatPageActions.click`. */
export interface CompatClickOptions {
  readonly button?: 'left' | 'right' | 'middle' | undefined
  readonly clickCount?: number | undefined
  readonly delay?: number | undefined
  readonly force?: boolean | undefined
  readonly timeout?: number | undefined
}

/** Fill options for `CompatPageActions.fill`. */
export interface CompatFillOptions {
  readonly force?: boolean | undefined
  readonly timeout?: number | undefined
}

/** Typing options for `CompatPageActions.type`. */
export interface CompatTypeOptions {
  readonly delay?: number | undefined
  readonly timeout?: number | undefined
}

/** Navigation options for `CompatPageActions.navigate`. */
export interface CompatNavigateOptions {
  readonly timeout?: number | undefined
  readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined
  readonly referer?: string | undefined
}

/** Key press options for `CompatPageActions.press`. */
export interface CompatPressOptions {
  readonly delay?: number | undefined
  readonly timeout?: number | undefined
}

/** File upload options for `CompatPageActions.uploadFiles`. */
export interface CompatUploadOptions {
  readonly validateFiles?: boolean | undefined
}

function buildClickOptions(options?: CompatClickOptions): Parameters<Locator['click']>[0] {
  if (options === undefined) {
    return undefined
  }
  const result: NonNullable<Parameters<Locator['click']>[0]> = {}
  if (options.button !== undefined) {
    result.button = options.button
  }
  if (options.clickCount !== undefined) {
    result.clickCount = options.clickCount
  }
  if (options.delay !== undefined) {
    result.delay = options.delay
  }
  if (options.force !== undefined) {
    result.force = options.force
  }
  if (options.timeout !== undefined) {
    result.timeout = options.timeout
  }
  return result
}

function buildFillOptions(options?: CompatFillOptions): Parameters<Locator['fill']>[1] {
  if (options === undefined) {
    return undefined
  }
  const result: NonNullable<Parameters<Locator['fill']>[1]> = {}
  if (options.force !== undefined) {
    result.force = options.force
  }
  if (options.timeout !== undefined) {
    result.timeout = options.timeout
  }
  return result
}

function buildDelayTimeoutOptions(
  options?: CompatTypeOptions | CompatPressOptions,
): { delay?: number; timeout?: number } | undefined {
  if (options === undefined) {
    return undefined
  }
  const result: { delay?: number; timeout?: number } = {}
  if (options.delay !== undefined) {
    result.delay = options.delay
  }
  if (options.timeout !== undefined) {
    result.timeout = options.timeout
  }
  return result
}

function buildNavigateOptions(options?: CompatNavigateOptions): Parameters<Page['goto']>[1] {
  if (options === undefined) {
    return undefined
  }
  const result: NonNullable<Parameters<Page['goto']>[1]> = {}
  if (options.timeout !== undefined) {
    result.timeout = options.timeout
  }
  if (options.waitUntil !== undefined) {
    result.waitUntil = options.waitUntil
  }
  if (options.referer !== undefined) {
    result.referer = options.referer
  }
  return result
}

/**
 * Concise compatibility facade for common page actions backed strictly by native
 * Playwright locators, CDP file upload, and shared `ActionExecutionTracker` monitoring.
 */
export class CompatPageActions {
  readonly #page: Page
  readonly #tracker: ActionExecutionTracker

  constructor(page: Page, tracker?: ActionExecutionTracker) {
    this.#page = page
    this.#tracker = tracker ?? ActionExecutionTracker.forPage(page)
  }

  async click(selector: string, options?: CompatClickOptions): Promise<void> {
    const pwOpts = buildClickOptions(options)
    await this.#tracker.track(
      'compat.click',
      () => {
        const loc = this.#page.locator(selector)
        return pwOpts !== undefined ? loc.click(pwOpts) : loc.click()
      },
      { target: selector },
    )
  }

  async fill(selector: string, value: string, options?: CompatFillOptions): Promise<void> {
    const pwOpts = buildFillOptions(options)
    await this.#tracker.track(
      'compat.fill',
      () => {
        const loc = this.#page.locator(selector)
        return pwOpts !== undefined ? loc.fill(value, pwOpts) : loc.fill(value)
      },
      { target: selector },
    )
  }

  async type(selector: string, text: string, options?: CompatTypeOptions): Promise<void> {
    const pwOpts = buildDelayTimeoutOptions(options)
    await this.#tracker.track(
      'compat.type',
      () => {
        const loc = this.#page.locator(selector)
        return pwOpts !== undefined
          ? loc.pressSequentially(text, pwOpts)
          : loc.pressSequentially(text)
      },
      { target: selector },
    )
  }

  async navigate(url: string, options?: CompatNavigateOptions): Promise<void> {
    const pwOpts = buildNavigateOptions(options)
    await this.#tracker.track(
      'compat.navigate',
      async () => {
        await (pwOpts !== undefined ? this.#page.goto(url, pwOpts) : this.#page.goto(url))
      },
      { target: url },
    )
  }

  async waitForVisible(selector: string, timeoutMs?: number): Promise<void> {
    const waitOpts: NonNullable<Parameters<Locator['waitFor']>[0]> = { state: 'visible' }
    if (timeoutMs !== undefined) {
      waitOpts.timeout = timeoutMs
    }
    await this.#tracker.track(
      'compat.waitForVisible',
      () => this.#page.locator(selector).waitFor(waitOpts),
      { target: selector },
    )
  }

  async getText(selector: string): Promise<string | null> {
    return this.#tracker.track(
      'compat.getText',
      () => this.#page.locator(selector).textContent(),
      { target: selector },
    )
  }

  async exists(selector: string): Promise<boolean> {
    return this.#tracker.track(
      'compat.exists',
      async () => (await this.#page.locator(selector).count()) > 0,
      { target: selector },
    )
  }

  async uploadFiles(
    selector: string,
    filePaths: readonly string[],
    options?: CompatUploadOptions,
  ): Promise<void> {
    await uploadFilesViaCdp(this.#page, selector, filePaths, {
      validateFiles: options?.validateFiles,
      tracker: this.#tracker,
    })
  }

  async press(selector: string, key: string, options?: CompatPressOptions): Promise<void> {
    const pwOpts = buildDelayTimeoutOptions(options)
    await this.#tracker.track(
      'compat.press',
      () => {
        const loc = this.#page.locator(selector)
        return pwOpts !== undefined ? loc.press(key, pwOpts) : loc.press(key)
      },
      { target: selector, metadata: { key } },
    )
  }
}
