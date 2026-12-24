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

## Workspaces on another machine

A workspace on another machine holds its files **there**, so the query has to run there: the plugin
types it into an Orca terminal on that machine, the DuckDB CLI that machine already has runs it, and
only the page you asked for comes back. Nothing is installed or downloaded, and nothing is copied
from that machine unless you export.

**This does not reach such a workspace yet.** The engine is built and has been run end to end on a
real SSH host (see the limits below), but Orca's plugin API does not let a plugin name a remote
workspace, so a query document opened there cannot get at it. What follows is what the engine does
once that hole is filled.

- Set **DuckDB CLI on the remote machine** only if the plugin should use something other than what
  it finds. Left empty (the default) it looks for `duckdb` on that machine: on the terminal's `PATH`
  first, then `~/.duckdb/cli/latest`, `~/.local/bin`, `~/bin`, `/usr/local/bin`, `/usr/bin`,
  `/opt/duckdb` and `/snap/bin`, taking the first that answers `--version`. That matters because a
  terminal Orca opens does not always read the startup files an interactive shell does.
- **One setting, many machines.** That setting is one value for the whole plugin, so it cannot answer
  for three servers at once. Where they differ, give a machine its own path instead: the **引擎**
  button in the toolbar shows which engine this workspace's queries go to, and takes a DuckDB path
  for *that machine only*, kept by host in the plugin's own storage. A machine with no path of its
  own falls back to the setting, and an empty box means "look for it there". The local machine is
  unaffected either way: its engine is the built-in one or its own set CLI path.
- Browsing, paging, sorting, search, the schema view and the file tree all work as they do locally:
  the listing is a `find` on that machine, and a page is the query re-run with LIMIT/OFFSET there.
- **Export writes on that machine**, because this one cannot open a file there. The editor says
  where the file went; the export folder setting is used as a path there.
- Opening a data file as itself (a `.parquet` opened on its own) is local-only: it finds the file in
  the workspace by its bytes, which means walking a folder this machine cannot see.
- **Why neither kind of remote workspace can be picked yet** — two measured gaps in Orca's plugin API,
  not limits of this plugin's engine. `workspace.list` asks only the runtime the plugin is attached
  to (its handler takes no environment), so a remote workspace is never reported and there is no id
  to ask about; and `terminal.create` takes only a `workspaceId`, with no way to name an environment
  or host, so a plugin cannot open a terminal there even when it knows the id. The CLI can do the
  latter — `orca terminal create --environment <id or name> --worktree path:/home/…` answers a Linux
  terminal — and this plugin's own engine has been run end to end through such a terminal, on a real
  SSH host and on a paired server, so only the plugin's *reach* is missing.
  `project setup-existing-folder --host runtime:<env>` does not bridge it: the row goes into that
  runtime's database, which the local list never reads.

## Settings

| Key | Default | What it does |
| --- | --- | --- |
| `language` | `auto` | UI language (`auto` follows Orca, `zh`, or `en`; can also be toggled in the toolbar) |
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
| `orca-plugin.json` | The manifest: two query editors, two data file editors, a new-file entry, SQL syntax, settings |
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

The npm packages are not in this folder: a plugin has a size and file-count quota, and
`node_modules` would count. `DATA_WORKBENCH_DEPS` names the folder that holds them; by default it is
`../_deps` beside this folder.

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

It has no network access, does not read files outside the workspaces Orca has open (and folders you
name in SQL), and never sends anything anywhere. In a workspace on another machine it uses that
machine's DuckDB through an Orca terminal, and nothing leaves that machine unless you export.

## Limits

- A workspace on another machine needs `duckdb` there, and the plugin's terminal access: it opens a
  terminal in that workspace to run the query. **Neither kind of remote workspace can be picked yet**,
  for the same two API reasons below — but the engine itself is now proven on a real SSH host
  (DuckDB 2.0.1 on a remote Linux host: a query, a 100-row page of a 281 KB CSV, a sort, the
  workspace's 10 files, and an export written there), driven through a terminal the CLI opened. What
  is missing is only the plugin's reach. Opening a data file as itself stays local.
- Data files are found by their suffixes (`.parquet`, `.parq`, `.pq`, `.csv`, `.tsv`, `.ndjson`,
  `.jsonl`, `.avro`), skipping `.git`, `node_modules` and build output. A very large tree stops at a
  cap, and the list says so.
- One page travels as at most 900 KiB of JSON; a page that would be larger is cut short and offers
  **More rows**.
- Opening a data file as itself loads its bytes to find where it lives, so files above 64 MiB open as
  a hint to use a `.duck.sql` query instead.
- A data file is recognised by its size and the hash of its first and last 64 KiB. A file with the
  same size and the same ends is impossible to tell apart from it, so the choice between such files
  is offered rather than guessed.

## Licence

MIT. This is a port of [vscode-parquet-visualizer](https://github.com/Data-Lake-Visualizer/vscode-parquet-visualizer),
and reuses its approach and its interface ideas; its MIT notice is kept. Third-party notices are in
`THIRD-PARTY-NOTICES.md`.
