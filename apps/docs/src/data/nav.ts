export interface NavItem {
  title: string
  href: string
  section: string
}

export const NAV: NavItem[] = [
  { section: "Start", title: "Overview", href: "/" },
  { section: "Start", title: "Installation & Setup", href: "/getting-started/" },
  { section: "Workflow", title: "Reviewing Pull Requests", href: "/reviewing/" },
  { section: "Workflow", title: "Line Comments & Chat", href: "/comments-and-chat/" },
  { section: "Workflow", title: "Uploading & Publishing", href: "/publishing/" },
  { section: "Controls", title: "Keyboard, Vim & Search", href: "/keyboard-and-search/" },
  { section: "Controls", title: "Voice Review", href: "/voice/" },
  { section: "Reference", title: "Models, Hosts & Privacy", href: "/models-and-privacy/" },
  { section: "Reference", title: "Troubleshooting & Status", href: "/troubleshooting/" },
]

export function normalizePath(path: string): string {
  if (!path || path === "/") return "/"
  return path.endsWith("/") ? path : `${path}/`
}

export function getPrevNext(currentPath: string): { prev?: NavItem; next?: NavItem } {
  const norm = normalizePath(currentPath)
  const index = NAV.findIndex((item) => item.href === norm)
  if (index < 0) return {}
  return {
    prev: index > 0 ? NAV[index - 1] : undefined,
    next: index < NAV.length - 1 ? NAV[index + 1] : undefined,
  }
}
