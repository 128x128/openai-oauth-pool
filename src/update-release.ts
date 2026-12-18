export type Release = { version: string; asset: { url: string; digest: string; size: number } | null }

const repo = "https://github.com/128x128/openai-oauth-pool"
const api = "https://api.github.com/repos/128x128/openai-oauth-pool/releases"
const maxBody = 1024 * 1024

export function parseStableVersion(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 32 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return
  if (value.split(".").some(part => !Number.isSafeInteger(Number(part)))) return
  return value
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number), right = b.split(".").map(Number)
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1
  return 0
}

export function releasePage(version: string): string {
  if (!parseStableVersion(version)) throw new Error("Invalid version")
  return `${repo}/releases/tag/v${version}`
}

export async function fetchRelease(version: string | undefined, options: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<Release | null> {
  if (version !== undefined && !parseStableVersion(version)) throw new Error("Invalid version")
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (options.signal?.aborted) abort()
  options.signal?.addEventListener("abort", abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("Release check timed out")) }, 5000)
    timer.unref?.()
  })
  try {
    return await Promise.race([timeout, (async () => {
      const response = await (options.fetch ?? fetch)(version === undefined ? `${api}/latest` : `${api}/tags/v${version}`, {
        signal: controller.signal, redirect: "error", credentials: "omit", headers: { Accept: "application/vnd.github+json" },
      })
      if (response.status === 404) return null
      if (!response.ok || !response.body) throw new Error("Release metadata unavailable")
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          size += part.value.byteLength
          if (size > maxBody) throw new Error("Release metadata too large")
          chunks.push(part.value)
        }
      } finally { reader.releaseLock() }
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
      if (!data || typeof data !== "object") throw new Error("Invalid release metadata")
      const release = data as Record<string, unknown>
      const tag = typeof release.tag_name === "string" && release.tag_name.startsWith("v") ? parseStableVersion(release.tag_name.slice(1)) : undefined
      if (!tag || (version !== undefined && tag !== version) || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) throw new Error("Invalid release metadata")
      const name = `openai-oauth-pool-${tag}.zip`
      const url = `${repo}/releases/download/v${tag}/${name}`
      const matches = release.assets.filter((item: unknown) => item && typeof item === "object" && (item as Record<string, unknown>).name === name)
      const item = matches.length === 1 ? matches[0] as Record<string, unknown> : undefined
      const digest = typeof item?.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(item.digest) ? item.digest.slice(7) : undefined
      const asset = item && item.browser_download_url === url && digest && typeof item.size === "number" && Number.isSafeInteger(item.size) && item.size > 0
        ? { url, digest, size: item.size } : null
      return { version: tag, asset }
    })()])
  } finally {
    clearTimeout(timer)
    controller.abort()
    options.signal?.removeEventListener("abort", abort)
  }
}
