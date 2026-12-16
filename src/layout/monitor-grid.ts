import type { MonitorConfig, WindowRect } from '../contracts/types.js'
import { BrowserDeckError } from '../errors.js'

/** Configuration options for `MultiMonitorCalculator`. */
export interface MonitorGridOptions {
  readonly monitors: readonly MonitorConfig[]
  readonly minWidth?: number | undefined
  readonly minHeight?: number | undefined
  readonly layerOffsetX?: number | undefined
  readonly layerOffsetY?: number | undefined
  readonly defaultTaskBarHeight?: number | undefined
}

/** Summary statistics describing computed multi-monitor layout capacity. */
export interface MonitorGridStats {
  readonly monitorCount: number
  readonly positionsPerLayer: number
  readonly effectiveMinWidth: number
  readonly effectiveMinHeight: number
}

interface NormalizedMonitor {
  readonly originX: number
  readonly originY: number
  readonly usableWidth: number
  readonly usableHeight: number
  readonly columns: number
  readonly rows: number
  readonly cellWidth: number
  readonly cellHeight: number
}

const DEFAULT_MIN_WIDTH = 320
const DEFAULT_MIN_HEIGHT = 240
const DEFAULT_TASKBAR_HEIGHT = 40
const DEFAULT_LAYER_OFFSET_X = 30
const DEFAULT_LAYER_OFFSET_Y = 30

function assertPositiveNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new BrowserDeckError('INVALID_CONFIG', `${label} must be a positive finite number`, {
      phase: 'layout',
    })
  }
  return value
}

function assertNonNegativeNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new BrowserDeckError('INVALID_CONFIG', `${label} must be a non-negative finite number`, {
      phase: 'layout',
    })
  }
  return value
}

function assertFiniteNumber(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new BrowserDeckError('INVALID_CONFIG', `${label} must be a finite number`, {
      phase: 'layout',
    })
  }
  return value
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new BrowserDeckError('INVALID_CONFIG', `${label} must be a positive integer`, {
      phase: 'layout',
    })
  }
  return value
}

/**
 * Computes origin-aware, taskbar-adjusted, min-size-enforced window grid positions
 * across one or more monitors with bounded multi-layer rollover.
 */
export class MultiMonitorCalculator {
  readonly #monitors: readonly NormalizedMonitor[]
  readonly #layerOffsetX: number
  readonly #layerOffsetY: number
  readonly #positionsPerLayer: number
  readonly #effectiveMinWidth: number
  readonly #effectiveMinHeight: number

