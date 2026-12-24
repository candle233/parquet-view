// Builds what the plugin ships from sources it cannot load as written:
//   vendor/duckdb-child.cjs  the DuckDB child process, bundled with duckdb-wasm and apache-arrow
//   vendor/duckdb-eh.wasm    the DuckDB wasm module the child reads from disk
//   vendor/web/ace/*         the Ace editor files the query editor loads
//
// The npm packages are not inside the plugin folder (a plugin may hold 50 MiB and 2000 files, and
// node_modules would count). DATA_WORKBENCH_DEPS names the folder that holds node_modules;
// by default it is ../parquet_view_work/deps next to this plugin.
//
// Usage: node tools/build-vendor.mjs [--watch]
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const deps = path.resolve(process.env.DATA_WORKBENCH_DEPS ?? path.join(root, '..', 'parquet_view_work', 'deps'))
const modules = path.join(deps, 'node_modules')
const require = createRequire(path.join(deps, 'package.json'))
const watch = process.argv.includes('--watch')

// The parts of Ace the query editor imports, in the order editor/ace.ts imports them. Ace's
// completion extension needs a dozen more files; it is not vendored until the editor uses it.
const ACE_FILES = ['ace.js', 'mode-sql.js', 'theme-tomorrow.js', 'theme-tomorrow_night.js']

const kilobytes = (file) => `${(fs.statSync(file).size / 1024).toFixed(1)} KiB`
const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
}

const childOptions = {
  entryPoints: [path.join(root, 'src', 'engine', 'blocking', 'child-main.ts')],
  outfile: path.join(root, 'vendor', 'duckdb-child.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  nodePaths: [modules],
  // bufferutil and utf-8-validate are optional native addons of a websocket library inside
  // the bundle; the bundle only requires them inside try/catch.
  external: ['node:*', 'bufferutil', 'utf-8-validate'],
  minify: true,
  legalComments: 'eof',
  banner: {
    js: '/*! data-workbench query engine: DuckDB via @duckdb/duckdb-wasm and apache-arrow, both MIT. Built by tools/build-vendor.mjs; licenses follow at the end of this file. */'
  },
  logLevel: 'warning'
}

function copyAssets() {
  const wasmOut = path.join(root, 'vendor', 'duckdb-eh.wasm')
  copy(path.join(modules, '@duckdb', 'duckdb-wasm', 'dist', 'duckdb-eh.wasm'), wasmOut)
  console.log(`copied vendor/duckdb-eh.wasm (${kilobytes(wasmOut)})`)

  const ace = path.join(modules, 'ace-builds')
  const aceOut = path.join(root, 'vendor', 'web', 'ace')
  for (const file of ACE_FILES) {
    copy(path.join(ace, 'src-min-noconflict', file), path.join(aceOut, file))
  }
  copy(path.join(ace, 'LICENSE'), path.join(aceOut, 'LICENSE'))
  console.log(`copied ${ACE_FILES.length} Ace files to vendor/web/ace (ace-builds ${require(path.join(ace, 'package.json')).version})`)
}

async function main() {
  if (!fs.existsSync(modules)) {
    console.error(`no node_modules in ${deps}; set DATA_WORKBENCH_DEPS to the folder that holds the plugin's build dependencies`)
    process.exit(1)
  }
  const esbuild = require('esbuild')
  await esbuild.build(childOptions)
  console.log(`built vendor/duckdb-child.cjs (${kilobytes(childOptions.outfile)})`)
  copyAssets()
  if (!watch) return
  const report = {
    name: 'report',
    setup: (api) => api.onEnd(() => console.log(`rebuilt vendor/duckdb-child.cjs (${kilobytes(childOptions.outfile)})`))
  }
  const ctx = await esbuild.context({ ...childOptions, plugins: [report] })
  await ctx.watch()
  console.log('watching src/engine/blocking for changes')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
