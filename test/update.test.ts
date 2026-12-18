import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { compareVersions, fetchRelease, parseStableVersion, releasePage } from "../src/update-release.ts"
import { checkUpdate, installReason, queueUpdateCheck } from "../src/update.ts"

const name = "openai-oauth-pool-2.0.0.zip"
const url = `https://github.com/128x128/openai-oauth-pool/releases/download/v2.0.0/${name}`
const metadata = () => ({
  tag_name: "v2.0.0", draft: false, prerelease: false,
  assets: [{ name, browser_download_url: url, digest: `sha256:${"a".repeat(64)}`, size: 123 }],
})
const response = (value: unknown) => new Response(JSON.stringify(value))
const fake = (value: unknown): typeof fetch => async () => response(value)

test("stable versions are canonical and bounded", () => {
  for (const value of ["v1.2.3", "01.2.3", "1.2.3-rc", "1.2.3+build", "9007199254740992.0.0", null]) {
    assert.equal(parseStableVersion(value), undefined)
  }
  assert.equal(parseStableVersion("1.2.3"), "1.2.3")
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1)
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0)
  assert.equal(releasePage("2.0.0"), "https://github.com/128x128/openai-oauth-pool/releases/tag/v2.0.0")
  assert.throws(() => releasePage("2.0.0/evil"))
})

test("release metadata is bounded and strictly validated", async () => {
  assert.deepEqual(await fetchRelease(undefined, { fetch: fake(metadata()) }), {
    version: "2.0.0", asset: { url, digest: "a".repeat(64), size: 123 },
  })
  assert.equal(await fetchRelease(undefined, { fetch: async () => new Response(null, { status: 404 }) }), null)
  await assert.rejects(fetchRelease("1.0.0", { fetch: fake(metadata()) }))
  await assert.rejects(fetchRelease(undefined, { fetch: fake({ ...metadata(), prerelease: true }) }))
  await assert.rejects(fetchRelease(undefined, { fetch: async () => new Response("{") }))
  await assert.rejects(fetchRelease(undefined, { fetch: async () => new Response("x".repeat(1024 * 1024 + 1)) }))
  for (const asset of [
    { ...metadata().assets[0], browser_download_url: `${url}?token=secret` },
    { ...metadata().assets[0], digest: `sha256:${"A".repeat(64)}` },
    { ...metadata().assets[0], name: "wrong.zip" },
  ]) {
    assert.equal((await fetchRelease(undefined, { fetch: fake({ ...metadata(), assets: [asset] }) }))?.asset, null)
  }
})

test("release requests are aborted after incomplete responses", async () => {
  for (const body of [new Response("unused", { status: 404 }), new Response("unused", { status: 500 }), new Response("x".repeat(1024 * 1024 + 1))]) {
    let signal: AbortSignal | undefined
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      signal = init?.signal ?? undefined
      return body
    }
    if (body.status === 404) await fetchRelease(undefined, { fetch })
    else await assert.rejects(fetchRelease(undefined, { fetch }))
    assert.equal(signal?.aborted, true)
  }
})

test("installation detection distinguishes local releases and git files or directories", async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "pool-update-")))
  try {
    const root = join(fixture, "plugin")
    for (const dir of ["scripts", "src", "gui", "docs"]) await mkdir(join(root, dir), { recursive: true })
    for (const file of ["package.json", "package-lock.json", "README.md", "docs/panel.png", "gui/plugin.toml", "src/index.ts", "scripts/update.mjs"]) {
      await writeFile(join(root, file), "")
    }
    assert.equal(await installReason(root, fixture), undefined)
    await mkdir(join(root, "node_modules"))
    assert.equal(await installReason(root, fixture), undefined)
    for (const extra of [".github", "test"]) {
      await mkdir(join(root, extra))
      assert.equal(await installReason(root, fixture), "unsupported")
      await rm(join(root, extra), { recursive: true })
    }
    for (const extra of ["tsconfig.json", "other.txt"]) {
      await writeFile(join(root, extra), "")
      assert.equal(await installReason(root, fixture), "unsupported")
      await rm(join(root, extra))
    }
    await writeFile(join(root, ".git"), "gitdir: elsewhere")
    assert.equal(await installReason(root, fixture), "git")
    await rm(join(root, ".git"))
    await mkdir(join(fixture, ".git"))
    assert.equal(await installReason(root, fixture), "git")
    await rm(join(fixture, ".git"), { recursive: true })
    for (const file of ["package.json", "package-lock.json", "src/index.ts", "scripts/update.mjs"]) {
      await rm(join(root, file))
      assert.equal(await installReason(root, fixture), "unsupported")
      await writeFile(join(root, file), "")
    }
  } finally { await rm(fixture, { recursive: true, force: true }) }
})

test("checks share a request and throttle forced checks", async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; return response(metadata()) }
  try {
    queueUpdateCheck()
    const [a, b] = await Promise.all([checkUpdate(true), checkUpdate(true)])
    assert.equal(a.status, "available")
    assert.equal(a.version, "2.0.0")
    assert.deepEqual(a, b)
    await checkUpdate(true)
    assert.equal(calls, 1)
  } finally { globalThis.fetch = original }
})
