import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  Browser,
  BrowserContext,
  CDPSession,
  ElementHandle,
  Locator,
  Page,
} from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserLaunchConfig } from '../../src/contracts/types.js'
import { BrowserDeckError } from '../../src/errors.js'
import type { ManagedProcessInfo, ProcessManager } from '../../src/process/launcher.js'
import {
  ActionExecutionTracker,
  CompatPageActions,
  MAX_ACTION_HISTORY,
  PlaywrightCdpAdapter,
  SmartActions,
  SmartLocator,
  createManagedPage,
  uploadFilesViaCdp,
} from '../../src/playwright/index.js'

interface FakeCdpSession {
  readonly session: CDPSession
  readonly send: ReturnType<typeof vi.fn>
  readonly detach: ReturnType<typeof vi.fn>
  readonly emit: (event: string, payload: unknown) => boolean
}

function createFakeCdpSession(
  sendImpl?: (method: string, params?: unknown) => Promise<unknown>,
): FakeCdpSession {
  const emitter = new EventEmitter()
  const send = vi.fn(
    sendImpl ??
      (async (method: string): Promise<unknown> => {
        if (method === 'DOM.getDocument') {
          return { root: { nodeId: 1 } }
        }
        if (method === 'DOM.querySelector') {
          return { nodeId: 42 }
        }
        return {}
      }),
  )
  const detach = vi.fn(async () => undefined)
  const session = {
    send,
    detach,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener)
      return session
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.once(event, listener)
      return session
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener)
      return session
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.removeListener(event, listener)
      return session
    },
  } as unknown as CDPSession

  return {
    session,
    send,
    detach,
    emit: (event: string, payload: unknown) => emitter.emit(event, payload),
  }
}

interface FakeElementHandleStub {
  readonly handle: ElementHandle
  readonly value: Record<string, unknown>
  readonly dispose: ReturnType<typeof vi.fn>
  readonly click: ReturnType<typeof vi.fn>
  readonly fill: ReturnType<typeof vi.fn>
  readonly type: ReturnType<typeof vi.fn>
  readonly textContent: ReturnType<typeof vi.fn>
  readonly getAttribute: ReturnType<typeof vi.fn>
  readonly isVisible: ReturnType<typeof vi.fn>
  readonly waitForElementState: ReturnType<typeof vi.fn>
  readonly evaluate: ReturnType<typeof vi.fn>
}

function createFakeElementHandle(
  value: Record<string, unknown>,
  overrides?: {
    readonly clickError?: Error | undefined
    readonly text?: string | null | undefined
    readonly visible?: boolean | undefined
    readonly attrs?: Readonly<Record<string, string | null>> | undefined
  },
): FakeElementHandleStub {
  const dispose = vi.fn(async () => undefined)
  const click = vi.fn(async () => {
    if (overrides?.clickError !== undefined) {
      throw overrides.clickError
    }
  })
  const fill = vi.fn(async () => undefined)
  const type = vi.fn(async () => undefined)
  const textContent = vi.fn(async () => overrides?.text ?? String(value.text ?? ''))
  const getAttribute = vi.fn(async (name: string) => overrides?.attrs?.[name] ?? null)
  const isVisible = vi.fn(async () => overrides?.visible ?? true)
  const waitForElementState = vi.fn(async () => undefined)
  const evaluate = vi.fn(
    async (fn: (el: unknown, arg?: unknown) => unknown, arg?: unknown): Promise<unknown> =>
      fn(value, arg),
  )

  const handle = {
    dispose,
    click,
    fill,
    type,
    textContent,
    getAttribute,
    isVisible,
    waitForElementState,
    evaluate,
  } as unknown as ElementHandle

  return {
    handle,
    value,
    dispose,
    click,
    fill,
    type,
    textContent,
    getAttribute,
    isVisible,
    waitForElementState,
    evaluate,
  }
}

interface FakeLocatorStub {
  readonly locator: Locator
  readonly click: ReturnType<typeof vi.fn>
  readonly fill: ReturnType<typeof vi.fn>
  readonly pressSequentially: ReturnType<typeof vi.fn>
  readonly press: ReturnType<typeof vi.fn>
  readonly textContent: ReturnType<typeof vi.fn>
  readonly getAttribute: ReturnType<typeof vi.fn>
  readonly isVisible: ReturnType<typeof vi.fn>
  readonly count: ReturnType<typeof vi.fn>
  readonly waitFor: ReturnType<typeof vi.fn>
  readonly evaluate: ReturnType<typeof vi.fn>
  readonly elementHandles: ReturnType<typeof vi.fn>
  readonly childCalls: string[]
}

