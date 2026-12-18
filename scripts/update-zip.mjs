import { createHash } from "node:crypto"
import { crc32, inflateRawSync } from "node:zlib"
import { compareVersions, parseStableVersion, releasePage } from "../src/update-release.ts"

export const name = "openai-oauth-pool"
const minVersion = "0.3.0"
const MiB = 1024 * 1024
const maxZip = 8 * MiB
const maxFile = 8 * MiB
const maxExpanded = 24 * MiB
const maxEntries = 128
const redirects = new Set([301, 302, 303, 307, 308])
const mirrors = new Set(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"])
const required = [
  "package.json", "package-lock.json", "README.md", "docs/panel.png", "gui/plugin.toml",
  "gui/init.js", "gui/overview.js", "gui/text.js",
  "src/history.ts", "src/index.ts", "src/pool.ts", "src/priority.ts", "src/quota.ts", "src/rpc.ts",
  "src/schedule.ts", "src/subscription.ts", "src/telemetry.ts", "src/update.ts", "src/update-release.ts",
  "scripts/update.mjs", "scripts/update-install.mjs", "scripts/update-zip.mjs",
]
const portableStem = "[a-z0-9][a-z0-9_-]{0,62}"
const allowed = new RegExp(`^(?:src/${portableStem}\\.ts|gui/${portableStem}\\.js|scripts/update(?:[a-z0-9_-]{0,56})\\.mjs)(?![\\s\\S])`)
const device = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export function updateVersion(value) {
  const version = parseStableVersion(value)
  if (!version || version.trim() !== version || compareVersions(version, minVersion) < 0) {
    throw new Error(`Automatic updates require an exact stable version (${minVersion} or later)`)
  }
  return version
}

export async function downloadZip(release, { fetch: request = fetch, signal } = {}) {
  const version = updateVersion(release?.version)
  const asset = release.asset
  const initial = `${releasePage(version).replace("/tag/", "/download/")}/${name}-${version}.zip`
  if (!asset || asset.url !== initial || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      asset.size > maxZip || typeof asset.digest !== "string" || !/^[0-9a-f]{64}$/.test(asset.digest) ||
      asset.digest.length !== 64) {
    throw new Error(`No supported official ZIP with a GitHub SHA-256 digest for ${version}`)
  }
  const timeout = AbortSignal.timeout(30_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  let url = initial
  for (let hop = 0; hop <= 3; hop++) {
    requestSignal.throwIfAborted()
    const response = await request(url, {
      redirect: "manual", signal: requestSignal,
      headers: { "Accept-Encoding": "identity", Accept: "application/octet-stream" },
    })
    if (redirects.has(response.status)) {
      void response.body?.cancel().catch(() => {})
      const location = response.headers.get("location")
      const next = URL.parse(location ?? "")
      if (hop === 3 || !next || !mirrors.has(next.origin) || next.href !== location ||
          next.username || next.password || next.hash || location.includes("#") ||
          location.includes("\\") || next.pathname === "/") {
        throw new Error("Untrusted ZIP download redirect")
      }
      url = next.href
      continue
    }
    const length = response.headers.get("content-length")
    const encoding = response.headers.get("content-encoding")
    if (response.status !== 200 || !response.body || (length !== null && length !== String(asset.size)) ||
        (encoding !== null && encoding !== "identity")) {
      void response.body?.cancel().catch(() => {})
      throw new Error("Unexpected ZIP download response")
    }
    const bytes = Buffer.alloc(asset.size)
    const hash = createHash("sha256")
    const reader = response.body.getReader()
    let offset = 0
    try {
      for (;;) {
        requestSignal.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        if (value.byteLength > bytes.length - offset) throw new Error("ZIP download exceeds the GitHub asset size")
        bytes.set(value, offset)
        hash.update(value)
        offset += value.byteLength
      }
      requestSignal.throwIfAborted()
    } finally {
      void reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    if (offset !== bytes.length || hash.digest("hex") !== asset.digest) throw new Error("ZIP size or SHA-256 does not match GitHub")
    return bytes
  }
  throw new Error("Too many ZIP redirects")
}

function insist(condition, reason) {
  if (!condition) throw new Error(`Invalid official ZIP: ${reason}`)
}

// Accept the release builder's small ZIP subset. Walk the central directory and
// verify each corresponding local record before inflating or writing any file.
// No ZIP64, descriptors, extras, comments, explicit directories or trailing data.
export function readZip(bytes, version) {
  updateVersion(version)
  const root = `${name}-${version}/`
  insist(bytes.length >= 22 && bytes.length <= maxZip, "archive size")
  const u16 = i => bytes.readUInt16LE(i)
  const u32 = i => bytes.readUInt32LE(i)
  const end = bytes.length - 22
  insist(u32(end) === 0x06054b50 && u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 20) === 0, "end record")
  const count = u16(end + 10)
  const central = u32(end + 16)
  insist(count > 0 && count <= maxEntries && count === u16(end + 8) &&
    central + u32(end + 12) === end, "central directory bounds")
  const entries = new Map()
  let cursor = central
  let total = 0
  for (let i = 0; i < count; i++) {
    insist(cursor + 46 <= end && u32(cursor) === 0x02014b50, "central record")
    const madeBy = u16(cursor + 4) >>> 8
    const needed = u16(cursor + 6)
    const flags = u16(cursor + 8)
    const method = u16(cursor + 10)
    const crc = u32(cursor + 16)
    const compressed = u32(cursor + 20)
    const size = u32(cursor + 24)
    const length = u16(cursor + 28)
    const offset = u32(cursor + 42)
    const attributes = u32(cursor + 38)
    const unixType = (attributes >>> 16) & 0xf000
    insist((madeBy === 0 || madeBy === 3) && needed <= 20 && (flags & ~0x806) === 0 &&
      ((method === 0 && compressed === size && !(flags & 6)) || method === 8) &&
      u16(cursor + 30) === 0 && u16(cursor + 32) === 0 && u16(cursor + 34) === 0 &&
      // Reject DOS directory/volume/device/reparse attributes and nonregular Unix types.
      (attributes & 0xffde) === 0 && (unixType === 0 || unixType === 0x8000) &&
      ((attributes >>> 16) & 0xe00) === 0, "unsupported ZIP entry type or feature")
    const next = cursor + 46 + length
    insist(length > 0 && length <= 160 && next <= end, "entry name bounds")
    const raw = bytes.subarray(cursor + 46, next)
    const full = raw.toString("latin1")
    const path = full.slice(root.length)
    insist(full.startsWith(root) && (required.includes(path) || allowed.test(path)) &&
      !path.split("/").some(part => device.test(part)) && !entries.has(path), "unexpected, duplicate or unsafe entry name")
    total += size
    insist(size <= maxFile && total <= maxExpanded, "expanded size limit")
    insist(offset + 30 + length + compressed <= central && u32(offset) === 0x04034b50, "local record bounds")
    insist(u16(offset + 4) === needed && u16(offset + 6) === flags &&
      u16(offset + 8) === method && u32(offset + 10) === u32(cursor + 12) &&
      u32(offset + 14) === crc && u32(offset + 18) === compressed && u32(offset + 22) === size &&
      u16(offset + 26) === length && u16(offset + 28) === 0 &&
      bytes.subarray(offset + 30, offset + 30 + length).equals(raw), "local and central records disagree")
    entries.set(path, { method, crc, size, offset, start: offset + 30 + length, end: offset + 30 + length + compressed })
    cursor = next
  }
  insist(cursor === end && required.every(path => entries.has(path)), "missing required files or extra directory data")
  const files = new Map()
  cursor = 0
  for (const [path, entry] of [...entries].sort((a, b) => a[1].offset - b[1].offset)) {
    insist(entry.offset === cursor, "overlapping or unlisted local records")
    cursor = entry.end
    const input = bytes.subarray(entry.start, entry.end)
    let data = input
    if (entry.method === 8) {
      try {
        const inflated = inflateRawSync(input, { maxOutputLength: Math.max(1, entry.size), info: true })
        insist(inflated.engine.bytesWritten === input.length, "extra compressed entry data")
        data = inflated.buffer
      } catch {
        throw new Error("Invalid official ZIP: bad or oversized deflate stream")
      }
    }
    insist(data.length === entry.size && crc32(data) === entry.crc, "entry size or CRC does not match")
    files.set(path, data)
  }
  insist(cursor === central, "unlisted local data")
  validateMetadata(files, version)
  return files
}

const pkgName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const pkgVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/
const ranges = /^[0-9 .<>=~^|*xX]+(?![\s\S])/
const depsFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
const rootKeys = ["name", "version", "description", "private", "type", "engines", "exports", "scripts", "overrides", ...depsFields]
const lockKeys = ["version", "resolved", "integrity", "engines", "license", "bin", "funding", "dev", "optional", "devOptional",
  "peer", "peerDependenciesMeta", "deprecated", "os", "cpu", "libc", "hasInstallScript", ...depsFields]
const exports = { ".": "./src/index.ts", "./rpc": "./src/rpc.ts", "./gui-experimental": "./gui/plugin.toml" }
const safeName = value => value.trim() === value && pkgName.test(value) && !value.split("/").some(segment => device.test(segment))
const safeRange = value => typeof value === "string" && value.length <= 128 && ranges.test(value) && /[0-9*xX]/.test(value)

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function onlyKeys(value, keys) {
  return object(value) && Object.keys(value).every(key => keys.includes(key))
}

function sameMap(left, right) {
  return object(left) && object(right) && Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every(key => Object.hasOwn(right, key) && left[key] === right[key])
}

function validateDeps(value) {
  for (const key of depsFields) {
    if (!Object.hasOwn(value, key)) continue
    insist(object(value[key]) && Object.entries(value[key]).every(([dep, range]) => safeName(dep) && safeRange(range)),
      "nonregistry or unsupported dependency specifier")
  }
}

function validateOverrides(value, depth = 0) {
  insist(depth < 8 && object(value), "unsafe npm overrides")
  for (const [dep, range] of Object.entries(value)) {
    insist(safeName(dep), "unsafe npm override name")
    if (!safeRange(range)) validateOverrides(range, depth + 1)
  }
}

function json(bytes) {
  return JSON.parse(decoder.decode(bytes), (key, value) => {
    insist(key !== "__proto__" && key !== "constructor" && key !== "prototype", "unsafe JSON key")
    return value
  })
}

export function installedVersion(bytes) {
  const pkg = json(bytes)
  if (pkg?.name !== name) throw new Error("The running updater is not in an OpenAI OAuth Pool installation")
  return updateVersion(pkg.version)
}

function lockSlot(path) {
  const parts = path.split("/")
  let leaf
  for (let i = 0; i < parts.length;) {
    if (parts[i++] !== "node_modules" || i >= parts.length) return
    leaf = parts[i++]
    if (leaf.startsWith("@")) {
      if (i >= parts.length) return
      leaf += `/${parts[i++]}`
    }
    if (!safeName(leaf) || leaf === "node_modules") return
  }
  return leaf
}

function validateMetadata(files, version) {
  const pkg = json(files.get("package.json"))
  insist(onlyKeys(pkg, rootKeys) && pkg.name === name && pkg.version === version && pkg.private === true &&
    pkg.type === "module" && sameMap(pkg.exports, exports) && !Object.hasOwn(pkg, "optionalDependencies") &&
    !Object.hasOwn(pkg, "peerDependencies"), "package identity, entrypoints, or npm configuration")
  validateDeps(pkg)
  if (Object.hasOwn(pkg, "overrides")) validateOverrides(pkg.overrides)

  const lock = json(files.get("package-lock.json"))
  insist(onlyKeys(lock, ["name", "version", "lockfileVersion", "requires", "packages"]) &&
    lock.name === name && lock.version === version && lock.lockfileVersion === 3 && lock.requires === true &&
    object(lock.packages), "package lock identity or format")
  const root = lock.packages[""]
  insist(onlyKeys(root, ["name", "version", "engines", ...depsFields]) &&
    root.name === name && root.version === version, "package lock root")
  validateDeps(root)
  for (const key of depsFields) {
    insist((!Object.hasOwn(pkg, key) && !Object.hasOwn(root, key)) || sameMap(pkg[key], root[key]),
      "package and lock dependencies disagree")
  }
  for (const [path, record] of Object.entries(lock.packages)) {
    if (!path) continue
    const dep = lockSlot(path)
    insist(dep && onlyKeys(record, lockKeys) && typeof record.version === "string" &&
      record.version.trim() === record.version && pkgVersion.test(record.version), "unsafe npm lock entry")
    insist(record.resolved === `https://registry.npmjs.org/${dep}/-/${dep.split("/").at(-1)}-${record.version}.tgz` &&
      typeof record.integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(record.integrity) &&
      record.integrity.length === 95, "nonregistry tarball or missing lock integrity")
    validateDeps(record)
  }

  // The shipped manifest has no configurable script path: Rune loads gui/init.js.
  // Accept its simple, unambiguous single-line declarations and store tables only.
  const manifest = new Map()
  let store = false
  for (const line of decoder.decode(files.get("gui/plugin.toml")).split(/\r?\n/)) {
    const text = line.trim()
    if (!text || text.startsWith("#")) continue
    if (text === "[[stores]]" && !store) { store = true; continue }
    if (store) {
      insist(store === true && text === 'name = "language"', "unsupported GUI manifest store")
      store = "complete"
      continue
    }
    const field = /^(id|name|version|contract|description) = "([^"\\\x00-\x1f]*)"$/.exec(text)
    if (field && !manifest.has(field[1])) manifest.set(field[1], field[2])
    else if (text === 'capabilities = ["server-write"]' && !manifest.has("capabilities")) manifest.set("capabilities", true)
    else insist(false, "unsupported GUI manifest field or entrypoint")
  }
  insist(manifest.size === 6 && manifest.get("id") === name && manifest.get("version") === version &&
    store === "complete", "GUI manifest identity or shape")
}
