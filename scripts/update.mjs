import { createInterface } from "node:readline/promises"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { compareVersions, releasePage } from "../src/update-release.ts"
import { checkPrivileges, installedRoot, installUpdate, readInstalledVersion } from "./update-install.mjs"
import { updateVersion } from "./update-zip.mjs"

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("A real interactive terminal is required")
  if (process.argv.length !== 3) throw new Error("Usage: node scripts/update.mjs X.Y.Z")
  checkPrivileges()
  const version = updateVersion(process.argv[2])
  const root = await installedRoot(fileURLToPath(import.meta.url), process.argv[1])
  const current = await readInstalledVersion(root)
  if (compareVersions(version, current) <= 0) throw new Error("Requested version is not newer than the installed version")
  const interrupt = new AbortController()
  const stop = () => interrupt.abort(new Error("Update cancelled"))
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  try {
    console.log(`OpenAI OAuth Pool ${current} → ${version}\n${releasePage(version)}\nInstallation: ${JSON.stringify(root)}`)
    console.log("Before continuing, close Rune, stop the local OpenCode service, and prevent it from restarting automatically.")
    console.log("Close other terminals or applications using the plugin directory. Only an unmodified official ZIP installation can be updated.")
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    const closed = new AbortController()
    prompt.on("close", () => closed.abort())
    prompt.on("SIGINT", stop)
    try {
      const confirmation = AbortSignal.any([interrupt.signal, closed.signal, AbortSignal.timeout(120_000)])
      const answer = await prompt.question(`Confirm all of the above by typing exactly ${version}: `, { signal: confirmation })
      if (answer !== version) throw new Error("Version confirmation did not match; nothing changed")
    } finally { prompt.close() }
    // Windows may hold an open handle on the process's working directory.
    process.chdir(dirname(root))
    const { backup, cleanup } = await installUpdate(root, version, {
      signal: interrupt.signal, expectedCurrent: current,
      onBackup: (backup, stage, recovery) => new Promise((resolve, reject) => {
        process.stdout.write(`If replacement is interrupted:\n  Original backup: ${JSON.stringify(backup)}\n` +
          `  Staging: ${JSON.stringify(stage)}\n  Recovery instructions: ${JSON.stringify(recovery)}\n`,
          error => error ? reject(error) : resolve())
      }),
    })
    console.log(`Updated to ${version}. Original kept at ${JSON.stringify(backup)}`)
    if (cleanup.length) console.warn(`Could not clean up ${JSON.stringify(cleanup)}; inspect it before the next update.`)
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  }
}

if (import.meta.main) {
  try { await main() } catch (error) {
    const message = (error instanceof Error ? error.message : "Unexpected error").replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    console.error(`Update stopped: ${message}. See the README for manual update instructions.`)
    process.exitCode = 1
  }
}
