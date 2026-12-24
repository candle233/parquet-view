// The editor's look. Every colour comes from the --orca-* variables Orca sets on the frame, so
// the editor follows the app's theme without a reload; the theme event only re-picks Ace's
// syntax palette. Inline, because the frame's CSP allows styles but the entry is a module.

const css = `
/* The frame's own document is as tall as its element, but only if it is told: a body with
   height:100% alone collapses, because its parent html has no height of its own here. */
html.dw-frame, html.dw-frame body { height: 100%; }
html.dw-frame { color-scheme: light; }
html.dw-frame.dark { color-scheme: dark; }
.dw-body { margin: 0; height: 100%; overflow: hidden; }
.dw {
  display: flex; height: 100%; min-height: 0;
  color: var(--orca-foreground); background: var(--orca-background);
  font: 13px/1.45 var(--orca-font-sans);
}
.dw * { box-sizing: border-box; scrollbar-width: thin; scrollbar-color: var(--orca-border) transparent; }
.dw ::-webkit-scrollbar { width: 9px; height: 9px; }
.dw ::-webkit-scrollbar-track { background: transparent; }
.dw ::-webkit-scrollbar-thumb { background: var(--orca-border); border-radius: 5px; border: 2px solid transparent; background-clip: content-box; }
.dw ::-webkit-scrollbar-thumb:hover { background: var(--orca-muted-foreground); border: 2px solid transparent; background-clip: content-box; }
.dw ::-webkit-scrollbar-corner { background: transparent; }
.dw button, .dw input, .dw select { font: inherit; color: inherit; }
.dw-hidden { display: none !important; }

/* The data files of the workspace */
.dw-side { display: flex; flex-direction: column; flex: 0 0 15rem; min-width: 9rem; border-right: 1px solid var(--orca-border); background: var(--orca-card); }
.dw-side-head { display: flex; align-items: center; gap: 4px; padding: 6px 8px 4px; }
.dw-side-title { flex: 1; font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--orca-muted-foreground); }
.dw-filter { margin: 0 8px 6px; padding: 3px 6px; border: 1px solid var(--orca-input); border-radius: var(--orca-radius); background: var(--orca-background); }
.dw-filter::placeholder { color: var(--orca-muted-foreground); }
.dw-tree { flex: 1; min-height: 0; overflow: auto; padding: 2px 0 8px; }
.dw-row { display: flex; align-items: center; gap: 6px; padding: 1px 8px; white-space: nowrap; cursor: default; user-select: none; }
.dw-row:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.dw-row-active { background: var(--orca-muted); font-weight: 600; }
.dw-row-kind { flex: none; width: 1em; text-align: center; color: var(--orca-muted-foreground); }
.dw-row-act { flex: none; padding: 0 4px; border: 0; border-radius: var(--orca-radius); background: transparent; font-size: 10px; color: var(--orca-muted-foreground); cursor: pointer; opacity: 0; }
.dw-row:hover .dw-row-act, .dw-row-act:focus-visible { opacity: 1; }
.dw-row-act:hover { background: var(--orca-secondary); color: var(--orca-secondary-foreground); }

/* The toolbar's own controls */
.dw-check { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--orca-muted-foreground); white-space: nowrap; cursor: pointer; }
.dw-check input { accent-color: var(--orca-ring); }
.dw-search { width: 12rem; min-width: 6rem; padding: 2px 6px; border: 1px solid var(--orca-input); border-radius: var(--orca-radius); background: var(--orca-background); color: var(--orca-foreground); }
.dw-search::placeholder { color: var(--orca-muted-foreground); }
.dw-export { padding: 2px 4px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-secondary); color: var(--orca-secondary-foreground); }

/* The completion popup, drawn under the cursor */
.dw-complete { position: absolute; z-index: 30; min-width: 12rem; max-width: 26rem; padding: 3px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-popover); color: var(--orca-popover-foreground); box-shadow: 0 6px 24px rgb(0 0 0 / 0.25); }
.dw-complete-item { display: flex; align-items: baseline; gap: 8px; padding: 2px 6px; border-radius: calc(var(--orca-radius) - 2px); font: 12px var(--orca-font-mono); white-space: nowrap; cursor: pointer; }
.dw-complete-item.dw-chosen { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.dw-complete-detail { margin-left: auto; font-family: var(--orca-font-sans); font-size: 10px; color: var(--orca-muted-foreground); }

/* Sorting: the header is a button, and the mark says which way. */
.dw-sortable { padding: 0; }
.dw-sort { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border: 0; background: transparent; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
.dw-sort:hover { color: var(--orca-accent-foreground); text-decoration: underline; }
.dw-sort-mark { font-size: 9px; color: var(--orca-accent-foreground); }

/* One value, in full */
.dw-popup { position: fixed; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; padding: 24px; background: color-mix(in srgb, var(--orca-background) 70%, transparent); }
.dw-popup-box { display: flex; flex-direction: column; gap: 8px; width: min(60rem, 100%); max-height: 100%; padding: 12px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-popover); color: var(--orca-popover-foreground); box-shadow: 0 8px 30px rgb(0 0 0 / 0.25); }
.dw-popup-title { font-size: 12px; color: var(--orca-muted-foreground); overflow-wrap: anywhere; }
.dw-popup-body { flex: 1; min-height: 4rem; margin: 0; overflow: auto; font: 12px/1.5 var(--orca-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.dw-popup-close { align-self: flex-end; }
/* The engine popup: which machine, the path on it, and what an empty box means */
.dw-engine-popup .dw-popup-box { width: min(34rem, 100%); }
.dw-engine-where { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.dw-engine-field { display: flex; flex-direction: column; gap: 4px; }
.dw-engine-label { font-size: 11px; color: var(--orca-muted-foreground); }
.dw-engine-input { padding: 4px 6px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-background); color: var(--orca-foreground); font: 12px var(--orca-font-mono); }
.dw-engine-hint { margin: 0; font-size: 11px; line-height: 1.5; color: var(--orca-muted-foreground); overflow-wrap: anywhere; }
.dw-engine-actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }

/* Column filter bar & SSH dialog */
.dw-col-filter { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.dw-col-select, .dw-op-select { padding: 2px 4px; border: 1px solid var(--orca-input); border-radius: var(--orca-radius); background: var(--orca-background); color: var(--orca-foreground); font-size: 12px; max-width: 10rem; }
.dw-filter-val { width: 8rem; min-width: 4rem; padding: 2px 6px; border: 1px solid var(--orca-input); border-radius: var(--orca-radius); background: var(--orca-background); color: var(--orca-foreground); font-size: 12px; }
.dw-filter-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 3px 8px; border-bottom: 1px solid var(--orca-border); background: var(--orca-card); font-size: 11px; }
.dw-chip { display: inline-flex; align-items: center; gap: 4px; padding: 1px 6px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-secondary); color: var(--orca-secondary-foreground); }
.dw-chip button { border: 0; background: transparent; padding: 0 2px; cursor: pointer; color: inherit; }
.dw-ssh-badge { margin: 0 8px 6px; padding: 4px 6px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-background); font-size: 11px; display: flex; align-items: center; gap: 6px; }
.dw-ssh-badge span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dw-ssh-popup .dw-popup-box { width: min(44rem, 100%); max-height: 90%; overflow: auto; }
.dw-ssh-list { display: flex; flex-direction: column; gap: 4px; max-height: 14rem; overflow: auto; }
.dw-ssh-item { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-background); }
.dw-ssh-item-meta { flex: 1; min-width: 0; }
.dw-ssh-item-title { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dw-ssh-item-sub { font-size: 11px; color: var(--orca-muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dw-ssh-tag { font-size: 10px; padding: 1px 5px; border-radius: var(--orca-radius); background: var(--orca-muted); color: var(--orca-muted-foreground); }
.dw-ssh-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 8px; padding-top: 6px; border-top: 1px solid var(--orca-border); }
.dw-callout-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }

/* A file's schema and metadata */
.dw-inspect { flex: 1; min-height: 0; overflow: auto; padding: 0 0 12px; }
.dw-inspect-part { padding: 8px 12px 12px; }
.dw-inspect-title { margin: 0 0 4px; font-size: 12px; font-weight: 600; color: var(--orca-foreground); }
.dw-inspect .dw-grid-wrap { max-height: 16rem; overflow: auto; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); }
.dw-row-name { overflow: hidden; text-overflow: ellipsis; }
.dw-row-size { margin-left: auto; font-size: 11px; color: var(--orca-muted-foreground); }
.dw-note { padding: 6px 8px; border-top: 1px solid var(--orca-border); font-size: 12px; color: var(--orca-muted-foreground); overflow-wrap: anywhere; }
.dw-note.dw-warn { color: var(--orca-destructive); }
.dw-choice-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.dw-choice { padding: 1px 8px; font-size: 12px; }

/* The query */
.dw-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
/* Two rows: what a query needs, and what a result adds. Each wraps rather than pushing its own
   controls out of a narrow editor, and the second row is not drawn until it has something. */
.dw-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 4px 8px; border-bottom: 1px solid var(--orca-border); }
.dw-toolbar > * { flex: 0 0 auto; }
.dw-toolbar .dw-search { flex: 1 1 8rem; min-width: 5rem; }
.dw-toolbar-second { padding-top: 0; }
.dw-toolbar-second.dw-empty { display: none; }
.dw-btn { padding: 2px 10px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-secondary); color: var(--orca-secondary-foreground); cursor: pointer; white-space: nowrap; }
.dw-btn:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.dw-btn:disabled { opacity: .5; cursor: default; background: var(--orca-secondary); color: var(--orca-secondary-foreground); }
.dw-btn:focus-visible, .dw-filter:focus-visible, .dw-page-input:focus-visible, .dw-page-size:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: 1px; }
/* Orca's --primary is the foreground colour and --primary-foreground is the background, so a
   button painted with them would hide its own text. The run button is the accent instead, which
   is a shade of the surface, and the text is the foreground in both themes. */
.dw-btn-run { background: var(--orca-accent); color: var(--orca-accent-foreground); border-color: var(--orca-ring); font-weight: 600; }
.dw-btn-run:hover:not(:disabled) { background: var(--orca-secondary); color: var(--orca-secondary-foreground); }
.dw-btn-cancel { color: var(--orca-destructive); }
.dw-status { flex: 1 1 8rem; min-width: 6rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--orca-muted-foreground); font-size: 12px; }
.dw-status.dw-busy { color: var(--orca-foreground); }
.dw-status.dw-bad { color: var(--orca-destructive); }
.dw-lang-switch { display: inline-flex; align-items: center; margin-left: auto; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); overflow: hidden; background: var(--orca-background); }
.dw-lang-opt { padding: 1px 6px; border: 0; background: transparent; color: var(--orca-muted-foreground); font-size: 11px; line-height: 1.4; cursor: pointer; white-space: nowrap; }
.dw-lang-opt + .dw-lang-opt { border-left: 1px solid var(--orca-border); }
.dw-lang-opt:hover { color: var(--orca-foreground); background: var(--orca-muted); }
.dw-lang-opt.dw-lang-active { background: var(--orca-accent); color: var(--orca-accent-foreground); font-weight: 600; }
.dw-lang-opt:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: -2px; }
.dw-editor { position: relative; flex: 0 0 38%; min-height: 3.5rem; min-width: 0; overflow: hidden; }
.dw-editor .ace_editor { position: absolute; inset: 0; }
.dw-editor .ace_scrollbar { scrollbar-width: thin; scrollbar-color: var(--orca-border) transparent; }
.dw-gutter { flex: none; height: 5px; margin: -2px 0; cursor: row-resize; touch-action: none; }
.dw-gutter:hover, .dw-gutter.dw-dragging { background: var(--orca-accent); }

/* The result */
.dw-result { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.dw-banner { margin: 12px; padding: 12px 14px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-card); color: var(--orca-card-foreground); display: flex; flex-direction: column; gap: 6px; max-width: 56rem; }
.dw-banner-error { border-color: var(--orca-destructive); }
.dw-banner-title { font-size: 13px; font-weight: 600; }
.dw-banner-error .dw-banner-title { color: var(--orca-destructive); }
.dw-banner-body { margin: 0; color: var(--orca-foreground); }
.dw-banner-hint { margin: 0; font-size: 12px; color: var(--orca-muted-foreground); }
.dw-empty { padding: 12px; color: var(--orca-muted-foreground); }
.dw-empty kbd { padding: 0 4px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); font: 11px var(--orca-font-mono); color: var(--orca-foreground); }
.dw-callout { display: flex; align-items: center; gap: 10px; padding: 6px 10px; border-bottom: 1px solid var(--orca-border); background: var(--orca-muted); color: var(--orca-foreground); font-size: 12px; }
.dw-callout.dw-warn { color: var(--orca-destructive); }
.dw-callout span { flex: 1; }
.dw-error { padding: 10px 12px; overflow: auto; border-bottom: 1px solid var(--orca-destructive); }
.dw-error-title { margin-bottom: 4px; font-weight: 600; color: var(--orca-destructive); }
.dw-error-message { margin: 0; font: 12px/1.5 var(--orca-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.dw-hint { margin-top: 6px; color: var(--orca-muted-foreground); }
.dw-grid-wrap { flex: 1; min-height: 0; overflow: auto; }
.dw-grid { border-collapse: separate; border-spacing: 0; font: 12px/1.4 var(--orca-font-mono); width: max-content; min-width: 100%; }
/* A header keeps its words on one line even when the grid is wider than the pane: the pane
   scrolls, it does not squeeze the columns. */
.dw-grid th { position: sticky; top: 0; z-index: 1; padding: 4px 10px; text-align: left; white-space: nowrap; background: var(--orca-muted); color: var(--orca-foreground); border-bottom: 1px solid var(--orca-border); border-right: 1px solid var(--orca-border); font-weight: 600; }
.dw-grid th, .dw-grid td { white-space: nowrap; }
.dw-type { margin-left: 6px; font-weight: 400; font-size: 10px; color: var(--orca-muted-foreground); }
.dw-grid td { padding: 2px 10px; white-space: nowrap; max-width: 32rem; overflow: hidden; text-overflow: ellipsis; border-bottom: 1px solid var(--orca-border); border-right: 1px solid var(--orca-border); }
.dw-num { text-align: right; font-variant-numeric: tabular-nums; }
.dw-null { color: var(--orca-muted-foreground); font-style: italic; }
.dw-grid .dw-rownum { position: sticky; left: 0; background: var(--orca-muted); color: var(--orca-muted-foreground); text-align: right; font-size: 10px; }
.dw-grid tbody tr:hover td { background: var(--orca-accent); }
/* Wraps rather than squeezing: in a narrow editor a pager that cannot fit would otherwise set its
   own words one character per line. */
.dw-pager { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 4px 8px; border-top: 1px solid var(--orca-border); font-size: 12px; color: var(--orca-muted-foreground); }
.dw-pager > * { flex: 0 0 auto; }
.dw-pager label { white-space: nowrap; }
.dw-page-input { width: 4.5em; padding: 1px 4px; text-align: right; border: 1px solid var(--orca-input); border-radius: var(--orca-radius); background: var(--orca-background); }
.dw-page-size { padding: 1px 2px; border: 1px solid var(--orca-input); border-radius: var(--orca-radius); background: var(--orca-background); }
.dw-pager-info { margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Ace takes Orca's colours where it can; its syntax colours are its palette's own. */
.dw-editor .ace_editor { background-color: var(--orca-background); color: var(--orca-foreground); }
.dw-editor .ace_gutter { background-color: var(--orca-background); color: var(--orca-muted-foreground); }
.dw-editor .ace_gutter-active-line { background-color: var(--orca-accent); }
.dw-editor .ace_active-line { background: var(--orca-accent); }
.dw-editor .ace_cursor { color: var(--orca-foreground); }
.dw-editor .ace_selection { background: var(--orca-secondary); }
.dw-editor .ace_selected-word { border-color: var(--orca-border); }
.dw-editor .ace_indent-guide { background: var(--orca-border); }
`.trim()

export function installStyles(doc: Document): void {
  const style = doc.createElement('style')
  style.textContent = css
  doc.head.append(style)
}
