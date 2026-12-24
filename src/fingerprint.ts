// What a file's bytes are known by: its size, and the hash of each end. It lives apart from
// src/engine/locate.ts because the editor frame computes the same fingerprint and may not import
// anything that reaches for `node:*`.

/** How much of each end is hashed. */
export const EDGE_BYTES = 64 * 1024

/** The hash of bytes, as lowercase hex. SHA-256 comes from the host, which every frame has. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // A copy on its own ArrayBuffer: a view over a shared buffer is not a BufferSource to the typings.
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** A size, and the hash of the first and last 64 KiB of a file's bytes. */
export interface Fingerprint {
  bytes: number
  head: string
  tail: string
}

/** What a buffer's bytes are known by: its size, and each end's hash. */
export async function fingerprintOf(bytes: Uint8Array): Promise<Fingerprint> {
  const edge = Math.min(EDGE_BYTES, bytes.length)
  return {
    bytes: bytes.length,
    head: await sha256Hex(bytes.subarray(0, edge)),
    tail: await sha256Hex(bytes.subarray(bytes.length - edge))
  }
}
