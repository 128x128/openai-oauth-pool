import { execFile } from "node:child_process"
import { constants, realpath } from "node:fs"
import { lstat, mkdir, mkdtemp, open, readdir, rename as move, rm, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { compareVersions, fetchRelease } from "../src/update-release.ts"
import { downloadZip, installedVersion, readZip, updateVersion } from "./update-zip.mjs"

const canonical = promisify(realpath.native)
const run = promisify(execFile)
const stat = path => lstat(path, { bigint: true })
const same = (a, b) => a.dev === b.dev && a.ino === b.ino
const sameContents = (a, b) => same(a, b) && a.size === b.size && a.mode === b.mode &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const unchanged = (a, b, message) => { if (!same(a, b)) throw new Error(message) }
const unsafe = path => new Error(`Not a canonical regular installation path: ${JSON.stringify(path)}`)

export function checkPrivileges(uid = process.getuid?.(), euid = process.geteuid?.()) {
  if (uid === 0 || euid === 0 || (uid !== undefined && euid !== undefined && uid !== euid)) {
    throw new Error("Run the updater as your normal user, without sudo or elevated privileges")
  }
}

function checkWritable(info, path) {
  if (process.platform !== "win32" && (info.mode & 0o022n) !== 0n) {
    throw new Error(`Group/world-writable installation or parent: ${JSON.stringify(path)}`)
  }
}

async function exists(path) {
  try { return await stat(path) } catch (error) {
    if (error.code === "ENOENT") return
    throw error
  }
}

async function directory(path) {
  const info = await stat(path)
  // native realpath also canonicalizes Windows 8.3 names and junction targets.
  if (!info.isDirectory() || info.isSymbolicLink() || await canonical(path) !== path) throw unsafe(path)
  return info
}

async function installation(root) {
  let info
  for (let path = root;; path = dirname(path)) {
    const current = await directory(path)
    if (path === root) info = current
    if (await exists(join(path, ".git"))) throw new Error("Automatic updates are not supported inside a Git working tree")
    if (dirname(path) === path) break
  }
  return info
}

export async function installedRoot(modulePath, invokedPath) {
  // Node resolves the main module's symlinks by default. Also check argv[1] so
  // reaching the correct helper through an alias doesn't authorize an update.
  if (typeof invokedPath !== "string" || resolve(invokedPath) !== modulePath ||
      basename(modulePath) !== "update.mjs" || basename(dirname(modulePath)) !== "scripts" ||
      await canonical(resolve(invokedPath)) !== modulePath) throw unsafe(modulePath)
  const root = dirname(dirname(modulePath))
  const info = await stat(modulePath)
  if (!info.isFile() || info.nlink !== 1n) throw unsafe(modulePath)
  await installation(root)
  return root
}

async function file(path, limit) {
  const before = await stat(path)
  if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o7000n) !== 0n ||
      await canonical(path) !== path || before.size > BigInt(limit)) throw unsafe(path)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    if (opened.nlink !== 1n || !opened.isFile() || !sameContents(before, opened)) throw unsafe(path)
    const bytes = Buffer.alloc(Number(opened.size) + 1)
    let position = 0
    while (position < bytes.length) {
      const { bytesRead } = await handle.read(bytes, position, bytes.length - position, position)
      if (!bytesRead) break
      position += bytesRead
    }
    if (position !== Number(opened.size) || !sameContents(opened, await handle.stat({ bigint: true })) ||
        !sameContents(opened, await stat(path))) throw unsafe(path)
    return bytes.subarray(0, position)
  } finally { await handle.close() }
}

export async function readInstalledVersion(root) {
  return installedVersion(await file(join(root, "package.json"), 256 * 1024))
}

function tree(files) {
  const result = new Map()
  for (const [path, expected] of files) {
    const [folder, leaf] = path.split("/")
    if (leaf) {
      if (!result.has(folder)) result.set(folder, new Map())
      result.get(folder).set(leaf, expected)
    } else result.set(path, expected)
  }
  return result
}

