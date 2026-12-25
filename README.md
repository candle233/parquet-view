# Data Workbench

An Orca plugin that queries the data files of a workspace with DuckDB SQL.

Open a **`.duck.sql`** file (or **New Data Query** from the tab bar) to get a query document: the
workspace's Parquet, CSV, TSV, NDJSON and Avro files on the left, an SQL editor above, and a paged
result below. **Ctrl/Cmd+Enter** runs the query, or only the part you have selected. Nothing runs on
its own when a document opens.

![A query document, drawn by Orca](docs/shot-query.png)

You can also open a **`.parquet`**, **`.csv`**, or **`.tsv`** file directly (or `.json`, `.ndjson`,
`.jsonl`, `.avro`, `.sqlite`, `.duckdb` through the view toggle) to land straight in the full query
workbench with a pre-filled auto-limited `SELECT *` query, live results, file metadata (`File Info`),
and a `Save SQL` button — without ever modifying the underlying data file.

## What it does

- **Result grid** — page through any number of rows, choose the page size, sort by clicking a
  header (ascending, descending, off), search the whole result, and open any cell in full (a nested
  value is pretty-printed).
- **Automatic LIMIT** — a query with no `LIMIT` of its own gets one, so a wide-open `SELECT` cannot
  flood the editor. The switch is in the toolbar, and the setting says how many rows. When a limit
  was added, the result says so.
- **Export** — the whole result as CSV, NDJSON or Parquet. Up to 16 MiB it goes through Orca's save
  dialog, a chunk at a time. Anything larger is written to **Export folder** if it is set, or to a
  folder of the plugin's own, and the editor says where.
- **Files** — Rescan lists the data files again; a file's path goes into the query with a click;
  **Schema** shows a file's columns and, for Parquet, its footer: row groups, key-value metadata and
  the physical schema.
- **Completion** — paths under the cursor inside a reader call or after `FROM`, and the columns of
  the result plus SQL words anywhere else. Arrow keys, Enter to accept, Escape to close.
- **Copy** — the page on show as tab-separated text, which spreads into cells in a spreadsheet.

## Two engines

| | Built-in | DuckDB CLI |
| --- | --- | --- |
| Where it is | ships with the plugin (`vendor/duckdb-child.cjs` + wasm) | the `duckdb` executable you point at |
| Threads | one | all the machine has |
| Memory | about 3 GiB, no spill to disk | what the machine has, spilling to disk as DuckDB does |
| Extensions | Parquet, JSON, CSV, Avro built in | anything the CLI can load |
| Cancel | the process is killed | the process is killed |
| Setup | none | set **DuckDB CLI path** in the plugin's settings |

The built-in engine is the default and needs nothing. Switch to the CLI only if a query runs out of
memory or needs an extension; a CLI choice with no path set says so instead of failing a query. Nothing
is ever downloaded.

Both engines agree on what a cell is, because they share one projection: a NULL is NULL, an empty
string and the text `NULL` stay apart, a 64-bit integer and a DECIMAL travel as exact text, a date as
`ISO8601` (or the format you set), a nested value as JSON text, and a blob as hex with its byte count.
The CLI is read through DuckDB's JSON output for that reason: its CSV writes a NULL and the text
`NULL` as the same bytes. Verified against DuckDB 2.0.1 on a real file, paging, sort, search, export
and cancel included.

Measured on a 1 GiB Parquet file (50.6 M rows): `count(*)` 21 ms, a grouped aggregate 10 ms, but a
full `ORDER BY` runs out of memory at the built-in engine's limit. That is what the CLI is for.

The CLI engine keeps **one long-lived `duckdb -batch` process per editor tab** and materializes
each query's result once into a temp table; paging, sorting, searching and export read that table
instead of re-running the query. A page costs a few milliseconds (measured 3–7 ms locally, 25–65×
faster than the earlier process-per-request design); a fresh process is warmed when a workspace's
files are listed, so a tab's first query does not wait for a spawn. A query's pre-statements run as
written; each subsequent command is wrapped in one transaction, so a failed statement rolls back
instead of half-applying, and the session survives it (DuckDB aborts the transaction, prints the
error, and the next command runs cleanly). The built-in engine's capture numbers rows in one
`CREATE TEMP TABLE AS` instead of a staging copy, and loads the JSON extension at startup (~110 ms
once) so a fresh tab's first page is not the one that pays for it.

