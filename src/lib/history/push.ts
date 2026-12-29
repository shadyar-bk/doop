import { editorSession } from '../editorSession'
import type { Entry } from './entries'

const MAX = 100

export function push(entry: Entry) {
  const confirm = reserve(entry)
  confirm()
}

/** Undo waits for saves, so a pending move can reserve its place without
 *  discarding redo or evicting an older step until the move succeeds. */
export function reserve(entry: Entry) {
  const { history } = editorSession()
  history.undo.push(entry)
  return () => {
    if (history.undo.length > MAX) history.undo.shift()
    history.redo.length = 0
  }
}