function createFakeLocator(
  handles: readonly FakeElementHandleStub[] = [],
  options?: {
    readonly text?: string | null | undefined
    readonly countValue?: number | undefined
  },
): FakeLocatorStub {
  const childCalls: string[] = []
  const click = vi.fn(async () => undefined)
  const fill = vi.fn(async () => undefined)
  const pressSequentially = vi.fn(async () => undefined)
  const press = vi.fn(async () => undefined)
  const textContent = vi.fn(async () => (options && 'text' in options ? options.text : 'sample'))
  const getAttribute = vi.fn(async (name: string) => `attr:${name}`)
  const isVisible = vi.fn(async () => true)
  const count = vi.fn(async () => options?.countValue ?? handles.length)
  const waitFor = vi.fn(async () => undefined)
  const evaluate = vi.fn(
    async (fn: (el: unknown, arg?: unknown) => unknown, arg?: unknown): Promise<unknown> =>
      fn({ tagName: 'DIV' }, arg),
  )
  const elementHandles = vi.fn(async () => handles.map((item) => item.handle))

  const makeLocator = (): Locator => {
    const loc = {
      click,
      fill,
      pressSequentially,
      press,
      textContent,
      getAttribute,
      isVisible,
      count,
      waitFor,
      evaluate,
      elementHandles,
      locator: vi.fn((selector: string) => {
        childCalls.push(selector)
        return makeLocator()
      }),
      filter: vi.fn(() => makeLocator()),
      first: vi.fn(() => makeLocator()),
      last: vi.fn(() => makeLocator()),
      nth: vi.fn(() => makeLocator()),
    } as unknown as Locator
    return loc
  }

  return {
    locator: makeLocator(),
    click,
    fill,
    pressSequentially,
    press,
    textContent,
    getAttribute,
    isVisible,
    count,
    waitFor,
    evaluate,
    elementHandles,
    childCalls,
  }
}

class FakePageImpl {
  readonly #emitter = new EventEmitter()
  readonly #secretTag: string
  #closed = false
  readonly #context: BrowserContext
  readonly #locatorStub: FakeLocatorStub

  readonly goto = vi.fn(async (_url: string, _opts?: unknown) => null)
  readonly evaluate = vi.fn(
    async (fn: (arg?: unknown) => unknown, arg?: unknown): Promise<unknown> => fn(arg),
  )

  constructor(
    context: BrowserContext,
    locatorStub: FakeLocatorStub,
    secretTag = 'page-secret',
  ) {
    this.#context = context
    this.#locatorStub = locatorStub
    this.#secretTag = secretTag
  }

  url(): string {
    return `https://example.test/${this.#secretTag}`
  }

  isClosed(): boolean {
    return this.#closed
  }

  triggerClose(): void {
    this.#closed = true
    this.#emitter.emit('close')
  }

  context(): BrowserContext {
    return this.#context
  }

  locator(_selector: string): Locator {
    return this.#locatorStub.locator
  }

  getByRole(_role: string, _options?: unknown): Locator {
    return this.#locatorStub.locator
  }

  getByText(_text: string | RegExp, _options?: unknown): Locator {
    return this.#locatorStub.locator
  }

  getByLabel(_text: string | RegExp, _options?: unknown): Locator {
    return this.#locatorStub.locator
  }

  getByPlaceholder(_text: string | RegExp, _options?: unknown): Locator {
    return this.#locatorStub.locator
  }

  getByTestId(_testId: string | RegExp): Locator {
    return this.#locatorStub.locator
  }

  once(event: string, listener: (...args: unknown[]) => void): this {
    this.#emitter.once(event, listener)
    return this
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this.#emitter.off(event, listener)
    return this
  }
}

