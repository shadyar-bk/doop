/** Share one membership index across visible and hidden frame subscribers.
 *  The ordered array owns the selection and its last id remains primary.
 *  A replaced selection can be collected along with its index. */
const indexes = new WeakMap<readonly string[], Set<string>>()

export function isFrameSelected(ids: readonly string[], id: string): boolean {
  if (ids.length < 32) return ids.includes(id)
  let index = indexes.get(ids)
  if (!index) {
    index = new Set(ids)
    indexes.set(ids, index)
  }
  return index.has(id)
}
