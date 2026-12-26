/** Shared by cached access reads and queued tools. A permission change
 * invalidates any decision that was still being read when it landed. */
export let generation = 0

export function advanceGeneration() {
  generation++
}
