// UI bundles only. The backend (worker.ts / runtime.ts) ships as TypeScript
// source: the host loader resolves the `.ts` requires in runtime.ts, so it is
// intentionally not bundled here (F6-F19). Each entry imports the full UI
// dictionary from src/hooks/useI18n.ts; per-entry locale splitting would need
// src changes, so bundles are only minified (F5-F14).
import { context } from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const outdir = path.join(root, 'dist')
const isWatch = process.argv.includes('--watch')

const external = ['react', 'react-dom', 'react/jsx-runtime', 'momai:sdk']

const uiContexts = []
for (const entry of ['src/page.tsx', 'src/chat-project.tsx', 'src/chat-terminals.tsx']) {
  const name = path.basename(entry, '.tsx')
  uiContexts.push(
    await context({
      entryPoints: [path.join(root, entry)],
      outfile: path.join(outdir, `${name}.js`),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2020',
      external,
      sourcemap: false,
      minify: true,
      logLevel: 'warning'
    })
  )
}

async function buildAll() {
  await Promise.all(uiContexts.map((ctx) => ctx.rebuild()))
  console.log('[momai-code] build done')
}

await buildAll()

if (isWatch) {
  await Promise.all(uiContexts.map((ctx) => ctx.watch()))
  console.log('[momai-code] watching for changes…')
} else {
  await Promise.all(uiContexts.map((ctx) => ctx.dispose()))
}
