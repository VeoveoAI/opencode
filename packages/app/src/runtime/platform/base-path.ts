import { BasePath } from "@opencode/util/base-path"

/** The path a build is served under, such as `/opencode`, without a trailing slash; empty at the root. */
export const basePath = normalizeBasePath(BasePath.current())

export function normalizeBasePath(base: string | undefined) {
  const trimmed = (base ?? "").replace(/^\/+|\/+$/g, "")

  return trimmed ? `/${trimmed}` : ""
}

/** The browser path for an app path, such as `/opencode/new-session` for `/new-session`. */
export function withBasePath(path: string, base = normalizeBasePath(BasePath.current())) {
  if (!base) return path

  return path === "/" ? `${base}/` : `${base}${path}`
}

/** The app path for a browser path, or the path itself when it lies outside the base. */
export function stripBasePath(path: string, base = normalizeBasePath(BasePath.current())) {
  if (!base || !path.startsWith(base)) return path

  const rest = path.slice(base.length)

  if (rest.startsWith("/")) return rest

  if (rest === "" || rest.startsWith("?") || rest.startsWith("#")) return `/${rest}`

  return path
}

/** Domain routes stay mount-independent under the native base-aware router. */
export const routePath = (pathname: string) => stripBasePath(pathname)