function createFakePageBundle(options?: {
  readonly handles?: readonly FakeElementHandleStub[] | undefined
  readonly cdpSend?: ((method: string, params?: unknown) => Promise<unknown>) | undefined
  readonly countValue?: number | undefined
  readonly text?: string | null | undefined
  readonly secretTag?: string | undefined
}) {
  const cdp = createFakeCdpSession(options?.cdpSend)
  const newCDPSession = vi.fn(async () => cdp.session)
  const context = {
    newCDPSession,
    pages: vi.fn(() => [] as Page[]),
    newPage: vi.fn(),
  } as unknown as BrowserContext
  const locatorStub = createFakeLocator(options?.handles ?? [], {
    countValue: options?.countValue,
    text: options?.text,
  })
  const pageImpl = new FakePageImpl(context, locatorStub, options?.secretTag)
  const page = pageImpl as unknown as Page
  return { page, pageImpl, context, newCDPSession, cdp, locatorStub }
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('ActionExecutionTracker', () => {
  it('hides state with ES private fields and caches one tracker per page via WeakMap', () => {
    const first = createFakePageBundle()
    const second = createFakePageBundle()

    const trackerA1 = ActionExecutionTracker.forPage(first.page)
    const trackerA2 = ActionExecutionTracker.forPage(first.page)
    const trackerB = ActionExecutionTracker.forPage(second.page)

    expect(trackerA1).toBe(trackerA2)
    expect(trackerA1).not.toBe(trackerB)
    expect(JSON.stringify(trackerA1)).toBe('{}')
  })

  it('caps history at MAX_ACTION_HISTORY (200), tracks running/completed/failed states, and supports clearHistory', async () => {
    expect(MAX_ACTION_HISTORY).toBe(200)
    const { page } = createFakePageBundle()
    const tracker = new ActionExecutionTracker(page)

    let snapshotDuringRun = tracker.getSnapshot()
    const result = await tracker.track(
      'custom.step',
      async () => {
        snapshotDuringRun = tracker.getSnapshot()
        return 'ok'
      },
      { target: '#btn', metadata: { attempt: 1 } },
    )

    expect(result).toBe('ok')
    expect(snapshotDuringRun.activeCount).toBe(1)
    expect(snapshotDuringRun.active[0]?.status).toBe('running')
    expect(snapshotDuringRun.active[0]?.target).toBe('#btn')

    await expect(
      tracker.track('failing.step', async () => {
        throw new Error('boom-step')
      }),
    ).rejects.toThrow('boom-step')

    for (let i = 0; i < 205; i += 1) {
      await tracker.track(`bulk-${i}`, async () => i)
    }

    const history = tracker.getHistory()
    expect(history).toHaveLength(200)
    expect(history[0]?.name).toBe('bulk-5')
    expect(history[199]?.name).toBe('bulk-204')

    const snapshot = tracker.getSnapshot()
    expect(snapshot.activeCount).toBe(0)
    expect(snapshot.totalCompleted).toBe(206)
    expect(snapshot.totalFailed).toBe(1)
    expect(snapshot.isPageClosed).toBe(false)

    tracker.clearHistory()
    expect(tracker.getHistory()).toHaveLength(0)
  })

  it('guards against closed pages with PAGE_CLOSED and isolates throwing subscribers', async () => {
    const { page, pageImpl } = createFakePageBundle()
    const tracker = new ActionExecutionTracker(page)
    const seen: string[] = []

    const unsubBad = tracker.subscribe(() => {
      throw new Error('subscriber crash')
    })
    const unsubGood = tracker.subscribe((record) => {
      seen.push(`${record.name}:${record.status}`)
    })

    const value = await tracker.track('safe.op', async () => 42)
    expect(value).toBe(42)
    expect(seen).toEqual(['safe.op:completed'])

    unsubBad()
    unsubGood()
    unsubGood() // idempotent

    await tracker.track('after.unsub', async () => 1)
    expect(seen).toEqual(['safe.op:completed'])

    pageImpl.triggerClose()
    expect(tracker.getSnapshot().isPageClosed).toBe(true)

    await expect(tracker.track('post.close', async () => 'nope')).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'PAGE_CLOSED',
    )
  })

  it('finalizes in-flight actions once when page closes mid-execution', async () => {
    const { page, pageImpl } = createFakePageBundle()
    const tracker = new ActionExecutionTracker(page)
    const statuses: string[] = []
    tracker.subscribe((rec) => statuses.push(`${rec.name}:${rec.status}`))

    let rejectInFlight: ((err: Error) => void) | undefined
    const pending = tracker.track(
      'slow.op',
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInFlight = reject
        }),
    )

    expect(tracker.getSnapshot().activeCount).toBe(1)
    pageImpl.triggerClose()
    expect(tracker.getSnapshot().activeCount).toBe(0)
    expect(tracker.getSnapshot().totalFailed).toBe(1)

    rejectInFlight?.(new Error('target closed'))
    await expect(pending).rejects.toThrow('target closed')

    expect(tracker.getSnapshot().totalFailed).toBe(1)
    expect(statuses).toEqual(['slow.op:failed'])
  })
})

describe('createManagedPage', () => {
  it('caches per Page via WeakMap, preserves Proxy method binding, and evicts on dispose()', async () => {
    const { page } = createFakePageBundle({ secretTag: 'bound-private-ok' })

    const managed1 = createManagedPage(page)
    const managed2 = createManagedPage(page)
    expect(managed1).toBe(managed2)
    expect(createManagedPage(managed1)).toBe(managed1)

    // Calls a native method accessing ES #private field on target Page instance
    expect(managed1.url()).toBe('https://example.test/bound-private-ok')
    expect(managed1.smartActions).toBeInstanceOf(SmartActions)
    expect(managed1.actionMonitor).toBeInstanceOf(ActionExecutionTracker)
    expect(managed1.compatActions).toBeInstanceOf(CompatPageActions)
    expect(typeof managed1.cdpUpload).toBe('function')

    managed1.dispose()
    await expect(managed1.actionMonitor.track('after.dispose', async () => 1)).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'PAGE_CLOSED',
    )

    const managed3 = createManagedPage(page)
    expect(managed3).not.toBe(managed1)
    expect(await managed3.actionMonitor.track('fresh.action', async () => 'alive')).toBe('alive')
  })
})

