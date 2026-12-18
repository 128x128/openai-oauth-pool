import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { zipSync } from "fflate"

const root = new URL("../", import.meta.url)
const read = path => readFile(new URL(path, root))
const { name, version } = JSON.parse(await read("package.json"))
const folder = `${name}-${version}`

// Package only the runnable plugin and its installation docs.
const paths = ["package.json", "package-lock.json", "README.md", "docs/panel.png", "gui/plugin.toml", "scripts/update.mjs"]
for (const [directory, extension] of [["src", ".ts"], ["gui", ".js"]]) {
  const entries = await readdir(new URL(`${directory}/`, root), { withFileTypes: true })
  paths.push(...entries.filter(entry => entry.isFile() && entry.name.endsWith(extension))
    .map(entry => `${directory}/${entry.name}`).sort())
}
const updateModules = await readdir(new URL("scripts/", root), { withFileTypes: true })
paths.push(...updateModules.filter(entry => entry.isFile() && /^update-[a-z0-9-]+\.mjs$/.test(entry.name))
  .map(entry => `scripts/${entry.name}`).sort())

const archive = Object.fromEntries(await Promise.all(paths.map(async path => [`${folder}/${path}`, await read(path)])))
const output = new URL(`release/${folder}.zip`, root)
await mkdir(new URL("release/", root), { recursive: true })
await writeFile(output, zipSync(archive))
console.log(fileURLToPath(output))
