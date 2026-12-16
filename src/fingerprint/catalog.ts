/** Supported desktop operating system families for browser fingerprint generation. */
export type FingerprintOs = 'win' | 'mac' | 'linux'

/** OS-consistent WebGL vendor and renderer pair. */
export interface WebGlProfile {
  readonly vendor: string
  readonly renderer: string
  readonly os: FingerprintOs
}

/** Desktop display geometry and pixel density profile. */
export interface ScreenProfile {
  readonly width: number
  readonly height: number
  readonly availWidth: number
  readonly availHeight: number
  readonly colorDepth: number
  readonly pixelRatio: number
}

/** Complete OS-segregated fingerprint catalog entry. */
export interface OsFingerprintCatalog {
  readonly os: FingerprintOs
  readonly platform: 'Win32' | 'MacIntel' | 'Linux x86_64'
  readonly userAgents: readonly string[]
  readonly webglProfiles: readonly WebGlProfile[]
  readonly screens: readonly ScreenProfile[]
  readonly hardwareConcurrencyOptions: readonly number[]
  readonly deviceMemoryOptions: readonly number[]
}

function freezeCatalog(entry: OsFingerprintCatalog): OsFingerprintCatalog {
  return Object.freeze({
    os: entry.os,
    platform: entry.platform,
    userAgents: Object.freeze([...entry.userAgents]),
    webglProfiles: Object.freeze(entry.webglProfiles.map((gpu) => Object.freeze({ ...gpu }))),
    screens: Object.freeze(entry.screens.map((screen) => Object.freeze({ ...screen }))),
    hardwareConcurrencyOptions: Object.freeze([...entry.hardwareConcurrencyOptions]),
    deviceMemoryOptions: Object.freeze([...entry.deviceMemoryOptions]),
  })
}

const WIN_CATALOG = freezeCatalog({
  os: 'win',
  platform: 'Win32',
  userAgents: [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  ],
  webglProfiles: [
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      os: 'win',
    },
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      os: 'win',
    },
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)',
      os: 'win',
    },
    {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      os: 'win',
    },
    {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',
      os: 'win',
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)',
      os: 'win',
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon RX 7800 XT Direct3D11 vs_5_0 ps_5_0, D3D11)',
      os: 'win',
    },
  ],
  screens: [
    { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelRatio: 1 },
    { width: 2560, height: 1440, availWidth: 2560, availHeight: 1400, colorDepth: 24, pixelRatio: 1 },
    { width: 1366, height: 768, availWidth: 1366, availHeight: 728, colorDepth: 24, pixelRatio: 1 },
    { width: 1536, height: 864, availWidth: 1536, availHeight: 824, colorDepth: 24, pixelRatio: 1.25 },
    { width: 1600, height: 900, availWidth: 1600, availHeight: 860, colorDepth: 24, pixelRatio: 1 },
    { width: 3840, height: 2160, availWidth: 3840, availHeight: 2120, colorDepth: 24, pixelRatio: 1.5 },
  ],
  hardwareConcurrencyOptions: [4, 6, 8, 12, 16],
  deviceMemoryOptions: [4, 8],
})

const MAC_CATALOG = freezeCatalog({
  os: 'mac',
  platform: 'MacIntel',
  userAgents: [
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  ],
  webglProfiles: [
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)',
      os: 'mac',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
      os: 'mac',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)',
      os: 'mac',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
      os: 'mac',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)',
      os: 'mac',
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)',
      os: 'mac',
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, ANGLE Metal Renderer: AMD Radeon Pro 5500M, Unspecified Version)',
      os: 'mac',
    },
  ],
  screens: [
    { width: 1440, height: 900, availWidth: 1440, availHeight: 825, colorDepth: 24, pixelRatio: 2 },
    { width: 1512, height: 982, availWidth: 1512, availHeight: 907, colorDepth: 24, pixelRatio: 2 },
    { width: 1680, height: 1050, availWidth: 1680, availHeight: 975, colorDepth: 24, pixelRatio: 2 },
    { width: 1728, height: 1117, availWidth: 1728, availHeight: 1042, colorDepth: 24, pixelRatio: 2 },
    { width: 1920, height: 1080, availWidth: 1920, availHeight: 1005, colorDepth: 24, pixelRatio: 2 },
    { width: 2560, height: 1440, availWidth: 2560, availHeight: 1365, colorDepth: 24, pixelRatio: 2 },
  ],
  hardwareConcurrencyOptions: [8, 10, 12, 14],
  deviceMemoryOptions: [4, 8],
})

const LINUX_CATALOG = freezeCatalog({
  os: 'linux',
  platform: 'Linux x86_64',
  userAgents: [
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  ],
  webglProfiles: [
    {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)',
      os: 'linux',
    },
    {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Mesa Intel(R) Xe Graphics (TGL GT2), OpenGL 4.6)',
      os: 'linux',
    },
    {
      vendor: 'Google Inc. (NVIDIA Corporation)',
      renderer: 'ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 3070/PCIe/SSE2, OpenGL 4.6)',
      os: 'linux',
    },
    {
      vendor: 'Google Inc. (NVIDIA Corporation)',
      renderer: 'ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4060/PCIe/SSE2, OpenGL 4.6)',
      os: 'linux',
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (radeonsi, navi23, LLVM 17.0.6), OpenGL 4.6)',
      os: 'linux',
    },
    {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon RX 7700 XT (radeonsi, navi32, LLVM 18.1.3), OpenGL 4.6)',
      os: 'linux',
    },
  ],
  screens: [
    { width: 1920, height: 1080, availWidth: 1920, availHeight: 1048, colorDepth: 24, pixelRatio: 1 },
    { width: 2560, height: 1440, availWidth: 2560, availHeight: 1408, colorDepth: 24, pixelRatio: 1 },
    { width: 1600, height: 900, availWidth: 1600, availHeight: 868, colorDepth: 24, pixelRatio: 1 },
    { width: 1366, height: 768, availWidth: 1366, availHeight: 736, colorDepth: 24, pixelRatio: 1 },
    { width: 3840, height: 2160, availWidth: 3840, availHeight: 2128, colorDepth: 24, pixelRatio: 1 },
  ],
  hardwareConcurrencyOptions: [4, 6, 8, 12, 16],
  deviceMemoryOptions: [4, 8],
})

/** Strictly OS-segregated desktop fingerprint catalogs with zero cross-OS GPU mismatches. */
export const FINGERPRINT_CATALOG: Readonly<Record<FingerprintOs, OsFingerprintCatalog>> =
  Object.freeze({
    win: WIN_CATALOG,
    mac: MAC_CATALOG,
    linux: LINUX_CATALOG,
  })
