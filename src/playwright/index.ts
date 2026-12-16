export {
  DEFAULT_PAGE_POLL_ATTEMPTS,
  DEFAULT_PAGE_POLL_INTERVAL_MS,
  PlaywrightCdpAdapter,
} from './cdp-adapter.js'
export type {
  AcquirePageOptions,
  ConnectOverCdpFn,
  EmulationOverrideOptions,
  PlaywrightCdpAdapterOptions,
  PlaywrightProcessManager,
  ProxyAuthCredentials,
} from './cdp-adapter.js'
export { uploadFilesViaCdp } from './cdp-upload.js'
export type { CdpUploadOptions, UploadFilesViaCdpOptions } from './cdp-upload.js'
export { CompatPageActions } from './compat-actions.js'
export type {
  CompatClickOptions,
  CompatFillOptions,
  CompatNavigateOptions,
  CompatPressOptions,
  CompatTypeOptions,
  CompatUploadOptions,
} from './compat-actions.js'
export { createManagedPage } from './managed-page.js'
export type { ManagedPage, ManagedPageExtensions } from './managed-page.js'
export { SmartActions, SmartLocator } from './smart-actions.js'
export type {
  SmartClickOptions,
  SmartFillOptions,
  SmartFilterFn,
  SmartGotoOptions,
  SmartLocatorFilterOptions,
  SmartTypeOptions,
  SmartUploadOptions,
  SmartWaitForOptions,
} from './smart-actions.js'
export { ActionExecutionTracker, MAX_ACTION_HISTORY } from './tracker.js'
export type {
  ActionRecord,
  ActionRecordListener,
  ActionSnapshot,
  ActionStatus,
  TrackActionOptions,
} from './tracker.js'
