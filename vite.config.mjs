import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const target = process.env.VITE_TARGET === 'core' ? 'core' : 'admin'

const targets = {
  admin: {
    entry: fileURLToPath(new URL('./apps/admin/page/main.tsx', import.meta.url)),
    outDir: '.cache/vite/admin',
  },
  core: {
    entry: fileURLToPath(new URL('./apps/dsh-plugin/core/page/main.tsx', import.meta.url)),
    outDir: '.cache/vite/core-page',
  },
}

const current = targets[target]

export default {
  configFile: false,
  root,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@ui': fileURLToPath(new URL('./packages/ui', import.meta.url)),
    },
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    outDir: current.outDir,
    emptyOutDir: true,
    lib: {
      entry: current.entry,
      formats: ['es'],
      fileName: () => 'app.js',
      cssFileName: 'style',
    },
  },
}
