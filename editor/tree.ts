// The data files of a workspace as a tree of folders, and what of it is shown.

import type { DataFile, DataFileKind } from '../src/protocol'

export interface TreeNode {
  name: string
  /** Forward-slash path relative to the workspace root. */
  path: string
  kind: 'folder' | 'file'
  size?: number
  fileKind?: DataFileKind
  children: TreeNode[]
}

const byName = (a: TreeNode, b: TreeNode): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
/** Folders before files, each in name order. */
const forDisplay = (a: TreeNode, b: TreeNode): number => (a.kind === b.kind ? byName(a, b) : a.kind === 'folder' ? -1 : 1)

function folderAt(children: TreeNode[], name: string, path: string): TreeNode {
  let folder = children.find((node) => node.kind === 'folder' && node.name === name)
  if (!folder) {
    folder = { name, path, kind: 'folder', children: [] }
    children.push(folder)
  }
  return folder
}

/** Nests the files under their folders. A file and a folder may share a name. */
export function buildTree(files: DataFile[]): TreeNode[] {
  const root: TreeNode[] = []
  for (const file of files) {
    const parts = file.path.split('/')
    const name = parts.pop()!
    let children = root
    let prefix = ''
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part
      children = folderAt(children, part, prefix).children
    }
    children.push({ name, path: file.path, kind: 'file', size: file.size, fileKind: file.kind, children: [] })
  }
  const sort = (nodes: TreeNode[]): TreeNode[] => {
    nodes.sort(forDisplay)
    for (const node of nodes) sort(node.children)
    return nodes
  }
  return sort(root)
}

export interface TreeRow {
  node: TreeNode
  /** 0 for a top-level entry. */
  depth: number
}

/** What the tree shows once `open` says which folders are expanded. */
export function visibleRows(nodes: TreeNode[], isOpen: (path: string) => boolean): TreeRow[] {
  const rows: TreeRow[] = []
  const walk = (list: TreeNode[], depth: number): void => {
    for (const node of list) {
      rows.push({ node, depth })
      if (node.kind === 'folder' && isOpen(node.path)) walk(node.children, depth + 1)
    }
  }
  walk(nodes, 0)
  return rows
}

/** The files whose path contains the text, ignoring case and surrounding space; all of them for blank text. */
export function filterFiles(files: DataFile[], text: string): DataFile[] {
  const needle = text.trim().toLowerCase()
  return needle ? files.filter((file) => file.path.toLowerCase().includes(needle)) : files
}
