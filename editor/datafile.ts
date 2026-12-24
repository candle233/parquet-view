// A data file opened as itself: the frame gets its bytes, never its path, so the worker looks for
// the workspace file of the same size and ends. This file holds what such a file means, without a
// DOM, so it can be tested in Node; editor/file-opener.ts and editor/view.ts draw it.

import { messages, type Locale } from './i18n'

/** How big a file may be before a query document is the better way to read it. */
export const MAX_DIRECT_BYTES = 64 * 1024 * 1024

/** Why a file cannot be placed, in words a person can act on. */
export interface Unlocated {
  title: string
  body: string
  hint: string
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${units[unit]}`
}

/** Why the workspace cannot even be searched, when that is why. */
export function unlocated(
  reason: 'no-workspace' | 'remote-workspace' | 'unknown-workspace' | string | undefined,
  bytes: number,
  locale: Locale = 'zh'
): Unlocated | null {
  const m = messages(locale)
  if (reason === 'no-workspace') {
    return {
      title: m.unlocatedNoWorkspaceTitle,
      body: m.unlocatedNoWorkspaceBody(formatBytes(bytes)),
      hint: m.unlocatedNoWorkspaceHint
    }
  }
  if (reason === 'remote-workspace') {
    return {
      title: m.unlocatedRemoteTitle,
      body: m.unlocatedRemoteBody,
      hint: m.unlocatedRemoteHint
    }
  }
  if (reason === 'unknown-workspace') {
    return {
      title: m.unlocatedUnknownTitle,
      body: m.unlocatedUnknownBody,
      hint: m.unlocatedUnknownHint
    }
  }
  if (reason === 'workspace-folder-not-found' || reason === 'workspace-folder-unreadable') {
    return {
      title: m.unlocatedUnreadableTitle,
      body: m.unlocatedUnreadableBody,
      hint: m.unlocatedUnreadableHint
    }
  }
  return null
}

/** What the editor says when the search found nothing. */
export function notFound(bytes: number, truncated: boolean, locale: Locale = 'zh'): Unlocated {
  const m = messages(locale)
  const size = formatBytes(bytes)
  return {
    title: m.notFoundTitle,
    body: truncated ? m.notFoundBodyTruncated(size) : m.notFoundBodyComplete(size),
    hint: m.notFoundHint
  }
}

/** A file that matched, and how it will be opened. */
export interface Placed {
  path: string
  bytes: number
}