  constructor(options: MonitorGridOptions) {
    if (!Array.isArray(options.monitors) || options.monitors.length === 0) {
      throw new BrowserDeckError('INVALID_CONFIG', 'Monitor list must not be empty', {
        phase: 'layout',
      })
    }

    const minWidth = assertPositiveNumber(options.minWidth ?? DEFAULT_MIN_WIDTH, 'minWidth')
    const minHeight = assertPositiveNumber(options.minHeight ?? DEFAULT_MIN_HEIGHT, 'minHeight')
    const defaultTaskBarHeight = assertNonNegativeNumber(
      options.defaultTaskBarHeight ?? DEFAULT_TASKBAR_HEIGHT,
      'defaultTaskBarHeight',
    )
    this.#layerOffsetX = assertNonNegativeNumber(
      options.layerOffsetX ?? DEFAULT_LAYER_OFFSET_X,
      'layerOffsetX',
    )
    this.#layerOffsetY = assertNonNegativeNumber(
      options.layerOffsetY ?? DEFAULT_LAYER_OFFSET_Y,
      'layerOffsetY',
    )

    const normalized: NormalizedMonitor[] = []
    let positionsPerLayer = 0
    let smallestUsableWidth = Number.POSITIVE_INFINITY
    let smallestUsableHeight = Number.POSITIVE_INFINITY

    for (let i = 0; i < options.monitors.length; i++) {
      const monitor = options.monitors[i]
      if (monitor === undefined) {
        continue
      }
      const label = `monitors[${i}]`
      const rawWidth = assertPositiveNumber(monitor.width, `${label}.width`)
      const rawHeight = assertPositiveNumber(monitor.height, `${label}.height`)
      const originX = assertFiniteNumber(monitor.originX ?? 0, `${label}.originX`)
      const originY = assertFiniteNumber(monitor.originY ?? 0, `${label}.originY`)
      const scaleFactor = assertPositiveNumber(monitor.scaleFactor ?? 1, `${label}.scaleFactor`)
      const taskBarHeight = assertNonNegativeNumber(
        monitor.taskBarHeight ?? defaultTaskBarHeight,
        `${label}.taskBarHeight`,
      )

      const usableWidth = Math.max(1, Math.floor(rawWidth / scaleFactor))
      const logicalHeight = Math.max(1, Math.floor(rawHeight / scaleFactor))
      const clampedTaskBar = Math.min(taskBarHeight, Math.max(0, logicalHeight - 1))
      const usableHeight = Math.max(1, logicalHeight - clampedTaskBar)

      const maxCols = Math.max(1, Math.floor(usableWidth / minWidth))
      const maxRows = Math.max(1, Math.floor(usableHeight / minHeight))
      const requestedCols =
        monitor.columns !== undefined
          ? assertPositiveInteger(monitor.columns, `${label}.columns`)
          : maxCols
      const requestedRows =
        monitor.rows !== undefined
          ? assertPositiveInteger(monitor.rows, `${label}.rows`)
          : maxRows

      const columns = Math.min(requestedCols, maxCols)
      const rows = Math.min(requestedRows, maxRows)
      const cellWidth = Math.min(usableWidth, Math.max(1, Math.floor(usableWidth / columns)))
      const cellHeight = Math.min(usableHeight, Math.max(1, Math.floor(usableHeight / rows)))

      normalized.push({
        originX,
        originY,
        usableWidth,
        usableHeight,
        columns,
        rows,
        cellWidth,
        cellHeight,
      })

      positionsPerLayer += columns * rows
      smallestUsableWidth = Math.min(smallestUsableWidth, usableWidth)
      smallestUsableHeight = Math.min(smallestUsableHeight, usableHeight)
    }

    this.#monitors = normalized
    this.#positionsPerLayer = positionsPerLayer
    this.#effectiveMinWidth = Math.min(minWidth, smallestUsableWidth)
    this.#effectiveMinHeight = Math.min(minHeight, smallestUsableHeight)
  }

  /** Total window slots available across all monitors in a single layer. */
  getPositionsPerLayer(): number {
    return this.#positionsPerLayer
  }

  /** Returns summary metrics for the configured monitor layout. */
  getStats(): MonitorGridStats {
    return {
      monitorCount: this.#monitors.length,
      positionsPerLayer: this.#positionsPerLayer,
      effectiveMinWidth: this.#effectiveMinWidth,
      effectiveMinHeight: this.#effectiveMinHeight,
    }
  }

  /** Computes up to `limit` fresh `WindowRect` clones across monitors and layers. */
  calculateAllPositions(limit: number): readonly WindowRect[] {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new BrowserDeckError('INVALID_CONFIG', 'limit must be a non-negative integer', {
        phase: 'layout',
      })
    }
    if (limit === 0) {
      return []
    }

    const result: WindowRect[] = []
    const requiredLayers = Math.ceil(limit / this.#positionsPerLayer)

    for (let layer = 0; layer < requiredLayers && result.length < limit; layer++) {
      for (const monitor of this.#monitors) {
        this.#appendMonitorLayer(monitor, layer, limit, result)
        if (result.length >= limit) {
          break
        }
      }
    }

    return result
  }

  #appendMonitorLayer(
    monitor: NormalizedMonitor,
    layer: number,
    limit: number,
    out: WindowRect[],
  ): void {
    const maxLocalX = monitor.usableWidth - monitor.cellWidth
    const maxLocalY = monitor.usableHeight - monitor.cellHeight
    const rawOffsetX = layer * this.#layerOffsetX
    const rawOffsetY = layer * this.#layerOffsetY

    for (let row = 0; row < monitor.rows; row++) {
      const localBaseY = row * monitor.cellHeight
      const localY = maxLocalY === 0 ? 0 : (localBaseY + rawOffsetY) % (maxLocalY + 1)

      for (let col = 0; col < monitor.columns; col++) {
        if (out.length >= limit) {
          return
        }
        const localBaseX = col * monitor.cellWidth
        const localX = maxLocalX === 0 ? 0 : (localBaseX + rawOffsetX) % (maxLocalX + 1)

        out.push({
          x: monitor.originX + localX,
          y: monitor.originY + localY,
          width: monitor.cellWidth,
          height: monitor.cellHeight,
        })
      }
    }
  }
}