describe('SmartActions & SmartLocator', () => {
  it('preserves immutable fnFilters across chained locator/filter/first/last/nth and disposes all handles on success and failure', async () => {
    const nonMatch = createFakeElementHandle({ id: 'a', active: false })
    const matchOk = createFakeElementHandle({ id: 'b', active: true, text: 'Matched B' })
    const secondMatch = createFakeElementHandle({ id: 'c', active: true, text: 'Matched C' })
    const { page, locatorStub } = createFakePageBundle({
      handles: [nonMatch, matchOk, secondMatch],
    })

    const smart = new SmartActions(page)
    expect(JSON.stringify(smart)).toBe('{}')

    const base = smart.locator('.card')
    const isActive = (el: unknown): boolean =>
      typeof el === 'object' && el !== null && (el as { active?: boolean }).active === true
    const hasId = (el: unknown): boolean =>
      typeof el === 'object' && el !== null && typeof (el as { id?: string }).id === 'string'

    const filtered = base.filter({ fn: isActive })
    const chainedChild = filtered.locator('.action-btn')
    const composed = chainedChild.filter({ fn: hasId }).last()

    expect(JSON.stringify(base)).toBe('{}')
    expect(base.fnFilters).toHaveLength(0)
    expect(filtered.fnFilters).toEqual([isActive])
    expect(chainedChild.fnFilters).toEqual([isActive])
    expect(composed.fnFilters).toEqual([isActive, hasId])
    expect(locatorStub.childCalls).toEqual(['.action-btn'])

    // Success path: last matching handle is secondMatch; ALL handles must be disposed
    expect(await composed.textContent()).toBe('Matched C')
    expect(nonMatch.dispose).toHaveBeenCalledTimes(1)
    expect(matchOk.dispose).toHaveBeenCalledTimes(1)
    expect(secondMatch.dispose).toHaveBeenCalledTimes(1)

    // Failure path: action throws; ALL handles must still be disposed in finally
    const failingMatch = createFakeElementHandle(
      { id: 'fail', active: true },
      { clickError: new Error('click intercepted') },
    )
    const extraNonMatch = createFakeElementHandle({ id: 'skip', active: false })
    const failBundle = createFakePageBundle({ handles: [extraNonMatch, failingMatch] })
    const failSmart = new SmartActions(failBundle.page)
    const failFiltered = failSmart.locator('.item').filter({ fn: isActive }).locator('.btn')

    await expect(failFiltered.click()).rejects.toThrow('click intercepted')
    expect(extraNonMatch.dispose).toHaveBeenCalledTimes(1)
    expect(failingMatch.dispose).toHaveBeenCalledTimes(1)

    // nth(), count(), isVisible(), fill(), type(), waitFor(), getAttribute() with fnFilters
    const h0 = createFakeElementHandle({ active: false, text: 'zero' })
    const h1 = createFakeElementHandle({ active: true, text: 'one' }, { attrs: { 'data-k': 'v1' } })
    const h2 = createFakeElementHandle({ active: true, text: 'two' }, { attrs: { 'data-k': 'v2' } })
    const opsBundle = createFakePageBundle({ handles: [h0, h1, h2] })
    const opsSmart = new SmartActions(opsBundle.page)
    const filteredList = opsSmart.locator('.row').filter(isActive)

    expect(await filteredList.count()).toBe(2)
    expect(await filteredList.nth(1).textContent()).toBe('two')
    expect(await filteredList.nth(1).getAttribute('data-k')).toBe('v2')
    expect(await filteredList.nth(5).isVisible()).toBe(false)
    await filteredList.first().fill('hello')
    await filteredList.first().type('world')
    await filteredList.first().waitFor({ state: 'visible', timeout: 250 })

    expect(h1.fill).toHaveBeenCalledWith('hello')
    expect(h1.type).toHaveBeenCalledWith('world')
    expect(h1.waitForElementState).toHaveBeenCalledWith('visible', { timeout: 250 })
    expect(h0.dispose).toHaveBeenCalledTimes(7)
    expect(h1.dispose).toHaveBeenCalledTimes(7)
    expect(h2.dispose).toHaveBeenCalledTimes(7)
  })

  it('supports typed evaluate on SmartActions and SmartLocator and rejects non-function input cleanly', async () => {
    const { page } = createFakePageBundle()
    const tracker = ActionExecutionTracker.forPage(page)
    const smart = new SmartActions(page, tracker)

    const pageResult = await smart.evaluate((n: number) => n * 2, 21)
    expect(pageResult).toBe(42)

    const loc = smart.locator('#box')
    expect(loc).toBeInstanceOf(SmartLocator)
    const locResult = await loc.evaluate(
      (el: unknown, prefix: string) =>
        `${prefix}:${(el as { tagName?: string }).tagName ?? 'NONE'}`,
      'tag',
    )
    expect(locResult).toBe('tag:DIV')

    const nonFn = '1 + 1' as unknown as () => number
    await expect(smart.evaluate(nonFn)).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'INVALID_CONFIG',
    )
    await expect(loc.evaluate(nonFn)).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'INVALID_CONFIG',
    )
  })

  it('delegates ARIA locators, goto, waitForSelector, and tracks all actions', async () => {
    const { page, locatorStub } = createFakePageBundle({ countValue: 3 })
    const tracker = new ActionExecutionTracker(page)
    const smart = new SmartActions(page, tracker)

    await smart.goto('https://example.test/home')
    await smart.waitForSelector('#ready', { state: 'visible', timeout: 1000 })
    await smart.getByRole('button', { name: 'Save' }).click()
    await smart.getByLabel('Email').fill('user@example.test')
    await smart.getByPlaceholder('Search').type('query')
    expect(await smart.getByText('Hello').isVisible()).toBe(true)
    expect(await smart.getByTestId('badge').count()).toBe(3)
    expect(await smart.locator('#x').getAttribute('href')).toBe('attr:href')

    expect(locatorStub.click).toHaveBeenCalledTimes(1)
    expect(locatorStub.fill).toHaveBeenCalledWith('user@example.test')
    expect(locatorStub.pressSequentially).toHaveBeenCalledWith('query')
    expect(tracker.getSnapshot().totalCompleted).toBe(8)
  })
})

