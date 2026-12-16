import type { ElementHandle, Locator, Page } from 'playwright-core'
import { BrowserDeckError } from '../errors.js'
import { uploadFilesViaCdp } from './cdp-upload.js'
import { ActionExecutionTracker } from './tracker.js'

/** Typed predicate evaluated in-page against a candidate target node. */
export type SmartFilterFn<TArg = unknown> = (
  target: unknown,
  arg?: TArg,
) => boolean | Promise<boolean>

/** Filter options supported by `SmartLocator.filter`. */
export interface SmartLocatorFilterOptions {
  readonly hasText?: string | RegExp | undefined
  readonly hasNotText?: string | RegExp | undefined
  readonly has?: Locator | SmartLocator | string | undefined
  readonly hasNot?: Locator | SmartLocator | string | undefined
  readonly fn?: SmartFilterFn | undefined
}

/** Options accepted by `SmartLocator.click`. */
export interface SmartClickOptions {
  readonly button?: 'left' | 'right' | 'middle' | undefined
  readonly clickCount?: number | undefined
  readonly delay?: number | undefined
  readonly force?: boolean | undefined
  readonly timeout?: number | undefined
}

/** Options accepted by `SmartLocator.fill`. */
export interface SmartFillOptions {
  readonly force?: boolean | undefined
  readonly timeout?: number | undefined
}

/** Options accepted by `SmartLocator.type`. */
export interface SmartTypeOptions {
  readonly delay?: number | undefined
  readonly timeout?: number | undefined
}

/** Options accepted by `SmartLocator.waitFor` and `SmartActions.waitForSelector`. */
export interface SmartWaitForOptions {
  readonly state?: 'attached' | 'detached' | 'visible' | 'hidden' | undefined
  readonly timeout?: number | undefined
}

/** Options accepted by `SmartActions.goto`. */
export interface SmartGotoOptions {
  readonly timeout?: number | undefined
  readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined
  readonly referer?: string | undefined
}

/** Options accepted by `SmartActions.uploadFiles`. */
export interface SmartUploadOptions {
  readonly validateFiles?: boolean | undefined
}

type HandleSelection =
  | { readonly kind: 'first' }
  | { readonly kind: 'last' }
  | { readonly kind: 'nth'; readonly index: number }

type DefinedProps<T extends object> = {
  [K in keyof T]?: Exclude<T[K], undefined>
}

type AriaRole = Parameters<Page['getByRole']>[0]
type GetByRoleOptions = Parameters<Page['getByRole']>[1]
type GetByTextOptions = Parameters<Page['getByText']>[1]
type GetByLabelOptions = Parameters<Page['getByLabel']>[1]
type GetByPlaceholderOptions = Parameters<Page['getByPlaceholder']>[1]

function compactOptions<T extends object>(options: T | undefined): DefinedProps<T> | undefined {
  if (options === undefined) {
    return undefined
  }
  const compact: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) {
      compact[key] = value
    }
  }
  return compact as DefinedProps<T>
}

function assertTypedFunction(fn: unknown, methodName: string, target?: string): void {
  if (typeof fn !== 'function') {
    throw new BrowserDeckError(
      'INVALID_CONFIG',
      `${methodName} requires a typed JavaScript function; string expressions are not allowed`,
      {
        phase: 'smart-evaluate',
        details: target !== undefined ? { target } : undefined,
      },
    )
  }
}

/**
 * Immutable Playwright `Locator` wrapper with typed JS `fnFilters`, guaranteed
 * `ElementHandle` disposal in `finally`, and automatic action tracking.
 */
export class SmartLocator {
  readonly #page: Page
  readonly #locator: Locator
  readonly #label: string
  readonly #fnFilters: readonly SmartFilterFn[]
  readonly #tracker: ActionExecutionTracker
  readonly #selection: HandleSelection

  constructor(
    page: Page,
    locator: Locator,
    label: string,
    fnFilters: readonly SmartFilterFn[] = [],
    tracker?: ActionExecutionTracker,
    selection: HandleSelection = { kind: 'first' },
  ) {
    this.#page = page
    this.#locator = locator
    this.#label = label
    this.#fnFilters = Object.freeze([...fnFilters])
    this.#tracker = tracker ?? ActionExecutionTracker.forPage(page)
    this.#selection = selection
  }

  /** Immutable list of typed JS filter predicates carried by this locator. */
  get fnFilters(): readonly SmartFilterFn[] {
    return this.#fnFilters
  }

