// Type-checks the plugin with tsc, as `npx tsc -p .` would with node_modules in the plugin folder.
// The TypeScript compiler, the Node typings and the duckdb-wasm typings live outside the plugin
// (see tools/build-vendor.mjs), so this writes a tsconfig that points at them and runs tsc on it.
//
// Usage: node tools/typecheck.mjs
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const deps = path.resolve(process.env.DATA_WORKBENCH_DEPS ?? path.join(root, '..', 'parquet_view_work', 'deps'))
const modules = path.join(deps, 'node_modules')
const tsc = path.join(modules, 'typescript', 'bin', 'tsc')

if (!fs.existsSync(tsc)) {
  console.error(`no typescript in ${modules}; set DATA_WORKBENCH_DEPS to the folder that holds the plugin's build dependencies`)
  process.exit(1)
}

const duckdb = path.join(modules, '@duckdb', 'duckdb-wasm')
const generated = path.join(deps, 'tsconfig.data-workbench.json')
const config = {
  extends: path.join(root, 'tsconfig.json'),
  compilerOptions: {
    // The duckdb-wasm typings refer to an emscripten type its own dependency does not declare.
    skipLibCheck: true,
    typeRoots: [path.join(root, '.orca', 'types'), path.join(modules, '@types')],
    types: ['node', 'orca', 'orca-host', 'orca-frame', 'orca-worker', 'orca-services', 'orca-testing'],
    paths: {
      '@duckdb/duckdb-wasm/*': [path.join(duckdb, '*').replace(/\\/g, '/')],
      '@duckdb/duckdb-wasm/blocking': [path.join(duckdb, 'dist', 'types', 'src', 'targets', 'duckdb-node-blocking.d.ts').replace(/\\/g, '/')]
    }
  },
  include: [path.join(root, 'src'), path.join(root, 'editor'), path.join(root, 'test')]
}
fs.writeFileSync(generated, JSON.stringify(config, null, 2))

const run = spawnSync(process.execPath, [tsc, '-p', generated, '--pretty', 'false'], { stdio: 'inherit' })
process.exit(run.status ?? 1)
