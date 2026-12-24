// The data file view's look: a centred card over the frame, in Orca's own colours.

const css = `
html.dw-frame, html.dw-frame body { height: 100%; }
html.dw-frame { color-scheme: light; }
html.dw-frame.dark { color-scheme: dark; }
.dw-file-body { margin: 0; height: 100%; }
.dw-file { display: flex; flex-direction: column; align-items: center; height: 100%; padding: 16px; overflow: auto; box-sizing: border-box; background: var(--orca-background); color: var(--orca-foreground); font: 13px/1.5 var(--orca-font-sans); scrollbar-width: thin; scrollbar-color: var(--orca-border) transparent; }
.dw-file * { scrollbar-width: thin; scrollbar-color: var(--orca-border) transparent; }
.dw-file::-webkit-scrollbar, .dw-file ::-webkit-scrollbar { width: 9px; height: 9px; }
.dw-file::-webkit-scrollbar-track, .dw-file ::-webkit-scrollbar-track { background: transparent; }
.dw-file::-webkit-scrollbar-thumb, .dw-file ::-webkit-scrollbar-thumb { background: var(--orca-border); border-radius: 5px; border: 2px solid transparent; background-clip: content-box; }
.dw-file::-webkit-scrollbar-thumb:hover, .dw-file ::-webkit-scrollbar-thumb:hover { background: var(--orca-muted-foreground); border: 2px solid transparent; background-clip: content-box; }
.dw-file::-webkit-scrollbar-corner, .dw-file ::-webkit-scrollbar-corner { background: transparent; }
.dw-file-card { width: min(70rem, 100%); padding: 16px; box-sizing: border-box; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-card); color: var(--orca-card-foreground); }
.dw-file-head { display: flex; align-items: flex-start; gap: 10px; }
.dw-file-title { flex: 1; min-width: 0; margin: 0 0 6px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.dw-lang-switch { flex: none; display: inline-flex; align-items: center; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); overflow: hidden; background: var(--orca-background); }
.dw-lang-opt { padding: 1px 6px; border: 0; background: transparent; color: var(--orca-muted-foreground); font: 11px/1.4 var(--orca-font-sans); cursor: pointer; white-space: nowrap; }
.dw-lang-opt + .dw-lang-opt { border-left: 1px solid var(--orca-border); }
.dw-lang-opt:hover { color: var(--orca-foreground); background: var(--orca-muted); }
.dw-lang-opt.dw-lang-active { background: var(--orca-accent); color: var(--orca-accent-foreground); font-weight: 600; }
.dw-lang-opt:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: -2px; }
.dw-file-body-text { margin: 0 0 8px; color: var(--orca-foreground); }
.dw-file-hint { margin: 0 0 8px; color: var(--orca-muted-foreground); }
.dw-file-meta { margin: 0 0 10px; font-size: 12px; color: var(--orca-muted-foreground); }
.dw-file-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.dw-file-list { margin: 8px 0 0; padding-left: 18px; }
.dw-file-list li { margin: 4px 0; }
.dw-file .dw-btn { padding: 3px 10px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); background: var(--orca-secondary); color: var(--orca-secondary-foreground); font: inherit; cursor: pointer; }
.dw-file .dw-btn:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.dw-file .dw-btn-primary { border-color: var(--orca-ring); background: var(--orca-accent); color: var(--orca-accent-foreground); font-weight: 600; }
.dw-file .dw-btn-primary:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.dw-file-choice { font-family: var(--orca-font-mono); font-size: 12px; }
.dw-file-error { margin: 8px 0; padding: 8px; border: 1px solid var(--orca-destructive); border-radius: var(--orca-radius); }
.dw-file-error pre { margin: 4px 0 0; font: 12px/1.5 var(--orca-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.dw-file-section { margin-top: 12px; }
.dw-file-section h2 { margin: 0 0 4px; font-size: 12px; font-weight: 600; }
.dw-file-grid { max-height: 22rem; overflow: auto; border: 1px solid var(--orca-border); border-radius: var(--orca-radius); }
.dw-file-table { border-collapse: separate; border-spacing: 0; font: 12px/1.4 var(--orca-font-mono); }
.dw-file-table th { position: sticky; top: 0; z-index: 1; padding: 3px 9px; text-align: left; white-space: nowrap; background: var(--orca-muted); border-bottom: 1px solid var(--orca-border); border-right: 1px solid var(--orca-border); font-weight: 600; }
.dw-file-table td { padding: 2px 9px; white-space: nowrap; max-width: 28rem; overflow: hidden; text-overflow: ellipsis; border-bottom: 1px solid var(--orca-border); border-right: 1px solid var(--orca-border); }
.dw-file-table .dw-null { color: var(--orca-muted-foreground); font-style: italic; }
.dw-file-table .dw-num { text-align: right; font-variant-numeric: tabular-nums; }
`.trim()

export function installDataFileStyles(doc: Document): void {
  const style = doc.createElement('style')
  style.textContent = css
  doc.head.append(style)
}
