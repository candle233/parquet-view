/** A stand-in merge for plain text: take the side that changed; when both did, keep theirs and
 *  then yours. */
export function mergeText(base: string, outside: string, mine: string): string {
  if (mine === base) {
    return outside
  }
  if (outside === base) {
    return mine
  }
  return `${outside}\n${mine}`
}

/** The only code that talks to Orca's document: sends edits, keeps unsaved typing, merges
 *  outside writes. Resolves once the theme, the locale and the first document are in. */
export function start() {
  const document = orca.document
  if (!document) {
    throw new Error('this file runs as a custom editor')
  }
  return document.session<string>({ merge: mergeText })
}

/** What a bytes editor needs from its document: the bytes as Orca holds them now, and the session. */
export interface BytesDocument {
  /** The file's bytes. A data file is not edited, so this stays what was opened. */
  first: Uint8Array
  /** The suffix the manifest matched, e.g. `parquet`. */
  fileType?: string
  /** Fires when the file is reloaded from disk or replaced externally. */
  onReplace?(handler: (bytes: Uint8Array) => void): () => void
  dispose(): void
}

/** A bytes document, such as a Parquet file: read only, so no edit is ever sent back. */
export async function startBytes(): Promise<BytesDocument> {
  const document = orca.document
  if (!document) {
    throw new Error('this file runs as a custom editor')
  }
  // Orca calls an editor that has not asked for its document a failure; ask first, then read.
  const first = await document.get()
  const bytes = first.content.kind === 'bytes' ? new Uint8Array(first.content.bytes) : new TextEncoder().encode(first.content.text)
  // A session is still opened, so a reload or an outside write is heard like any other document.
  const session = await document.session<Uint8Array>({
    decode: (content) => (content.kind === 'bytes' ? new Uint8Array(content.bytes) : new TextEncoder().encode(content.text))
  })
  return {
    first: bytes,
    fileType: first.fileType,
    onReplace: (handler) => {
      const sub = session.onReplace(handler)
      return () => sub.dispose()
    },
    dispose: () => session.dispose()
  }
}
