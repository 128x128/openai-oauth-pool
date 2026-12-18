import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { realpath } from "node:fs"
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { promisify } from "node:util"
import { zipSync } from "fflate"
// @ts-expect-error The native Node CLI helpers are JavaScript, not project TS modules.
import { checkPrivileges, installedRoot, installUpdate } from "../scripts/update-install.mjs"
// @ts-expect-error See above.
import { downloadZip, readZip } from "../scripts/update-zip.mjs"

const name = "openai-oauth-pool"
const current = "0.3.0"
const next = "0.3.1"
const repo = "https://github.com/128x128/openai-oauth-pool"
const api = "https://api.github.com/repos/128x128/openai-oauth-pool/releases/tags/v"
const url = (version: string) => `${repo}/releases/download/v${version}/${name}-${version}.zip`
const nativePath = promisify(realpath.native)
const stringify = (value: unknown) => `${JSON.stringify(value)}\n`
type Package = ReturnType<typeof packageFiles>
type Entries = Record<string, Buffer>

function packageFiles(version: string) {
  const dependencies = { example: "^1.0.0" }
  const identity = { name, version }
  const pkg = {
    ...identity, private: true, type: "module", dependencies,
    exports: { ".": "./src/index.ts", "./rpc": "./src/rpc.ts", "./gui-experimental": "./gui/plugin.toml" },
    scripts: { postinstall: "never-execute-this" },
  }
  const lock = {
    ...identity, lockfileVersion: 3, requires: true,
    packages: {
      "": { ...identity, dependencies },
      "node_modules/example": {
        version: "1.0.0", resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
        integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
      },
    },
  }
  const manifest = [
    "# Some comment", `id = "${name}"`, 'name = "OpenAI Pool"', `version = "${version}"`, 'contract = "1.20"',
    'description = "Example"', 'capabilities = ["server-write"]', "", "[[stores]]", 'name = "language"', "",
  ].join("\n")
  return { pkg, lock, manifest }
}

function entries(version: string, metadata: Package = packageFiles(version)): Entries {
  return Object.fromEntries(Object.entries({
    "package.json": stringify(metadata.pkg), "package-lock.json": stringify(metadata.lock), "gui/plugin.toml": metadata.manifest,
    "README.md": `Readme for ${version}\n`, "docs/panel.png": Buffer.of(0xff, 0x00, 0x84), "gui/init.js": "init",
    "gui/overview.js": "overview", "gui/text.js": "text", "src/index.ts": `server for ${version}`,
    "src/rpc.ts": "rpc", "src/update-release.ts": "release metadata", "scripts/update.mjs": "helper",
    "scripts/update-install.mjs": "installer", "scripts/update-zip.mjs": "archive",
    ...Object.fromEntries(["history", "pool", "priority", "quota", "schedule", "subscription", "telemetry", "update"]
      .map(module => [`src/${module}.ts`, module])),
  }).map(([path, value]) => [path, Buffer.from(value)]))
}

function zip(version: string, files = entries(version)) {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path, data]) => [`${name}-${version}/${path}`, data]))))
}

function release(version: string, bytes: Buffer) {
  return { version, asset: { url: url(version), size: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") } }
}

function fakeGitHub({ old = zip(current), newer = zip(next) } = {}) {
  const releases = new Map([[current, old], [next, newer]])
  const calls: string[] = []
  const fetch: typeof globalThis.fetch = async (input, options) => {
    assert.equal(typeof input, "string")
    const request = String(input)
    calls.push(request)
    for (const [version, bytes] of releases) {
      if (request === `${api}${version}`) {
        assert.equal(options?.redirect, "error")
        const { asset } = release(version, bytes)
        return Response.json({
          tag_name: `v${version}`, draft: false, prerelease: false,
          assets: [{ name: `${name}-${version}.zip`, browser_download_url: asset.url, digest: `sha256:${asset.digest}`, size: asset.size }],
        })
      }
      if (request === url(version)) {
        assert.equal(options?.redirect, "manual")
        return new Response(new Uint8Array(bytes))
      }
    }
    assert.fail(`Unexpected request: ${request}`)
  }
  return { fetch, calls }
}

async function fixture(t: TestContext) {
  const parent = await nativePath(await mkdtemp(join(tmpdir(), "openai-pool-update-test-")))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, name)
  await mkdir(root)
  for (const [entry, value] of Object.entries(entries(current))) {
    const path = join(root, ...entry.split("/"))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, value)
  }
  await mkdir(join(root, "node_modules"))
  await writeFile(join(root, "node_modules", "retain-me"), "original dependency contents")
  return { parent, root }
}