  /** Scopes a child selector while preserving composed `fnFilters` without mutating the parent. */
  locator(selector: string): SmartLocator {
    return this.#clone(
      this.#locator.locator(selector),
      `${this.#label}.locator(${selector})`,
      this.#fnFilters,
      { kind: 'first' },
    )
  }

  /** Composes native Playwright filters and/or typed JS predicates into a new `SmartLocator`. */
  filter(optionsOrFn: SmartLocatorFilterOptions | SmartFilterFn): SmartLocator {
    const options: SmartLocatorFilterOptions =
      typeof optionsOrFn === 'function' ? { fn: optionsOrFn } : optionsOrFn

    if (options.fn !== undefined) {
      assertTypedFunction(options.fn, 'SmartLocator.filter', this.#label)
    }

    const nativeOptions: NonNullable<Parameters<Locator['filter']>[0]> = {}
    if (options.hasText !== undefined) {
      nativeOptions.hasText = options.hasText
    }
    if (options.hasNotText !== undefined) {
      nativeOptions.hasNotText = options.hasNotText
    }
    if (options.has !== undefined) {
      nativeOptions.has = this.#resolveLocatorInput(options.has)
    }
    if (options.hasNot !== undefined) {
      nativeOptions.hasNot = this.#resolveLocatorInput(options.hasNot)
    }

    const nextBase =
      Object.keys(nativeOptions).length > 0
        ? this.#locator.filter(nativeOptions)
        : this.#locator
    const nextFilters =
      options.fn !== undefined ? [...this.#fnFilters, options.fn] : this.#fnFilters

    return this.#clone(nextBase, `${this.#label}.filter()`, nextFilters, this.#selection)
  }

  /** Selects the first matching candidate while preserving `fnFilters`. */
  first(): SmartLocator {
    const nextBase = this.#fnFilters.length === 0 ? this.#locator.first() : this.#locator
    return this.#clone(nextBase, `${this.#label}.first()`, this.#fnFilters, { kind: 'first' })
  }

  /** Selects the last matching candidate while preserving `fnFilters`. */
  last(): SmartLocator {
    const nextBase = this.#fnFilters.length === 0 ? this.#locator.last() : this.#locator
    return this.#clone(nextBase, `${this.#label}.last()`, this.#fnFilters, { kind: 'last' })
  }

  /** Selects the zero-based `index`-th matching candidate while preserving `fnFilters`. */
  nth(index: number): SmartLocator {
    const nextBase = this.#fnFilters.length === 0 ? this.#locator.nth(index) : this.#locator
    const nextSelection: HandleSelection =
      this.#fnFilters.length === 0 ? { kind: 'first' } : { kind: 'nth', index }
    return this.#clone(nextBase, `${this.#label}.nth(${index})`, this.#fnFilters, nextSelection)
  }

  async click(options?: SmartClickOptions): Promise<void> {
    const pwOpts = compactOptions(options)
    await this.#dispatch(
      'smart.click',
      (loc) => (pwOpts !== undefined ? loc.click(pwOpts) : loc.click()),
      (handle) => (pwOpts !== undefined ? handle.click(pwOpts) : handle.click()),
    )
  }

  async fill(value: string, options?: SmartFillOptions): Promise<void> {
    const pwOpts = compactOptions(options)
    await this.#dispatch(
      'smart.fill',
      (loc) => (pwOpts !== undefined ? loc.fill(value, pwOpts) : loc.fill(value)),
      (handle) => (pwOpts !== undefined ? handle.fill(value, pwOpts) : handle.fill(value)),
    )
  }

  async type(text: string, options?: SmartTypeOptions): Promise<void> {
    const pwOpts = compactOptions(options)
    await this.#dispatch(
      'smart.type',
      (loc) => (pwOpts !== undefined ? loc.pressSequentially(text, pwOpts) : loc.pressSequentially(text)),
      (handle) => (pwOpts !== undefined ? handle.type(text, pwOpts) : handle.type(text)),
    )
  }

  async textContent(): Promise<string | null> {
    return this.#dispatch(
      'smart.textContent',
      (loc) => loc.textContent(),
      (handle) => handle.textContent(),
    )
  }

  async getAttribute(name: string): Promise<string | null> {
    return this.#dispatch(
      'smart.getAttribute',
      (loc) => loc.getAttribute(name),
      (handle) => handle.getAttribute(name),
    )
  }

  async isVisible(): Promise<boolean> {
    return this.#track('smart.isVisible', async () => {
      if (this.#fnFilters.length === 0) {
        return this.#locator.isVisible()
      }
      const handles = await this.#locator.elementHandles()
      try {
        const matched = await this.#pickMatchingHandle(handles)
        return matched !== undefined ? await matched.handle.isVisible() : false
      } finally {
        await Promise.allSettled(handles.map((handle) => handle.dispose()))
      }
    })
  }

  async count(): Promise<number> {
    return this.#track('smart.count', async () => {
      if (this.#fnFilters.length === 0) {
        return this.#locator.count()
      }
      const handles = await this.#locator.elementHandles()
      try {
        let matchedCount = 0
        for (const handle of handles) {
          if (await this.#matchesAllFilters(handle)) {
            matchedCount += 1
          }
        }
        return matchedCount
      } finally {
        await Promise.allSettled(handles.map((handle) => handle.dispose()))
      }
    })
  }

  async waitFor(options?: SmartWaitForOptions): Promise<void> {
    const pwOpts = compactOptions(options)
    await this.#track('smart.waitFor', async () => {
      if (this.#fnFilters.length === 0) {
        await (pwOpts !== undefined ? this.#locator.waitFor(pwOpts) : this.#locator.waitFor())
        return
      }
      const state = options?.state ?? 'visible'
      const handles = await this.#locator.elementHandles()
      try {
        const matched = await this.#pickMatchingHandle(handles)
        if (matched === undefined) {
          if (state === 'detached' || state === 'hidden') return
          throw new BrowserDeckError(
            'ACTION_FAILED',
            `No candidate matched SmartLocator filters for "${this.#label}"`,
            { phase: 'smart-locator', details: { target: this.#label } },
          )
        }
        if (state === 'attached') return
        if (state === 'detached') {
          const nthLocator = this.#locator.nth(matched.index)
          await (pwOpts !== undefined ? nthLocator.waitFor(pwOpts) : nthLocator.waitFor())
          return
        }
        const stateOpts = options?.timeout !== undefined ? { timeout: options.timeout } : undefined
        await (stateOpts !== undefined
          ? matched.handle.waitForElementState(state, stateOpts)
          : matched.handle.waitForElementState(state))
      } finally {
        await Promise.allSettled(handles.map((handle) => handle.dispose()))
      }
    })
  }

  /** Evaluates a typed JavaScript function against the resolved node (never accepts strings). */
  async evaluate<TResult, TArg = undefined>(
    fn: (el: unknown, arg: TArg) => TResult | Promise<TResult>,
    arg?: TArg,
  ): Promise<TResult> {
    assertTypedFunction(fn, 'SmartLocator.evaluate', this.#label)
    const typedFn = fn as (el: unknown, arg: unknown) => TResult | Promise<TResult>
    return this.#dispatch(
      'smart.evaluate',
      (loc) => loc.evaluate<TResult, unknown>(typedFn, arg),
      (handle) => handle.evaluate<TResult, unknown>(typedFn, arg),
    )
  }

  #dispatch<T>(
    actionName: string,
    onLocator: (locator: Locator) => Promise<T>,
    onHandle: (handle: ElementHandle, matchedIndex: number) => Promise<T>,
  ): Promise<T> {
    return this.#track(actionName, () =>
      this.#fnFilters.length === 0 ? onLocator(this.#locator) : this.#withMatchedHandle(onHandle),
    )
  }

  #clone(
    locator: Locator,
    label: string,
    fnFilters: readonly SmartFilterFn[],
    selection: HandleSelection,
  ): SmartLocator {
    return new SmartLocator(this.#page, locator, label, fnFilters, this.#tracker, selection)
  }

  #resolveLocatorInput(input: Locator | SmartLocator | string): Locator {
    if (typeof input === 'string') {
      return this.#page.locator(input)
    }
    return input instanceof SmartLocator ? input.#locator : input
  }

  #track<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return this.#tracker.track(name, fn, { target: this.#label })
  }

  async #matchesAllFilters(handle: ElementHandle): Promise<boolean> {
    for (const filterFn of this.#fnFilters) {
      const matched = await handle.evaluate<boolean, undefined>(
        filterFn as (el: unknown, arg: undefined) => boolean | Promise<boolean>,
        undefined,
      )
      if (!matched) {
        return false
      }
    }
    return true
  }

  async #pickMatchingHandle(
    handles: readonly ElementHandle[],
  ): Promise<{ readonly handle: ElementHandle; readonly index: number } | undefined> {
    const matchedEntries: Array<{ readonly handle: ElementHandle; readonly index: number }> = []
    for (let i = 0; i < handles.length; i += 1) {
      const candidate = handles[i]
      if (candidate !== undefined && (await this.#matchesAllFilters(candidate))) {
        if (this.#selection.kind === 'first') {
          return { handle: candidate, index: i }
        }
        matchedEntries.push({ handle: candidate, index: i })
      }
    }

    if (this.#selection.kind === 'last') {
      return matchedEntries[matchedEntries.length - 1]
    }
    if (
      this.#selection.kind === 'nth' &&
      Number.isInteger(this.#selection.index) &&
      this.#selection.index >= 0
    ) {
      return matchedEntries[this.#selection.index]
    }
    return undefined
  }

  async #withMatchedHandle<T>(
    action: (handle: ElementHandle, matchedIndex: number) => Promise<T>,
  ): Promise<T> {
    const handles = await this.#locator.elementHandles()
    try {
      const matched = await this.#pickMatchingHandle(handles)
      if (matched === undefined) {
        throw new BrowserDeckError(
          'ACTION_FAILED',
          `No candidate matched SmartLocator filters for "${this.#label}"`,
          { phase: 'smart-locator', details: { target: this.#label } },
        )
      }
      return await action(matched.handle, matched.index)
    } finally {
      await Promise.allSettled(handles.map((handle) => handle.dispose()))
    }
  }
}

/**
 * Page-scoped typed automation facade backed strictly by native Playwright APIs,
 * zero dynamic code evaluation, and shared `ActionExecutionTracker` telemetry.
 */
export class SmartActions {
  readonly #page: Page
  readonly #tracker: ActionExecutionTracker

  constructor(page: Page, tracker?: ActionExecutionTracker) {
    this.#page = page
    this.#tracker = tracker ?? ActionExecutionTracker.forPage(page)
  }

  locator(selector: string): SmartLocator {
    return new SmartLocator(this.#page, this.#page.locator(selector), selector, [], this.#tracker)
  }

  getByRole(role: AriaRole, options?: GetByRoleOptions): SmartLocator {
    const loc =
      options !== undefined ? this.#page.getByRole(role, options) : this.#page.getByRole(role)
    return new SmartLocator(this.#page, loc, `getByRole(${role})`, [], this.#tracker)
  }

  getByText(text: string | RegExp, options?: GetByTextOptions): SmartLocator {
    const loc =
      options !== undefined ? this.#page.getByText(text, options) : this.#page.getByText(text)
    return new SmartLocator(this.#page, loc, `getByText(${String(text)})`, [], this.#tracker)
  }

  getByLabel(text: string | RegExp, options?: GetByLabelOptions): SmartLocator {
    const loc =
      options !== undefined ? this.#page.getByLabel(text, options) : this.#page.getByLabel(text)
    return new SmartLocator(this.#page, loc, `getByLabel(${String(text)})`, [], this.#tracker)
  }

  getByPlaceholder(text: string | RegExp, options?: GetByPlaceholderOptions): SmartLocator {
    const loc =
      options !== undefined
        ? this.#page.getByPlaceholder(text, options)
        : this.#page.getByPlaceholder(text)
    return new SmartLocator(
      this.#page,
      loc,
      `getByPlaceholder(${String(text)})`,
      [],
      this.#tracker,
    )
  }

  getByTestId(testId: string | RegExp): SmartLocator {
    return new SmartLocator(
      this.#page,
      this.#page.getByTestId(testId),
      `getByTestId(${String(testId)})`,
      [],
      this.#tracker,
    )
  }

  async goto(url: string, options?: SmartGotoOptions): Promise<Awaited<ReturnType<Page['goto']>>> {
    const pwOpts = compactOptions(options)
    return this.#tracker.track(
      'smart.goto',
      () => (pwOpts !== undefined ? this.#page.goto(url, pwOpts) : this.#page.goto(url)),
      { target: url },
    )
  }

  async waitForSelector(selector: string, options?: SmartWaitForOptions): Promise<void> {
    const pwOpts = compactOptions(options)
    await this.#tracker.track(
      'smart.waitForSelector',
      () => {
        const loc = this.#page.locator(selector)
        return pwOpts !== undefined ? loc.waitFor(pwOpts) : loc.waitFor()
      },
      { target: selector },
    )
  }

  /** Evaluates a typed JavaScript function in page context (never accepts strings). */
  async evaluate<TResult, TArg = undefined>(
    fn: (arg: TArg) => TResult | Promise<TResult>,
    arg?: TArg,
  ): Promise<TResult> {
    assertTypedFunction(fn, 'SmartActions.evaluate')
    const typedFn = fn as (arg: unknown) => TResult | Promise<TResult>
    return this.#tracker.track('smart.evaluate', () =>
      this.#page.evaluate<TResult, unknown>(typedFn, arg),
    )
  }

  async uploadFiles(
    selector: string,
    filePaths: readonly string[],
    options?: SmartUploadOptions,
  ): Promise<void> {
    await uploadFilesViaCdp(this.#page, selector, filePaths, {
      validateFiles: options?.validateFiles,
      tracker: this.#tracker,
    })
  }
}
