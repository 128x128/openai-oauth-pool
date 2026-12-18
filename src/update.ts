import { lstat, readdir, readFile, realpath } from "node:fs/promises"
import { dirname, join, parse } from "node:path"
import { fileURLToPath } from "node:url"
import { compareVersions, fetchRelease, parseStableVersion, type Release } from "./update-release.ts"

export type Update = {
  current: string
  status: "current" | "available" | "unavailable"
  version?: string
  mode?: "local" | "manual"
  reason?: "git" | "asset" | "unsupported"
}

const root = fileURLToPath(new URL("../", import.meta.url))
let pending: Promise<Release | null> | undefined
let cached: { value: Release | null; until: number } | undefined
let lastAttempt = 0
const successTTL = 60 * 60_000
const errorTTL = 60_000
const minimumInterval = 60_000

async function latest(force: boolean): Promise<Release | null> {
  const now = Date.now()
  if (pending) return pending
  if (cached && ((!force && now < cached.until) || now - lastAttempt < minimumInterval)) return cached.value
  lastAttempt = now
  pending = fetchRelease(undefined).then(value => {
    cached = { value, until: Date.now() + successTTL }
    return value
  }, () => {
    cached = { value: null, until: Date.now() + errorTTL }
    return null
  }).finally(() => { pending = undefined })
  return pending
}

// The optional boundary lets tests isolate synthetic ancestry; production checks the filesystem root.
export async function installReason(rootPath = root, boundary?: string): Promise<"git" | "unsupported" | undefined> {
  try {
    const resolved = await realpath(rootPath)
    if (resolved !== rootPath.replace(/[\\/]$/, "")) return "unsupported"
    let path = resolved
    for (;;) {
      try { await lstat(join(path, ".git")); return "git" } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unsupported"
      }
      if (path === boundary) break
      const parent = dirname(path)
      if (parent === path || path === parse(path).root) break
      path = parent
    }
    // Preliminary shape check only; the local updater must verify provenance and all contents.
    const files = new Set(["package.json", "package-lock.json", "README.md"])
    const directories = new Set(["docs", "gui", "src", "scripts"])
    const entries = await readdir(resolved, { withFileTypes: true })
    for (const entry of entries) {
      if (files.has(entry.name) && entry.isFile()) continue
      if ((directories.has(entry.name) || entry.name === "node_modules") && entry.isDirectory()) continue
      return "unsupported"
    }
    if ([...files, ...directories].some(name => !entries.some(entry => entry.name === name))) return "unsupported"
    for (const name of ["package.json", "package-lock.json", "README.md", "docs/panel.png", "gui/plugin.toml", "src/index.ts", "scripts/update.mjs"]) {
      const file = join(resolved, name)
      if (!(await lstat(file)).isFile() || await realpath(file) !== file) return "unsupported"
    }
  } catch { return "unsupported" }
}

export async function checkUpdate(force = false): Promise<Update> {
  let current: string
  try {
    const pkg: unknown = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
    const version = pkg && typeof pkg === "object" ? parseStableVersion((pkg as Record<string, unknown>).version) : undefined
    if (!version) throw new Error("Invalid package version")
    current = version
  } catch { return { current: "unknown", status: "unavailable" } }
  const release = await latest(force)
  if (!release) return { current, status: "unavailable" }
  if (compareVersions(release.version, current) <= 0) return { current, status: "current" }
  const reason = await installReason() ?? (!release.asset ? "asset" : undefined)
  return reason
    ? { current, status: "available", version: release.version, mode: "manual", reason }
    : { current, status: "available", version: release.version, mode: "local" }
}

export function queueUpdateCheck(): void {
  void checkUpdate().catch(() => {})
}
