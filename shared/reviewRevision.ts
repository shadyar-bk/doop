import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

/** Shared styles and a peer's live resize can change the preview without a frame write. */
export function reviewRevision(html: string, width: number, height: number): string {
  return bytesToHex(sha256(new TextEncoder().encode(`${width}x${height}:${html}`)))
}