describe('uploadFilesViaCdp', () => {
  it('validates files, resolves paths, sends DOM.setFileInputFiles, and detaches CDP session in finally', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'browserdeck-cdp-upload-'))
    tempDirs.push(dir)
    const sampleFile = path.join(dir, 'large.bin')
    writeFileSync(sampleFile, 'payload')

    const { page, cdp } = createFakePageBundle()
    const tracker = new ActionExecutionTracker(page)

    await uploadFilesViaCdp(page, 'input[type="file"]', [sampleFile], { tracker })

    expect(cdp.send).toHaveBeenNthCalledWith(1, 'DOM.getDocument')
    expect(cdp.send).toHaveBeenNthCalledWith(2, 'DOM.querySelector', {
      nodeId: 1,
      selector: 'input[type="file"]',
    })
    expect(cdp.send).toHaveBeenNthCalledWith(3, 'DOM.setFileInputFiles', {
      nodeId: 42,
      files: [path.resolve(sampleFile)],
    })
    expect(cdp.detach).toHaveBeenCalledTimes(1)
    expect(tracker.getSnapshot().totalCompleted).toBe(1)
  })

  it('detaches CDP session on nodeId=0 or setFileInputFiles failure and rejects missing files', async () => {
    const { page: missingPage, newCDPSession } = createFakePageBundle()
    await expect(
      uploadFilesViaCdp(missingPage, 'input[type="file"]', [
        path.join(tmpdir(), 'definitely-missing-browserdeck-file.dat'),
      ]),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'INVALID_CONFIG',
    )
    expect(newCDPSession).not.toHaveBeenCalled()

    const { page: notFoundPage, cdp: notFoundCdp } = createFakePageBundle({
      cdpSend: async (method) => {
        if (method === 'DOM.getDocument') {
          return { root: { nodeId: 1 } }
        }
        return { nodeId: 0 }
      },
    })
    await expect(
      uploadFilesViaCdp(notFoundPage, 'input[type="file"]', ['/virtual/a.bin'], {
        validateFiles: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'ACTION_FAILED',
    )
    expect(notFoundCdp.detach).toHaveBeenCalledTimes(1)

    const { page: errorPage, cdp: errorCdp } = createFakePageBundle({
      cdpSend: async (method) => {
        if (method === 'DOM.getDocument') {
          return { root: { nodeId: 1 } }
        }
        if (method === 'DOM.querySelector') {
          return { nodeId: 7 }
        }
        throw new Error('CDP protocol error')
      },
    })
    await expect(
      uploadFilesViaCdp(errorPage, 'input[type="file"]', ['/virtual/b.bin'], {
        validateFiles: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'ACTION_FAILED',
    )
    expect(errorCdp.detach).toHaveBeenCalledTimes(1)
  })

  it('unwraps a ManagedPage proxy before calling context().newCDPSession()', async () => {
    const { page, newCDPSession } = createFakePageBundle()
    const managed = createManagedPage(page)

    await uploadFilesViaCdp(managed, 'input[type="file"]', ['/virtual/proxied.bin'], {
      validateFiles: false,
    })

    expect(newCDPSession).toHaveBeenCalledTimes(1)
    expect(newCDPSession).toHaveBeenCalledWith(page)
    expect(newCDPSession).not.toHaveBeenCalledWith(managed)
  })
})

describe('CompatPageActions', () => {
  it('tracks all convenience operations via shared ActionExecutionTracker without dynamic eval', async () => {
    const { page, locatorStub, cdp } = createFakePageBundle({ countValue: 1, text: 'Welcome' })
    const tracker = ActionExecutionTracker.forPage(page)
    const compat = new CompatPageActions(page, tracker)

    expect(JSON.stringify(compat)).toBe('{}')

    await compat.navigate('https://example.test')
    await compat.waitForVisible('#hero', 500)
    await compat.click('#cta')
    await compat.fill('#name', 'Ada')
    await compat.type('#bio', 'Engineer')
    await compat.press('#bio', 'Enter')
    expect(await compat.getText('#hero')).toBe('Welcome')
    expect(await compat.exists('#hero')).toBe(true)
    await compat.uploadFiles('input[type="file"]', ['/virtual/doc.pdf'], { validateFiles: false })

    expect(locatorStub.click).toHaveBeenCalledTimes(1)
    expect(locatorStub.fill).toHaveBeenCalledWith('Ada')
    expect(locatorStub.pressSequentially).toHaveBeenCalledWith('Engineer')
    expect(locatorStub.press).toHaveBeenCalledWith('Enter')
    expect(cdp.detach).toHaveBeenCalledTimes(1)
    expect(tracker.getSnapshot().totalCompleted).toBe(9)
  })
})

describe('PlaywrightCdpAdapter', () => {
  function createLaunchConfig(): BrowserLaunchConfig {
    return {
      profileId: 'prof-pw-1',
      executablePath: '/usr/bin/chromium',
      args: ['--remote-debugging-port=9333'],
      userDataDir: '/tmp/prof-pw-1',
      debugPort: 9333,
      launchTimeoutMs: 5000,
    }
  }

  it('encapsulates state with ES private fields and launches via ProcessManager + connectOverCdp', async () => {
    const fakeBrowser = {
      contexts: vi.fn(() => []),
      close: vi.fn(async () => undefined),
      newBrowserCDPSession: vi.fn(),
    } as unknown as Browser

    const launchMock = vi.fn(
      async (
        config: BrowserLaunchConfig,
        connectFn?: (info: ManagedProcessInfo) => Promise<void>,
      ): Promise<ManagedProcessInfo> => {
        const info: ManagedProcessInfo = {
          profileId: config.profileId,
          pid: 4242,
          debugPort: config.debugPort,
          wsEndpoint: `ws://127.0.0.1:${config.debugPort}/devtools/browser/abc`,
          startedAt: Date.now(),
        }
        if (connectFn !== undefined) {
          await connectFn(info)
        }
        return info
      },
    )

    const processManager = {
      launch: launchMock,
      getProcess: vi.fn(() => undefined),
      requestGracefulQuit: vi.fn(async () => true),
      terminateById: vi.fn(async () => undefined),
    } as unknown as ProcessManager

    const connectOverCdp = vi.fn(async () => fakeBrowser)
    const adapter = new PlaywrightCdpAdapter({
      processManager,
      connectOverCdp,
      pagePollAttempts: 5,
      pagePollIntervalMs: 5,
    })

    expect(adapter.name).toBe('playwright-cdp')
    expect(JSON.stringify(adapter)).toBe('{}')

    const handle = await adapter.launch(createLaunchConfig())
    expect(handle.browser).toBe(fakeBrowser)
    expect(handle.pid).toBe(4242)
    expect(handle.debugPort).toBe(9333)
    expect(handle.wsEndpoint).toBe('ws://127.0.0.1:9333/devtools/browser/abc')
    expect(connectOverCdp).toHaveBeenCalledWith(
      'ws://127.0.0.1:9333/devtools/browser/abc',
      { timeout: 5000 },
    )
  })

  it('polls acquirePage across browser contexts and succeeds on the 3rd attempt with a ManagedPage', async () => {
    const { page } = createFakePageBundle()
    let pollCount = 0
    const fakeContext = {
      pages: vi.fn(() => {
        pollCount += 1
        return pollCount >= 3 ? [page] : []
      }),
      newPage: vi.fn(),
    } as unknown as BrowserContext

    const fakeBrowser = {
      contexts: vi.fn(() => [fakeContext]),
      close: vi.fn(async () => undefined),
    } as unknown as Browser

    const processManager = {} as ProcessManager
    const adapter = new PlaywrightCdpAdapter({
      processManager,
      pagePollAttempts: 5,
      pagePollIntervalMs: 5,
    })

    const acquired = await adapter.acquirePage(fakeBrowser)
    expect(pollCount).toBe(3)
    expect(acquired.smartActions).toBeInstanceOf(SmartActions)
    expect(acquired.actionMonitor).toBeInstanceOf(ActionExecutionTracker)
    expect(fakeContext.newPage).not.toHaveBeenCalled()

    const abortController = new AbortController()
    abortController.abort(new Error('cancelled'))
    await expect(
      adapter.acquirePage(fakeBrowser, { signal: abortController.signal }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'PAGE_ACQUISITION_FAILED',
    )
  })

  it('applies proxy auth, applies emulation with guaranteed detach, closes, and quits with fallback', async () => {
    const { page, pageImpl, cdp } = createFakePageBundle()
    const managed = createManagedPage(page)

    const requestGracefulQuit = vi.fn(async () => false)
    const terminateById = vi.fn(async () => undefined)
    const processManager = {
      getProcess: vi.fn(() => undefined),
      requestGracefulQuit,
      terminateById,
    } as unknown as ProcessManager

    const adapter = new PlaywrightCdpAdapter({ processManager })

    // applyProxyAuth
    await adapter.applyProxyAuth(managed, { username: 'alice', password: 'secret' })
    expect(cdp.send).toHaveBeenCalledWith('Fetch.enable', { handleAuthRequests: true })
    cdp.emit('Fetch.authRequired', { requestId: 'req-1' })
    expect(cdp.send).toHaveBeenCalledWith('Fetch.continueWithAuth', {
      requestId: 'req-1',
      authChallengeResponse: {
        response: 'ProvideCredentials',
        username: 'alice',
        password: 'secret',
      },
    })

    // applyEmulation retains its CDP session until re-apply or page close (never wipes overrides on success)
    await adapter.applyEmulation(managed, { timezone: 'UTC', locale: 'en_US' })
    expect(cdp.send).toHaveBeenCalledWith('Emulation.setTimezoneOverride', { timezoneId: 'UTC' })
    expect(cdp.send).toHaveBeenCalledWith('Emulation.setLocaleOverride', { locale: 'en_US' })
    expect(cdp.detach).toHaveBeenCalledTimes(0)

    // Page close cleans up both proxy auth and emulation CDP sessions
    pageImpl.triggerClose()
    expect(cdp.detach).toHaveBeenCalledTimes(2)

    // close()
    const browserClose = vi.fn(async () => undefined)
    const browserCdp = createFakeCdpSession()
    const happyBrowser = {
      close: browserClose,
      newBrowserCDPSession: vi.fn(async () => browserCdp.session),
    } as unknown as Browser

    await adapter.close(happyBrowser)
    expect(browserClose).toHaveBeenCalledTimes(1)

    // quit() happy path via Browser.close
    await adapter.quit(happyBrowser, 'prof-ok')
    expect(browserCdp.send).toHaveBeenCalledWith('Browser.close')
    expect(browserCdp.detach).toHaveBeenCalledTimes(1)
    expect(requestGracefulQuit).not.toHaveBeenCalled()

    // quit() fallback path when CDP session fails
    const failingBrowser = {
      close: vi.fn(async () => undefined),
      newBrowserCDPSession: vi.fn(async () => {
        throw new Error('cdp lost')
      }),
    } as unknown as Browser

    await adapter.quit(failingBrowser, 'prof-fallback')
    expect(requestGracefulQuit).toHaveBeenCalledWith('prof-fallback')
    expect(terminateById).toHaveBeenCalledWith('prof-fallback', true)
  })

  it('handles launch http fallback, acquirePage fallback newPage/exhaustion, emulation error detach, and requestPaused', async () => {
    const fakeBrowser = {
      contexts: vi.fn(() => []),
      close: vi.fn(async () => undefined),
    } as unknown as Browser

    const launchMock = vi.fn(
      async (
        config: BrowserLaunchConfig,
        connectFn?: (info: ManagedProcessInfo) => Promise<void>,
      ): Promise<ManagedProcessInfo> => {
        const info: ManagedProcessInfo = {
          profileId: config.profileId,
          pid: 9001,
          debugPort: config.debugPort,
          startedAt: Date.now(),
        }
        if (connectFn !== undefined) {
          await connectFn(info)
        }
        return info
      },
    )
    const processManager = { launch: launchMock } as unknown as ProcessManager
    const connectOverCdp = vi.fn(async () => fakeBrowser)
    const adapter = new PlaywrightCdpAdapter({
      processManager,
      connectOverCdp,
      pagePollAttempts: 2,
      pagePollIntervalMs: 5,
    })

    const handle = await adapter.launch(createLaunchConfig())
    expect(connectOverCdp).toHaveBeenCalledWith('http://127.0.0.1:9333', { timeout: 5000 })
    expect(handle.wsEndpoint).toBeUndefined()

    // acquirePage creates a page on final attempt when context exists with 0 pages
    const { page: createdPage } = createFakePageBundle()
    const emptyContext = {
      pages: vi.fn(() => [] as Page[]),
      newPage: vi.fn(async () => createdPage),
    } as unknown as BrowserContext
    const browserWithEmptyCtx = {
      contexts: vi.fn(() => [emptyContext]),
    } as unknown as Browser

    const fallbackManaged = await adapter.acquirePage(browserWithEmptyCtx)
    expect(emptyContext.newPage).toHaveBeenCalledTimes(1)
    expect(fallbackManaged.smartActions).toBeInstanceOf(SmartActions)

    // acquirePage fails when 0 contexts exist
    await expect(adapter.acquirePage(fakeBrowser)).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'PAGE_ACQUISITION_FAILED',
    )

    // applyEmulation detaches CDP session even when protocol send rejects
    const { page: errPage, cdp: errCdp } = createFakePageBundle({
      cdpSend: async (method) => {
        if (method === 'Emulation.setTimezoneOverride') {
          throw new Error('invalid timezone')
        }
        return {}
      },
    })
    await expect(
      adapter.applyEmulation(createManagedPage(errPage), { timezone: 'Invalid/Zone' }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'ACTION_FAILED',
    )
    expect(errCdp.detach).toHaveBeenCalledTimes(1)

    // applyProxyAuth continues paused non-auth requests and replaces prior session on re-apply
    const { page: authPage, cdp: authCdp } = createFakePageBundle()
    const authManaged = createManagedPage(authPage)
    await adapter.applyProxyAuth(authManaged, { username: 'u1', password: 'p1' })
    authCdp.emit('Fetch.requestPaused', { requestId: 'req-pause-1' })
    expect(authCdp.send).toHaveBeenCalledWith('Fetch.continueRequest', {
      requestId: 'req-pause-1',
    })
    await adapter.applyProxyAuth(authManaged, { username: 'u2', password: 'p2' })
    expect(authCdp.detach).toHaveBeenCalledTimes(1)
  })

  it('registers Fetch.requestPaused and Fetch.authRequired listeners before Fetch.enable resolves', async () => {
    const bundle = createFakePageBundle({
      cdpSend: async (method) => {
        if (method === 'Fetch.enable') {
          bundle.cdp.emit('Fetch.requestPaused', { requestId: 'early-pause-1' })
          bundle.cdp.emit('Fetch.authRequired', { requestId: 'early-auth-1' })
        }
        return {}
      },
    })

    const processManager = {} as ProcessManager
    const adapter = new PlaywrightCdpAdapter({ processManager })
    const managed = createManagedPage(bundle.page)

    await adapter.applyProxyAuth(managed, { username: 'early-user', password: 'early-pass' })

    expect(bundle.cdp.send).toHaveBeenCalledWith('Fetch.continueRequest', {
      requestId: 'early-pause-1',
    })
    expect(bundle.cdp.send).toHaveBeenCalledWith('Fetch.continueWithAuth', {
      requestId: 'early-auth-1',
      authChallengeResponse: {
        response: 'ProvideCredentials',
        username: 'early-user',
        password: 'early-pass',
      },
    })

    // Also verifies detach() runs cleanly if Fetch.enable rejects after listeners are registered
    const failBundle = createFakePageBundle({
      cdpSend: async (method) => {
        if (method === 'Fetch.enable') {
          throw new Error('Fetch.enable failed')
        }
        return {}
      },
    })
    await expect(
      adapter.applyProxyAuth(createManagedPage(failBundle.page), {
        username: 'u',
        password: 'p',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'ACTION_FAILED',
    )
    expect(failBundle.cdp.detach).toHaveBeenCalledTimes(1)
  })

  it('retains emulation CDP session across page lifetime, detaches prior on re-apply, and detaches on close or error', async () => {
    const firstSession = createFakeCdpSession()
    const secondSession = createFakeCdpSession()
    const createdSessions = [firstSession, secondSession]
    let sessionIdx = 0

    const locatorStub = createFakeLocator([])
    const newCDPSession = vi.fn(async () => {
      const next = createdSessions[sessionIdx]
      sessionIdx += 1
      if (next === undefined) throw new Error('Unexpected extra CDP session')
      return next.session
    })
    const context = {
      newCDPSession,
      pages: vi.fn(() => [] as Page[]),
      newPage: vi.fn(),
    } as unknown as BrowserContext
    const pageImpl = new FakePageImpl(context, locatorStub)
    const rawPage = pageImpl as unknown as Page
    const managed = createManagedPage(rawPage)

    const adapter = new PlaywrightCdpAdapter({ processManager: {} as ProcessManager })

    // 1. Success: session stays attached (overrides remain active)
    await adapter.applyEmulation(managed, { timezone: 'America/New_York', locale: 'en-US' })
    expect(firstSession.detach).not.toHaveBeenCalled()

    // 2. Re-apply (even via rawPage): prior session detaches, new session stays attached
    await adapter.applyEmulation(rawPage as unknown as ReturnType<typeof createManagedPage>, {
      timezone: 'Europe/Berlin',
    })
    expect(firstSession.detach).toHaveBeenCalledTimes(1)
    expect(secondSession.detach).not.toHaveBeenCalled()

    // 3. Page close detaches active emulation session once (and does not double-detach prior)
    pageImpl.triggerClose()
    expect(firstSession.detach).toHaveBeenCalledTimes(1)
    expect(secondSession.detach).toHaveBeenCalledTimes(1)
  })

  it('unwraps ManagedPage identity in ActionExecutionTracker.forPage and resolves SmartLocator.waitFor detached/hidden when already absent', async () => {
    const { page } = createFakePageBundle()
    const managed = createManagedPage(page)

    expect(ActionExecutionTracker.forPage(managed)).toBe(managed.actionMonitor)
    expect(ActionExecutionTracker.forPage(page)).toBe(managed.actionMonitor)

    const smartFromManaged = new SmartActions(managed)
    const compatFromManaged = new CompatPageActions(managed)
    await smartFromManaged.locator('#x').click()
    await compatFromManaged.click('#y')
    expect(managed.actionMonitor.getSnapshot().totalCompleted).toBe(2)

    managed.dispose()
    expect(ActionExecutionTracker.forPage(managed)).not.toBe(managed.actionMonitor)

    // SmartLocator with fnFilters: waitFor detached/hidden resolves cleanly when no candidate matches
    const nonMatchingHandle = createFakeElementHandle({ active: false })
    const absentBundle = createFakePageBundle({ handles: [nonMatchingHandle] })
    const absentSmart = new SmartActions(absentBundle.page)
    const filteredAbsent = absentSmart
      .locator('.modal')
      .filter({ fn: (el) => (el as { active?: boolean }).active === true })

    await expect(filteredAbsent.waitFor({ state: 'detached' })).resolves.toBeUndefined()
    await expect(filteredAbsent.waitFor({ state: 'hidden' })).resolves.toBeUndefined()
    expect(nonMatchingHandle.dispose).toHaveBeenCalledTimes(2)

    // visible / attached still fail when no candidate matches
    await expect(filteredAbsent.waitFor({ state: 'visible' })).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'ACTION_FAILED',
    )
    await expect(filteredAbsent.waitFor({ state: 'attached' })).rejects.toSatisfy(
      (err: unknown) => err instanceof BrowserDeckError && err.code === 'ACTION_FAILED',
    )
    expect(nonMatchingHandle.dispose).toHaveBeenCalledTimes(4)
  })
})
