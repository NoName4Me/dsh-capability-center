import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

const root = fileURLToPath(new URL(".", import.meta.url))

export default {
  configFile: false,
  root,
  plugins: [react(), tailwindcss()],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: ".build/admin",
    emptyOutDir: true,
    lib: {
      entry: fileURLToPath(new URL("./apps/admin/page/main.tsx", import.meta.url)),
      formats: ["es"],
      fileName: () => "app.js",
      cssFileName: "style",
    },
  },
}