## Workspaces on another machine

A workspace on another machine holds its files **there**, so the query has to run there: the plugin
types it into an Orca terminal on that machine, the DuckDB CLI that machine already has runs it, and
only the page you asked for comes back. Nothing is installed or downloaded, and nothing is copied
from that machine unless you export.

You can reach a remote machine two ways: **Orca's already-connected remote environment** (an Orca
host or paired runtime) or a **direct SSH host** you add from the sidebar's Remote servers dialog.
Both routes execute DuckDB where the data is; nothing is downloaded or installed there.

- **Direct SSH** runs `ssh -F none` (never `~/.ssh/config`), with an optional private key, and keeps
  one persistent shell per target. The host, user and key path are validated before they reach
  OpenSSH arguments; a destination starting with `-` is refused. `ProxyCommand` and local commands
  are explicitly disabled.
- **Orca environments** reuse Orca's own `--environment` terminal (`orca terminal create/send/read`),
  so no local SSH key or password is needed.
- Set **DuckDB CLI on the remote machine** only if the plugin should use something other than what
  it finds. Left empty (the default) it looks for `duckdb` on that machine: on the terminal's `PATH`
  first, then `~/.duckdb/cli/latest`, `~/.local/bin`, `~/bin`, `/usr/local/bin`, `/usr/bin`,
  `/opt/duckdb` and `/snap/bin`, taking the first that answers `--version`. That matters because a
  terminal Orca opens does not always read the startup files an interactive shell does.
- **One setting, many machines.** That setting is one value for the whole plugin, so it cannot answer
  for three servers at once. Where they differ, give a machine its own path instead: the **Engine**
  button in the toolbar shows which engine this workspace's queries go to, and takes a DuckDB path
  for *that machine only*, kept by host in the plugin's own storage. A machine with no path of its
  own falls back to the setting, and an empty box means "look for it there". The local machine is
  unaffected either way: its engine is the built-in one or its own set CLI path.
- Browsing, paging, sorting, search, the schema view and the file tree all work as they do locally:
  the listing runs on that machine, and a page is the query re-run with LIMIT/OFFSET there. Each
  command costs one terminal round trip (~350 ms measured on a LAN SSH host), so the run's shape and
  count travel in one script, and a file's schema and Parquet metadata (file, row groups, key-value
  pairs, physical schema) travel in one script as JSON rows — one round trip instead of ten.
- **Remote SQLite** is read-only through the remote machine's Python 3 stdlib `sqlite3`, with no
  extra packages.
- **Export writes on that machine**, because this one cannot open a file there. The editor says
  where the file went; the export folder setting is used as a path there.
- Opening a data file as itself on a remote host: the frame stages its bytes (up to 64 MiB) into a
  private local scratch workspace so it can still be previewed, without modifying the remote file.
- Saved SSH profiles are stored in the plugin's own storage. They contain host, user, port, remote
  directory and an optional local key path; no password or key material is stored.

## Settings

| Key | Default | What it does |
| --- | --- | --- |
| `autoLimit` | on | Adds a LIMIT to a query that has none |
| `defaultLimit` | 1000 | Rows kept when one is added |
| `pageSize` | 100 | Rows per page |
| `dateTimeFormat` | `ISO8601` | Or a DuckDB `strftime` format such as `%Y-%m-%d %H:%M` |
| `outputDateTimeFormatInUTC` | on | Off shows timestamps with a zone in the computer's zone |
| `engine` | Built-in | Built-in or DuckDB CLI |
| `cliPath` | empty | The CLI's executable |
| `remoteCliPath` | empty | That machine's `duckdb`; empty means `duckdb` on its `PATH` |
| `exportDirectory` | empty | Where a result exported past the save dialog's size is written; the editor shows the path. Empty uses a folder of the plugin's own |

## How it is built

