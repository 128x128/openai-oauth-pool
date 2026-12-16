import { defineConfig } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

export default defineConfig({
  build: { license: { fileName: "third-party-licenses.md" } },
  plugins: [
    gui(),
    {
      name: "pool-desktop-entries",
      generateBundle() {
        for (const entry of ["index", "rpc"]) {
          this.emitFile({
            type: "asset", fileName: `${entry}.ts`,
            source: `export ${entry === "index" ? "{ default }" : "*"} from "../src/${entry}.ts"\n`,
          })
        }
      },
    },
  ],
})