async function verifyTree(path, expected, isRoot = true, allowModules = true) {
  const before = await directory(path)
  const names = await readdir(path)
  let count = 0
  for (const entry of names) {
    const child = join(path, entry)
    if (isRoot && allowModules && entry === "node_modules") {
      await directory(child)
      continue
    }
    const wanted = expected.get(entry)
    if (!wanted) throw new Error(`Unexpected installation entry: ${JSON.stringify(child)}`)
    if (wanted instanceof Map) await verifyTree(child, wanted, false, false)
    else if (!(await file(child, wanted.length)).equals(wanted)) {
      throw new Error(`Installation file does not match the official ZIP: ${JSON.stringify(child)}`)
    }
    count++
  }
  if (count !== expected.size) throw new Error("Installation is missing files from the official ZIP")
  const after = await directory(path)
  if (!sameContents(before, after)) throw new Error("Installation tree changed during validation")
  return after
}

async function stageFiles(stage, files) {
  for (const [entry, value] of files) {
    const path = join(stage, ...entry.split("/"))
    if (dirname(path) !== stage) {
      try { await mkdir(dirname(path), { mode: 0o700 }) } catch (error) {
        if (error.code !== "EEXIST") throw error
      }
      await directory(dirname(path))
    }
    await writeFile(path, value, { flag: "wx", mode: 0o644 })
  }
}

async function bundledNpm() {
  const node = await canonical(process.execPath)
  const nodeDir = dirname(node)
  const npm = process.platform === "win32"
    ? join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js")
    : join(dirname(nodeDir), "lib", "node_modules", "npm", "bin", "npm-cli.js")
  const info = await exists(npm)
  if (!info?.isFile() || info.nlink !== 1n || await canonical(npm) !== npm) {
    throw new Error("No supported npm bundled with this Node.js executable; install the release manually")
  }
  return { node, nodeDir, npm }
}

async function installDependencies(stage, scratch, signal, root) {
  const { node, nodeDir, npm } = await bundledNpm()
  const inside = path => {
    const scoped = relative(root, path)
    return !scoped || (!isAbsolute(scoped) && scoped !== ".." && !scoped.startsWith(`..${sep}`))
  }
  if (inside(node) || inside(npm)) throw new Error("Run the updater with Node.js and npm installed outside the plugin")
  const user = join(scratch, "user.npmrc"), global = join(scratch, "global.npmrc")
  await writeFile(user, "", { flag: "wx", mode: 0o600 })
  await writeFile(global, "", { flag: "wx", mode: 0o600 })
  const env = {
    PATH: nodeDir, HOME: scratch, USERPROFILE: scratch, LOCALAPPDATA: scratch, APPDATA: scratch,
    TMPDIR: scratch, TMP: scratch, TEMP: scratch,
  }
  if (process.platform === "win32" && /^[a-z]:\\[^;\r\n]+$/i.test(process.env.SystemRoot ?? "")) {
    env.SystemRoot = process.env.SystemRoot
  }
  try {
    await run(node, [
      npm, "ci", "--omit=dev", "--ignore-scripts", "--workspaces=false", "--global=false", "--no-audit", "--no-fund",
      "--no-bin-links", "--no-progress", "--no-update-notifier", "--loglevel=error",
      "--registry=https://registry.npmjs.org/", "--strict-ssl=true", "--fetch-retries=0", "--fetch-timeout=20000",
      `--prefix=${stage}`, `--userconfig=${user}`, `--globalconfig=${global}`, `--cache=${join(scratch, "cache")}`,
    ], { cwd: stage, env, shell: false, windowsHide: true, signal, timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 })
  } catch {
    // A package manager's stderr can contain host details or terminal control
    // sequences. It is not needed to recover an unchanged installation.
    throw new Error("Isolated npm ci failed or timed out; install the release manually")
  }
}

async function removeOwned(path, info) {
  if (!info) return
  unchanged(info, await directory(path), "Unexpected updater directory; not removing it")
  await rm(path, { recursive: true })
}

async function syncDirectory(path) {
  if (process.platform === "win32") return // Node cannot portably flush a Windows directory handle.
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY)
  try { await handle.sync() } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) throw error
  } finally { await handle.close() }
}