async function versionAt(root: string) {
  return JSON.parse(await readFile(join(root, "package.json"), "utf8")).version
}

const makeModules = async (stage: string) => { await mkdir(join(stage, "node_modules")) }
const unexpected = () => assert.fail("This step must not run")

test("valid official ZIPs install in isolation and keep the original tree and node_modules", async t => {
  const { root, parent } = await fixture(t)
  const { fetch, calls } = fakeGitHub()
  const npm = async (stage: string, scratch: string) => {
    const container = dirname(stage)
    assert.equal(dirname(container), parent)
    assert.equal(dirname(scratch), container)
    assert.deepEqual((await readdir(container)).sort(), ["npm", "stage"])
    assert.equal(await versionAt(root), current)
    assert.equal(await versionAt(stage), next)
    await makeModules(stage)
  }
  let announced = ""
  const result = await installUpdate(root, next, {
    fetch, npm, rename, onBackup: async (path: string, stage: string, recovery: string) => {
      assert.equal(await versionAt(root), current)
      assert.equal(path, join(dirname(stage), "backup"))
      assert.equal(recovery, join(dirname(stage), "recovery.txt"))
      assert.deepEqual(JSON.parse(await readFile(join(parent, `.${name}.update-lock`), "utf8")), { recovery })
      const contents = await readFile(recovery, "utf8")
      assert(contents.includes(`Original version: ${current}`))
      assert(contents.includes(`Target version: ${next}`))
      for (const recorded of [root, path, stage]) assert(contents.includes(JSON.stringify(recorded)))
      announced = path
    },
  })
  assert.equal(result.version, next)
  assert.deepEqual(result.cleanup, [])
  assert.equal(await versionAt(root), next)
  assert.equal(announced, result.backup)
  assert.equal(await versionAt(result.backup), current)
  assert.equal(await readFile(join(result.backup, "node_modules", "retain-me"), "utf8"), "original dependency contents")
  assert.deepEqual((await readdir(dirname(result.backup))).sort(), ["backup", "recovery.txt"])
  await assert.rejects(lstat(join(parent, `.${name}.update-lock`)), { code: "ENOENT" })
  assert.deepEqual(calls, [`${api}${current}`, url(current), `${api}${next}`, url(next)])
})

test("helper refuses redirected invocation and a Git marker in any ancestor", async t => {
  const { root, parent } = await fixture(t)
  const helper = join(root, "scripts", "update.mjs")
  assert.equal(await installedRoot(helper, helper), root)
  const alias = join(parent, "alias")
  await symlink(root, alias, "junction")
  await assert.rejects(installedRoot(helper, join(alias, "scripts", "update.mjs")), /canonical/)
  await assert.rejects(installUpdate(alias, next, { fetch: unexpected, npm: unexpected }), /canonical/)
  await writeFile(join(parent, ".git"), "gitdir: elsewhere")
  await assert.rejects(installedRoot(helper, helper), /Git working tree/)
  await assert.rejects(installUpdate(root, next, { fetch: unexpected, npm: unexpected }), /Git working tree/)
  await rm(join(parent, ".git"))
  await symlink(alias, join(parent, ".git"), "junction")
  await assert.rejects(installedRoot(helper, helper), /Git working tree/)
})

