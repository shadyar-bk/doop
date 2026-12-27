import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

/** Shared styles and expanded instances can change without a frame write. */
export function reviewRevision(html: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(html)))
}