| Path | What it is |
| --- | --- |
| `orca-plugin.json` | The manifest: two query editors, four data file editors, a new-file entry, SQL syntax, settings |
| `src/worker.ts` | The plugin's worker; chooses the engine the settings name |
| `src/service.ts` | Runs, pages, cancels, releases, inspects, exports; posts each run's end to its editor |
| `src/engine/` | The `SqlEngine` interface, the built-in engine, the CLI engine, file listing and fingerprinting |
| `src/engine/blocking/` | The child process: its protocol, a DuckDB session, the process pool |
| `src/engine/remote/` | Another machine's engine: the terminal channel, the `find` listing, the engine itself |
| `editor/` | The frame: `controller.ts` (logic, no DOM), `view.ts`, `ace.ts`, `completer.ts`, the data file view |
| `vendor/` | Built files: the DuckDB child bundle, its wasm module, the Ace editor |
| `tools/` | `build-vendor.mjs` (rebuild `vendor/`), `typecheck.mjs` |

Each editor tab gets a DuckDB process of its own, so a long query in one tab never delays paging in
another. Queries never run on the worker's thread. A cancelled query costs its process and nothing
else; a replacement is started in the background.

## Develop

```sh
node tools/build-vendor.mjs   # rebuilds vendor/duckdb-child.cjs after a change under src/engine/blocking
node tools/typecheck.mjs      # strict type-check of src/, editor/ and test/
orca plugin test .            # unit and integration tests, the real DuckDB engine among them
orca plugin validate .        # the manifest
orca plugin check .           # what each editor loads, without running it
orca plugin dev watch .       # load into Orca and follow its logs and reloads
```

On Linux the CLI command is `orca-ide` (the bare `orca` name is the GNOME screen reader).
GitHub Actions runs `plugin validate`, `plugin check` and `plugin test` on every push and pull
request (`.github/workflows/ci.yml`).

The npm packages are not in this folder: a plugin has a size and file-count quota, and
`node_modules` would count. `DATA_WORKBENCH_DEPS` names the folder that holds them; by default it is
`../parquet_view_work/deps` beside this folder (the build and typecheck scripts both use that path).

## Approval

The plugin runs a **trusted worker**: its own Node.js process, with your user account's access to
this machine, because that is how a query engine reads your files. Installing or loading it asks for
approval first, and lists exactly what it may do:

- run code in a separate Node.js process, with your account's access to this machine;
- read your projects and workspaces (names, branches, paths) and the terminals in them;
- open terminals, type into them and read their output (local and SSH), which is how a workspace on
  another machine is queried;
- store data in the plugin's own storage folder;
- read and change the plugin's own settings.

It has no network access of its own, does not read files outside the workspaces Orca has open (and
folders you name in SQL), and never sends anything anywhere. Remote queries do connect to the host
you chose: through Orca's terminal for an Orca environment, or through the local `ssh` client for a
direct SSH host. Nothing leaves that remote machine unless you export.

## Limits

- A remote machine needs `duckdb` there (and `python3` for remote SQLite); the plugin finds both on
  that machine. Direct SSH needs a reachable host and key or agent authentication; an Orca
  environment needs that environment to be connected in Orca.
- Data files are found by their suffixes (`.parquet`, `.parq`, `.pq`, `.csv`, `.tsv`, `.ndjson`,
  `.jsonl`, `.avro`), skipping `.git`, `node_modules` and build output. A very large tree stops at a
  cap, and the list says so.
- One page travels as at most 900 KiB of JSON; a page that would be larger is cut short and offers
  **More rows**.
- Opening a data file as itself loads its bytes to find where it lives, so files above 64 MiB open as
  a hint to use a `.duck.sql` query instead. A file outside every local workspace (for example on a
  remote host) is staged into a private read-only scratch workspace instead of being modified.
- Directly-opened staged uploads are capped at 64 MiB per file, 1024 chunks, 4 open uploads and
  256 MiB per editor tab.
- A data file is recognised by its size and the hash of its first and last 64 KiB. A file with the
  same size and the same ends is impossible to tell apart from it, so the choice between such files
  is offered rather than guessed.
- The built-in engine explicitly sets a 3 GiB memory limit and one thread; the DuckDB CLI uses the
  machine's resources and any extensions it can load.

## Licence

MIT. This is a port of [vscode-parquet-visualizer](https://github.com/Data-Lake-Visualizer/vscode-parquet-visualizer),
and reuses its approach and its interface ideas; its MIT notice is kept. Third-party notices are in
`THIRD-PARTY-NOTICES.md`.