test("POSIX elevation and writable install parents are rejected", async t => {
  for (const [uid, euid] of [[0, 0], [1000, 0], [1000, 1001]]) {
    assert.throws(() => checkPrivileges(uid, euid), /normal user/)
  }
  assert.doesNotThrow(() => checkPrivileges(1000, 1000))
  if (process.platform !== "win32") {
    const { parent, root } = await fixture(t)
    await chmod(parent, 0o770)
    await assert.rejects(installUpdate(root, next, { fetch: unexpected, npm: unexpected }), /Group\/world-writable/)
  }
})

test("public CLI cannot run unattended, even on a synthetic installation", async t => {
  const { root } = await fixture(t)
  for (const path of ["scripts/update.mjs", "scripts/update-install.mjs", "scripts/update-zip.mjs", "src/update-release.ts"]) {
    await copyFile(new URL(`../${path}`, import.meta.url), join(root, ...path.split("/")))
  }
  const result = spawnSync(process.execPath, ["scripts/update.mjs", next], {
    cwd: root, input: `${next}\n`, encoding: "utf8", timeout: 5000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /interactive terminal/)
  assert.equal(await versionAt(root), current)
})

test("invalid versions and non-pristine installations are rejected before npm runs", async t => {
  const cases: Array<[string, (root: string) => Promise<unknown>, RegExp]> = [
    ["changed file", root => writeFile(join(root, "README.md"), "x".repeat(entries(current)["README.md"].length)), /does not match/],
    ["extra file", root => writeFile(join(root, ".npmrc"), "ignore-scripts=false\n"), /Unexpected installation entry/],
    ["missing file", root => rm(join(root, "src", "rpc.ts")), /missing files/],
    ["hard-linked file", root => link(join(root, "src", "rpc.ts"), join(root, "node_modules", "alias")), /canonical/],
    ["junction node_modules", async root => {
      await rename(join(root, "node_modules"), join(dirname(root), "modules"))
      await symlink(join(dirname(root), "modules"), join(root, "node_modules"), "junction")
    }, /canonical/],
  ]
  for (const [label, change, error] of cases) await t.test(label, async t => {
    const { root } = await fixture(t)
    await change(root)
    const { fetch } = fakeGitHub()
    await assert.rejects(installUpdate(root, next, { fetch, npm: unexpected, rename: unexpected }), error)
  })
  const { root } = await fixture(t)
  for (const version of [current, "0.2.0", "latest", "v0.3.1", "00.3.1", "0.3.1\n", "0.3.1-beta.0"]) {
    await assert.rejects(installUpdate(root, version, { fetch: unexpected, npm: unexpected }), /exact stable|not newer/)
  }
})

test("a concurrent updater and a modified tree at the mutation boundary are refused", async t => {
  const { root, parent } = await fixture(t)
  const { fetch } = fakeGitHub()
  const npm = async (stage: string) => {
    await assert.rejects(installUpdate(root, next, { fetch: unexpected, npm: unexpected }), /lock/)
    await makeModules(stage)
    await writeFile(join(root, "README.md"), "changed!")
  }
  await assert.rejects(installUpdate(root, next, { fetch, npm, rename: unexpected }), /installation path|does not match/i)
  assert.equal(await versionAt(root), current)
  assert.deepEqual(await readdir(parent), [name])
})

test("a late Git marker or a replaced staging container prevents mutation", async t => {
  await t.test("late ancestor Git marker", async t => {
    const { root, parent } = await fixture(t)
    const { fetch } = fakeGitHub()
    const onBackup = () => mkdir(join(parent, ".git"))
    await assert.rejects(installUpdate(root, next, { fetch, npm: makeModules, rename: unexpected, onBackup }), /Git working tree/)
    assert.equal(await versionAt(root), current)
  })
  await t.test("cleanup does not remove a replacement container", async t => {
    const { root } = await fixture(t)
    const { fetch } = fakeGitHub()
    let marker = ""
    const onBackup = async (backup: string) => {
      const container = dirname(backup)
      await rename(container, `${container}.moved`)
      await mkdir(container)
      marker = join(container, "do-not-remove")
      await writeFile(marker, "keep")
    }
    await assert.rejects(installUpdate(root, next, { fetch, npm: makeModules, rename: unexpected, onBackup }),
      /Updater container changed.*Could not clean up/)
    assert.equal(await readFile(marker, "utf8"), "keep")
    assert.equal(await versionAt(root), current)
  })
})

test("npm failure and the first rename failure preserve the original", async t => {
  const { root, parent } = await fixture(t)
  const { fetch } = fakeGitHub()
  const fail = async () => { throw new Error("Injected failure") }
  await assert.rejects(installUpdate(root, next, { fetch, npm: fail, rename: unexpected }), /Injected failure/)
  assert.deepEqual(await readdir(parent), [name])
  await assert.rejects(installUpdate(root, next, { fetch, npm: makeModules, rename: fail }), /other processes or terminals/)
  assert.deepEqual(await readdir(parent), [name])
  assert.equal(await versionAt(root), current)
})

test("replacement failure rolls back; a failed rollback keeps a recoverable original", async t => {
  for (const rollbackFails of [false, true]) await t.test(`rollbackFails=${rollbackFails}`, async t => {
    const { root, parent } = await fixture(t)
    const lock = join(parent, `.${name}.update-lock`)
    const { fetch } = fakeGitHub()
    let backup = ""
    let stage = ""
    const fakeRename = async (from: string, to: string) => {
      if (from === root) {
        backup = to
        await rename(from, to)
      } else if (from === backup && !rollbackFails) {
        await rename(from, to)
      } else {
        if (from !== backup) stage = from
        throw new Error("Injected rename failure")
      }
    }
    const historical = join(parent, ".openai-oauth-pool-update-historical")
    const earlier = join(historical, "recovery.txt")
    if (rollbackFails) {
      await mkdir(historical)
      await writeFile(earlier, "Older recovery instructions")
    }
    const operation = installUpdate(root, next, { fetch, npm: makeModules, rename: fakeRename })
    if (rollbackFails) {
      await assert.rejects(operation, (error: Error) => error.message.includes(JSON.stringify(backup)) &&
        error.message.includes(JSON.stringify(stage)) && /rollback failed/.test(error.message))
      await assert.rejects(lstat(root), { code: "ENOENT" })
      assert.equal(await versionAt(backup), current)
      assert.equal(await versionAt(stage), next)
      assert.deepEqual((await readdir(dirname(backup))).sort(), ["backup", "recovery.txt", "stage"])
      const recovery = join(dirname(backup), "recovery.txt")
      assert.deepEqual(JSON.parse(await readFile(lock, "utf8")), { recovery })
      assert.equal(await readFile(earlier, "utf8"), "Older recovery instructions")
    } else {
      await assert.rejects(operation, /original installation was restored/)
      assert.equal(await versionAt(root), current)
      await assert.rejects(lstat(lock), { code: "ENOENT" })
      assert.deepEqual(await readdir(parent), [name])
    }
  })
})

test("downloads bind to GitHub's exact ZIP size and SHA-256, with bounded allowlisted redirects", async () => {
  const bytes = zip(next)
  const info = release(next, bytes)
  const mirror = "https://release-assets.githubusercontent.com/file?signature=abcd"
  const reply = (data = bytes) => new Response(new Uint8Array(data))
  const withRedirect = (location: string): typeof fetch => async request => request === url(next)
    ? new Response(null, { status: 302, headers: { Location: location } }) : reply()
  assert.deepEqual(await downloadZip(info, { fetch: withRedirect(mirror) }), bytes)
  for (const target of [
    "https://objects.githubusercontent.com.evil.example/a", "https://github.com/unrelated", "http://objects.githubusercontent.com/a",
    "https://user@objects.githubusercontent.com/a", "https://objects.githubusercontent.com:443/a", "https://objects.githubusercontent.com/a#",
    "/relative", "https://objects.githubusercontent.com/a\\b",
  ]) await assert.rejects(downloadZip(info, { fetch: withRedirect(target) }), /Untrusted ZIP download redirect/)
  await assert.rejects(downloadZip(info, { fetch: async () => new Response(null, { status: 302, headers: { Location: mirror } }) }), /redirect/)
  await assert.rejects(downloadZip(info, { fetch: async () => reply(bytes.subarray(1)) }), /size or SHA-256/)
  await assert.rejects(downloadZip(info, { fetch: async () => reply(Buffer.concat([bytes, bytes])) }), /exceeds/)
  await assert.rejects(downloadZip({ ...info, asset: { ...info.asset, digest: "a".repeat(64) } }, { fetch: async () => reply() }), /SHA-256/)
  await assert.rejects(downloadZip({ ...info, asset: { ...info.asset, url: mirror } }, { fetch: unexpected }), /No supported official ZIP/)
})

test("ZIPs reject source layout, aliases, duplicate files, special entries and forged sizes", () => {
  for (const path of [
    "src/../rpc.ts", "src/rpc.ts:alternate", "src/NUL.ts", "src/com1.ts", "src/RPC.ts", "src/rpc.ts.",
    "src/rpc.ts\r", "src\\more.ts", "src/é.ts", ".git/config", ".npmrc", "node_modules/a.js", "gui/nested/file.js",
  ]) {
    assert.throws(() => readZip(zip(next, { ...entries(next), [path]: Buffer.from("extra") }), next), /unsafe entry name/)
  }
  assert.throws(() => readZip(zip(current), next), /unsafe entry name/)
  const missing = entries(next)
  delete missing["scripts/update.mjs"]
  assert.throws(() => readZip(zip(next, missing), next), /missing required files/)
  assert.throws(() => readZip(zip(next, { ...entries(next), "src/large.ts": Buffer.alloc(8 * 1024 * 1024 + 1) }), next), /expanded size/)
  const central = (bytes: Buffer) => bytes.readUInt32LE(bytes.length - 6)
  const linked = zip(next)
  linked.writeUInt16LE(0xa1ff, central(linked) + 40)
  assert.throws(() => readZip(linked, next), /entry type/)
  const badSize = zip(next)
  badSize.writeUInt32LE(1, central(badSize) + 24)
  badSize.writeUInt32LE(1, 22)
  assert.throws(() => readZip(badSize, next), /deflate stream/)
  const duplicate = zip(next, { ...entries(next), "src/a.ts": Buffer.from("A"), "src/b.ts": Buffer.from("B") })
  for (const marker of [`${name}-${next}/src/b.ts`]) {
    const first = duplicate.indexOf(marker)
    const last = duplicate.lastIndexOf(marker)
    assert.notEqual(first, last)
    for (const offset of [first, last]) duplicate[offset + marker.length - 4] = "a".charCodeAt(0)
  }
  assert.throws(() => readZip(duplicate, next), /duplicate/)
})

test("package metadata only accepts the matching entrypoints and integrity-pinned registry dependencies", () => {
  for (const change of [
    (metadata: Package) => { metadata.pkg.version = current },
    (metadata: Package) => { metadata.pkg.exports["."] = "./gui/init.js" },
    (metadata: Package) => { Object.assign(metadata.pkg, { workspaces: ["src"] }) },
    (metadata: Package) => { metadata.pkg.dependencies.example = "file:./another-package" },
    (metadata: Package) => { metadata.pkg.dependencies.example = "git+https://github.com/another/repo" },
    (metadata: Package) => { metadata.pkg.dependencies.example = "npm:another-package@1.2.3" },
    (metadata: Package) => { metadata.lock.packages["node_modules/example"].resolved = "https://registry.npmjs.org.evil.example/example" },
    (metadata: Package) => { metadata.lock.packages["node_modules/example"].integrity = "sha1-a" },
    (metadata: Package) => { Object.assign(metadata.lock.packages["node_modules/example"], { link: true }) },
    (metadata: Package) => { metadata.manifest += 'name = "language"\n' },
    (metadata: Package) => { metadata.manifest = metadata.manifest.replace(`version = "${next}"`, `version = "${current}"`) },
  ]) {
    const metadata = packageFiles(next)
    change(metadata)
    assert.throws(() => readZip(zip(next, entries(next, metadata)), next), /Invalid official ZIP/)
  }
})
