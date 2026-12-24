# Third-party notices

Data Workbench is MIT licensed. It is a port of the DuckDB workbench in
[vscode-parquet-visualizer](https://github.com/Data-Lake-Visualizer/vscode-parquet-visualizer); that
project's notice is kept below, and its approach — a DuckDB engine behind a paged result grid, with a
file tree of the workspace's data files — is what this plugin follows.

It also ships, or links against, the following, each under its own licence.

## vscode-parquet-visualizer

```
MIT License

Copyright (c) 2024 Lucien Martijn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## @duckdb/duckdb-wasm 1.32.0

MIT. Bundled into `vendor/duckdb-child.cjs`, with its WebAssembly module
`vendor/duckdb-eh.wasm` beside it. The bundle's own end carries the licence texts of what it includes.

## apache-arrow 17.0.0

Apache License 2.0. Bundled into `vendor/duckdb-child.cjs`; the bundle's end carries the licence text.

## Ace (ace-builds 1.45.2)

BSD 3-Clause. `vendor/web/ace/` holds the files the query editor loads, and their licence beside
them in `vendor/web/ace/LICENSE`.

## DuckDB v1.4.3

MIT. Compiled into the wasm module that `@duckdb/duckdb-wasm` ships; the version string the engine
reports comes from it.

---

The plugin's own sources are under the MIT licence in `LICENSE`.
