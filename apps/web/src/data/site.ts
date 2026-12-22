export const SITE = {
  name: "MeatFirewall",
  url: "https://www.meatfirewall.com",
  docsUrl: "https://docs.meatfirewall.com",
  repoUrl: "https://github.com/reyrodrigues/MeatFirewall",
  releasesUrl: "https://github.com/reyrodrigues/MeatFirewall/releases",
  latestReleaseUrl: "https://github.com/reyrodrigues/MeatFirewall/releases/latest",
  license: "AGPL-3.0",
  version: "0.1",
} as const

export const DOCS_LINKS = {
  overview: `${SITE.docsUrl}/`,
  gettingStarted: `${SITE.docsUrl}/getting-started/`,
  reviewing: `${SITE.docsUrl}/reviewing/`,
  commentsAndChat: `${SITE.docsUrl}/comments-and-chat/`,
  publishing: `${SITE.docsUrl}/publishing/`,
  keyboardAndSearch: `${SITE.docsUrl}/keyboard-and-search/`,
  voice: `${SITE.docsUrl}/voice/`,
  modelsAndPrivacy: `${SITE.docsUrl}/models-and-privacy/`,
  troubleshooting: `${SITE.docsUrl}/troubleshooting/`,
} as const

export interface DownloadTarget {
  id: string
  platform: string
  arch: string
  label: string
  artifact: string
  requirements: string
  note: string
  href: string
  recommended?: boolean
}

export const DOWNLOAD_TARGETS: readonly DownloadTarget[] = [
  {
    id: "macos-arm64",
    platform: "macOS",
    arch: "Apple Silicon (M1–M4)",
    label: "Download for Apple Silicon",
    artifact: ".dmg",
    requirements: "macOS 13+",
    note: "Native arm64 build. On-device voice review requires macOS 26+.",
    href: SITE.latestReleaseUrl,
    recommended: true,
  },
  {
    id: "macos-x64",
    platform: "macOS",
    arch: "Intel (x64)",
    label: "Download for Intel Mac",
    artifact: ".dmg",
    requirements: "macOS 13+",
    note: "Native x64 build for Intel Macs.",
    href: SITE.latestReleaseUrl,
  },
  {
    id: "windows-x64",
    platform: "Windows",
    arch: "x64",
    label: "Download for Windows",
    artifact: "-setup.exe",
    requirements: "Windows 10 / 11",
    note: "Unsigned installer — Windows SmartScreen may show a warning until code signing is enabled.",
    href: SITE.latestReleaseUrl,
  },
] as const

export interface NavLink {
  label: string
  href: string
  external?: boolean
}

export const NAV_LINKS: readonly NavLink[] = [
  { label: "Home", href: "/" },
  { label: "How It Works", href: "/how-it-works/" },
  { label: "Download", href: "/download/" },
  { label: "Manual", href: SITE.docsUrl, external: true },
] as const
