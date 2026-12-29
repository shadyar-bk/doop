/* Every frame checks membership on each store update. Share one index per
   immutable selection, leaving the ordered ids (primary last) untouched. */
const selections = new WeakMap<readonly string[], Set<string>>()

export function isFrameSelected(selectedIds: readonly string[], frameId: string): boolean {
  if (selectedIds.length < 8) return selectedIds.includes(frameId)

  let ids = selections.get(selectedIds)
  if (!ids) {
    ids = new Set(selectedIds)
    selections.set(selectedIds, ids)
  }
  return ids.has(frameId)
}