async function writeRecovery(work, parent, root, backup, stage, currentVersion, targetVersion) {
  const path = join(work, "recovery.txt")
  const handle = await open(path, "wx", 0o600)
  try {
    await handle.writeFile([
      "OpenAI OAuth Pool update recovery (paths below are JSON-quoted).",
      "Close Rune, stop the local OpenCode service and ensure nothing else is using the plugin directory.",
      "If the backup exists, it contains the untouched original. Move any installed replacement out of plugin discovery",
      "and move the backup to the original path. If there is no backup, do not move staging over the original.",
      `Original version: ${currentVersion}`,
      `Target version: ${targetVersion}`,
      `Original installation: ${JSON.stringify(root)}`,
      `Original backup: ${JSON.stringify(backup)}`,
      `Staging: ${JSON.stringify(stage)}`,
      "",
    ].join("\n"))
    await handle.sync()
  } finally { await handle.close() }
  await syncDirectory(work)
  await syncDirectory(parent)
  return path
}

// The command above this layer determines root solely from its installed
// filename. The injected I/O here lets tests exercise only synthetic installs.
export async function installUpdate(root, version, {
  fetch, npm = installDependencies, rename = move, signal, expectedCurrent, onBackup = () => {},
} = {}) {
  const targetVersion = updateVersion(version)
  const parent = dirname(root)
  if (!isAbsolute(root) || root === parent) throw unsafe(root)
  const original = await installation(root)
  const parentInfo = await directory(parent)
  checkWritable(original, root)
  checkWritable(parentInfo, parent)
  if (original.dev !== parentInfo.dev) throw new Error("Installation and parent are not on the same filesystem")
  const currentVersion = await readInstalledVersion(root)
  if (expectedCurrent !== undefined && expectedCurrent !== currentVersion) throw new Error("Installed version changed after confirmation")
  if (compareVersions(targetVersion, currentVersion) <= 0) throw new Error("Requested version is not newer than the installed version")
  const lock = join(parent, `.${basename(root)}.update-lock`)
  let lockHandle
  try { lockHandle = await open(lock, "wx", 0o600) } catch (error) {
    if (error.code === "EEXIST") throw new Error(`An update is already running or left a lock at ${JSON.stringify(lock)}; inspect it first`)
    throw error
  }
  let lockInfo, work, workInfo, scratch, scratchInfo
  let preserveWork = false, preserveLock = false
  let result
  let failure
  const cleanup = []
  async function getFiles(requested) {
    const release = await fetchRelease(requested, { fetch, signal })
    if (!release || release.version !== requested) throw new Error(`Official release ${requested} not found`)
    return readZip(await downloadZip(release, { fetch, signal }), requested)
  }
  try {
    lockInfo = await lockHandle.stat({ bigint: true })
    if (!lockInfo.isFile() || lockInfo.nlink !== 1n) throw new Error("Update lock is not a regular unaliased file")
    signal?.throwIfAborted()
    const old = tree(await getFiles(currentVersion))
    unchanged(original, await verifyTree(root, old), "Installation changed during validation")
    const next = await getFiles(targetVersion)
    const expected = tree(next)
    unchanged(parentInfo, await directory(parent), "Installation parent changed")
    // Neither the staging package nor the backup is an immediate child of
    // a plugin search directory. The private sibling itself is inert.
    work = await mkdtemp(join(parent, ".openai-oauth-pool-update-"))
    workInfo = await directory(work)
    const stage = join(work, "stage")
    const backup = join(work, "backup")
    scratch = join(work, "npm")
    await mkdir(stage, { mode: 0o700 })
    await mkdir(scratch, { mode: 0o700 })
    const stageInfo = await directory(stage)
    scratchInfo = await directory(scratch)
    await stageFiles(stage, next)
    unchanged(stageInfo, await verifyTree(stage, expected, true, false), "Staging directory changed")
    await npm(stage, scratch, signal, root)
    if (!(await exists(join(stage, "node_modules")))) throw new Error("npm did not create a runtime dependency directory")
    const staged = await verifyTree(stage, expected)
    unchanged(stageInfo, staged, "Staging directory changed")
    unchanged(workInfo, await directory(work), "Updater container changed")
    unchanged(parentInfo, await directory(parent), "Installation parent changed")
    const recovery = await writeRecovery(work, parent, root, backup, stage, currentVersion, targetVersion)
    unchanged(lockInfo, await stat(lock), "Update lock changed")
    await lockHandle.writeFile(`${JSON.stringify({ recovery })}\n`)
    await lockHandle.sync()
    const lockRecord = await lockHandle.stat({ bigint: true })
    await onBackup(backup, stage, recovery)
    unchanged(original, await installation(root), "Installation changed")
    const pristine = await verifyTree(root, old)
    unchanged(original, pristine, "Installation changed before replacement")
    const finalParent = await installation(parent)
    unchanged(parentInfo, finalParent, "Installation parent changed")
    checkWritable(finalParent, parent)
    unchanged(workInfo, await directory(work), "Updater container changed")
    if (!sameContents(staged, await directory(stage))) throw new Error("Staging directory changed")
    if (lockRecord.nlink !== 1n || !sameContents(lockRecord, await stat(lock))) throw new Error("Update lock changed")
    if (await exists(backup)) throw new Error("Backup path already exists")
    const finalOriginal = await directory(root)
    checkWritable(finalOriginal, root)
    if (!sameContents(pristine, finalOriginal)) throw new Error("Installation changed before replacement")
    signal?.throwIfAborted()
    try {
      await rename(root, backup)
    } catch (error) {
      throw new Error("Could not move the original installation. Close Rune, its local service, and other processes or " +
        "terminals using the plugin directory. On Windows, try invoking the helper by its full path from another folder", { cause: error })
    }
    preserveWork = true
    try {
      await syncDirectory(work)
      await syncDirectory(parent)
      unchanged(parentInfo, await installation(parent), "Installation parent changed")
      unchanged(workInfo, await directory(work), "Updater container changed")
      unchanged(original, await directory(backup), "Backup path changed")
      if (!sameContents(staged, await directory(stage))) throw new Error("Staging directory changed")
      if (await exists(root)) throw new Error("Original path is occupied")
      await rename(stage, root)
    } catch (swapError) {
      try {
        unchanged(parentInfo, await directory(parent), "Installation parent changed")
        unchanged(workInfo, await directory(work), "Updater container changed")
        if (await exists(root)) throw new Error("Original path is occupied")
        unchanged(original, await directory(backup), "Backup path changed")
        await rename(backup, root)
      } catch {
        preserveLock = true
        throw new Error(`Replacement and rollback failed. Keep the original backup at ${JSON.stringify(backup)}. ` +
          `Staged update: ${JSON.stringify(stage)}. Recovery instructions: ${JSON.stringify(recovery)}. ` +
          `Restore the backup to ${JSON.stringify(root)} once safe.`, { cause: swapError })
      }
      preserveWork = false
      throw new Error("Replacement failed; the original installation was restored", { cause: swapError })
    }
    result = { backup, recovery, version: targetVersion }
  } catch (error) {
    failure = error
  } finally {
    if (work) {
      const path = preserveWork ? scratch : work
      try {
        unchanged(parentInfo, await directory(parent), "Installation parent changed")
        if (preserveWork) unchanged(workInfo, await directory(work), "Updater container changed")
        await removeOwned(path, preserveWork ? scratchInfo : workInfo)
      } catch { cleanup.push(path) }
    }
    try {
      await lockHandle.close()
      if (!preserveLock) {
        unchanged(parentInfo, await directory(parent), "Installation parent changed")
        if (!lockInfo) throw new Error("Lock identity unknown")
        unchanged(lockInfo, await stat(lock), "Update lock changed")
        await unlink(lock)
      }
    } catch { cleanup.push(lock) }
  }
  if (failure && cleanup.length) throw new Error(`${failure.message}. Could not clean up ${JSON.stringify(cleanup)}`, { cause: failure })
  if (failure) throw failure
  return { ...result, cleanup }
}
