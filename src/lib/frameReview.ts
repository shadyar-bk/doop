import { DOOP_ATTR as attr } from '../../shared/doopAttrs'
import {
  parseInteractions,
  PROTO_SELECTOR,
  readInteractionAttrs,
  triggerString,
  targetsFrame,
} from '../../shared/prototype'
import type { Frame } from '../../shared/types'

export type ReviewDesign = Pick<Frame, 'html' | 'width' | 'height'>
export interface ReviewGroup {
  label: string
  detail: string
  links: number
  before: string[]
  after: string[]
  from?: string
  to?: string
  frameTarget?: boolean
  values?: [string, string]
  locate?: 'text' | 'visual'
  knownText?: string[]
}

interface Link {
  label: string
  selector: string
  target: string
  frameTarget: boolean
  action: string
}

/* Only numeric positions enter preview CSS. Never interpolate frame text, IDs or URLs. */
const indices = new WeakMap<Element, number>()
export function position(el: Element) {
  const path: string[] = []
  for (let node: Element | null = el; node?.parentElement; node = node.parentElement) {
    if (!indices.has(node)) Array.from(node.parentElement.children).forEach((child, i) => indices.set(child, i + 1))
    path.unshift(`:nth-child(${indices.get(node)})`)
  }
  return 'html>' + path.join('>')
}

// Only pair anonymous fields at the same position when their sibling counts agree.
// Across an insertion or deletion, align unchanged runs from both ends.
function pairFields(a: Element, b: Element, pairs: Map<Element, string>) {
  if (a.tagName !== b.tagName) return
  pairs.set(b, position(a))
  const left = Array.from(a.children),
    right = Array.from(b.children)
  if (left.length === right.length) {
    left.forEach((child, i) => pairFields(child, right[i]!, pairs))
    return
  }
  let i = 0
  while (left[i] && right[i] && left[i]!.isEqualNode(right[i]!)) {
    pairFields(left[i]!, right[i]!, pairs)
    i++
  }
  for (let j = 1; j <= Math.min(left.length, right.length) - i && left.at(-j)!.isEqualNode(right.at(-j)!); j++)
    pairFields(left.at(-j)!, right.at(-j)!, pairs)
}

function inspect(doc: Document, pairs?: Map<Element, string>) {
  const links = new Map<string, Link[]>()
  const supplied = doc.querySelectorAll(`[${attr.tokens}],[${attr.componentCss}],[${attr.componentHead}]`)
  const shared = Array.from(supplied, (el) => el.outerHTML)
  for (const el of doc.querySelectorAll(`a[href],area[href],${PROTO_SELECTOR}`)) {
    const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '')
      .trim()
      .replace(/\s+/g, ' ')
    const selector = position(el)
    const id = el.getAttribute(attr.id) || el.id
    function add(action: string, target: string, frameTarget: boolean) {
      const key = JSON.stringify([id || [el.tagName, label], action])
      const entries = links.get(key) ?? []
      entries.push({ label: label || 'Link', selector, target, frameTarget, action })
      links.set(key, entries)
    }
    if (el.matches('a[href],area[href]')) {
      add('href', el.getAttribute('href')!, false)
      el.removeAttribute('href')
    }
    const interactions = parseInteractions(readInteractionAttrs((name) => el.getAttribute(name)))
    for (const item of interactions) {
      if (!item.target) continue
      add(triggerString(item) + ' ' + item.action, item.target, targetsFrame(item))
      item.target = ''
    }
    if (interactions.length) {
      el.removeAttribute(attr.action)
      el.removeAttribute(attr.on)
      el.removeAttribute(attr.interactions)
      const other = interactions.filter((i) => i.target !== '' || i.transition !== 'instant' || i.overlay)
      if (other.length) el.setAttribute(attr.interactions, JSON.stringify(other))
    }
  }
  // Capture positions before removing injected styles. Text belongs to its
  // immediate parent, never every ancestor that contains it.
  const fields = new Map<string, { selector: string; value: string; label: string }>()
  for (const el of doc.body.querySelectorAll('*')) {
    if (el.matches('style,script,template,noscript') || el.closest('svg defs')) continue
    const text = Array.from(el.childNodes).filter((n) => n.nodeType === 3 && n.textContent?.trim())
    const style = el.getAttribute('style')
    if (!text.length && !style) continue
    const selector = position(el)
    const identity = el.getAttribute(attr.id) || el.id || (pairs ? (pairs.get(el) ?? 'new:' + selector) : selector)
    function field(name: string, value: string, label: string) {
      fields.set(JSON.stringify([el.tagName, identity, name]), { selector, value, label })
    }
    text.forEach((node, index) => {
      field('text' + index, node.textContent!.trim().replace(/\s+/g, ' '), 'Text changed')
      node.textContent = '…'
    })
    if (style) {
      const rest = style.replace(
        /(^|;)\s*((?:margin|padding|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left))?)\s*:\s*([^;]+)/gi,
        (_, sep: string, prop: string, value: string) => {
          field(prop, value.trim(), prop.replaceAll('-', ' ') + ' changed')
          return sep + prop + ':…'
        },
      )
      el.setAttribute('style', rest)
    }
  }
  for (const el of supplied) el.remove()
  const markup = doc.documentElement.outerHTML
  for (const el of doc.querySelectorAll('style,script,template')) el.remove()
  const text = Array.from(fields.values())
    .filter((f) => f.label === 'Text changed')
    .map((f) => f.value)
    .join(' ')
  const elements = doc.body.querySelectorAll('*').length
  return { fields, links, markup, text, elements, shared: JSON.stringify(shared) }
}

function note(label: string, detail: string): ReviewGroup {
  return { label, detail, links: 0, before: [], after: [] }
}

export function reviewGroups(previous: ReviewDesign | null, current: ReviewDesign): ReviewGroup[] {
  if (!previous) return []
  if (previous.html === current.html && previous.width === current.width && previous.height === current.height)
    return []
  const parser = new DOMParser()
  const a = parser.parseFromString(previous.html, 'text/html')
  const b = parser.parseFromString(current.html, 'text/html')
  // A new annotation is not a visual edit. Keep removed anchors reviewable.
  const usesAnchorStyles = Array.from(b.querySelectorAll('style')).some((style) => style.textContent.includes(attr.id))
  const oldIds = new Set(Array.from(a.querySelectorAll('[' + attr.id + ']'), (el) => el.getAttribute(attr.id)))
  for (const el of b.querySelectorAll('[' + attr.id + ']')) {
    const id = el.getAttribute(attr.id)!
    if (!usesAnchorStyles && /^[a-z0-9]{6}$/.test(id) && !oldIds.has(id)) el.removeAttribute(attr.id)
  }
  if (a.isEqualNode(b) && previous.width === current.width && previous.height === current.height) return []
  const pairs = new Map<Element, string>()
  pairFields(a.body, b.body, pairs)
  const old = inspect(a)
  const next = inspect(b, pairs)
  // A unique, unchanged destination with a renamed label is a copy edit.
  function unmatched(source: Map<string, Link[]>, other: Map<string, Link[]>) {
    const keys = new Map<string, string | null>()
    for (const [key, entries] of source) {
      if (other.has(key) || !key.startsWith('[[') || entries.length !== 1) continue
      const link = entries[0]!
      const dest = JSON.stringify([link.action, link.target])
      keys.set(dest, keys.has(dest) ? null : key)
    }
    return keys
  }
  const removed = unmatched(old.links, next.links),
    added = unmatched(next.links, old.links)
  for (const [dest, key] of removed) {
    const other = added.get(dest)
    if (key && other) {
      old.links.delete(key)
      next.links.delete(other)
    }
  }
  const groups = new Map<string, ReviewGroup>()
  function change(a?: Link, b?: Link) {
    const link = b ?? a!
    const key = JSON.stringify([link.action, a?.target, b?.target])
    let group = groups.get(key)
    if (!group) {
      group = {
        ...note(link.label, a && b ? 'Destination changed' : a ? 'Link removed' : 'Link added'),
        from: a?.target,
        to: b?.target,
        frameTarget: link.frameTarget,
      }
      groups.set(key, group)
    }
    if (group.label !== link.label) group.label = 'Links'
    group.links++
    if (a) group.before.push(a.selector)
    if (b) group.after.push(b.selector)
  }
  for (const key of new Set([...old.links.keys(), ...next.links.keys()])) {
    const before = old.links.get(key) ?? []
    const after = next.links.get(key) ?? []
    // Compare repeated labels in document order when their counts agree.
    // A target swap must still be visible even if the set of URLs is unchanged.
    if (before.length === after.length) {
      before.forEach((link, i) => {
        if (link.target !== after[i]!.target) change(link, after[i])
      })
      continue
    }
    // Only claim a pure insertion or deletion when all other destinations
    // appear in order. Otherwise the controls have no reliable pairing.
    const adding = before.length < after.length
    const [shorter, longer] = adding ? [before, after] : [after, before]
    let cursor = 0
    const extras = longer.filter((link) => {
      if (link.target !== shorter[cursor]?.target) return true
      cursor++
      return false
    })
    if (cursor === shorter.length) {
      for (const link of extras) {
        if (adding) change(undefined, link)
        else change(link)
      }
    } else {
      const label = longer[0]!.label
      groups.set(key, {
        ...note(
          'Compare repeated links',
          `“${label}” changed from ${before.length} to ${after.length} links. Check the highlighted destinations in order. Previous: ${before.map((l) => l.target).join(', ')}. Current: ${after.map((l) => l.target).join(', ')}.`,
        ),
        before: before.map((l) => l.selector),
        after: after.map((l) => l.selector),
      })
    }
  }
  const result = [...groups.values()]
  if (previous.width !== current.width || previous.height !== current.height)
    result.push(note('Frame size', `${previous.width} × ${previous.height} → ${current.width} × ${current.height}`))
  if (old.shared !== next.shared)
    result.push({
      ...note('Shared styles changed', 'Compare the styles supplied by components and design tokens.'),
      locate: 'visual',
    })
  let foundText = false
  for (const [key, after] of next.fields) {
    const before = old.fields.get(key)
    if (!before || before.value === after.value) continue
    if (after.label === 'Text changed') foundText = true
    result.push({
      ...note(after.label, after.value),
      before: [before.selector],
      after: [after.selector],
      values: [before.value, after.value],
    })
  }
  if (!foundText && old.text !== next.text && old.elements === next.elements)
    result.push({ ...note('Text changed', 'Text was added, removed or reordered.'), locate: 'text' })
  if (old.markup !== next.markup) {
    const delta = next.elements - old.elements
    const label = delta
      ? `${Math.abs(delta)} ${Math.abs(delta) === 1 ? 'element' : 'elements'} ${delta > 0 ? 'more' : 'fewer'} in the saved frame`
      : 'Compare the design'

    const shared = result.find((g) => g.locate)
    if (shared) shared.detail += ' ' + label + '. Compare both versions.'
    else
      result.push({
        ...note(label, 'Compare the saved versions for changes to content, layout or styling.'),
        locate: 'visual',
      })
  }
  if (!result.length)
    result.push({
      ...note('Check the saved frame', 'No specific difference identified. Check the entire frame before approving.'),
      locate: 'visual',
    })
  const knownText = result.filter((g) => g.label === 'Text changed' && g.values).flatMap((g) => g.after)
  for (const g of result) if (g.locate === 'visual') g.knownText = knownText
  return result
}

export function highlighted(html: string, selectors: string[], previous: boolean) {
  if (!selectors.length) return html
  return (
    html +
    `<style>${selectors.join(',')}{outline:2px solid ${previous ? '#f58a43' : '#0177d3'}!important;outline-offset:3px!important}</style>`
  )
}

// Compare the sandboxed documents after style resolution. A rule can change
// hundreds of lines away from the element it actually paints.
export function renderedChanges(before: Document, after: Document, knownText: string[] = []) {
  const hits: { before?: Element; after?: Element; reason: string }[] = []
  const props = [
    'background-color',
    'background-image',
    'color',
    'box-shadow',
    'border-color',
    'border-width',
    'border-style',
    'outline',
    'mask-image',
    'object-fit',
    'background-position',
    'background-size',
    'border-radius',
    'opacity',
    'visibility',
    'transform',
    'font-family',
    'font-style',
    'font-size',
    'font-weight',
    'line-height',
    'letter-spacing',
    'text-decoration',
    'text-transform',
    'fill',
    'stroke',
    'filter',
    'clip-path',
    'padding',
    'margin',
    'gap',
    'width',
    'height',
    'display',
    'position',
    'order',
    'flex-direction',
    'grid-template-columns',
    'grid-template-rows',
    'grid-area',
    'right',
    'bottom',
    'translate',
    'rotate',
    'scale',
    'z-index',
    'top',
    'left',
    'justify-content',
    'align-items',
  ]
  const listed = new Set(knownText)
  const markers: typeof hits = []
  function pseudo(a: Element, b: Element) {
    for (const part of ['::before', '::after']) {
      const l = before.defaultView!.getComputedStyle(a, part)
      const r = after.defaultView!.getComputedStyle(b, part)
      if (
        l.content !== r.content ||
        (l.content !== 'none' && props.some((k) => l.getPropertyValue(k) !== r.getPropertyValue(k)))
      )
        return part
    }
  }
  const visible = (el: Element) => !!visibleBounds(el)
  function compare(a: Element, b: Element) {
    if (a.matches('style,script,template,noscript,defs')) return
    const left = before.defaultView!.getComputedStyle(a)
    const right = after.defaultView!.getComputedStyle(b)
    const prop = props.find((key) => left.getPropertyValue(key) !== right.getPropertyValue(key))
    const changed = ['src', 'srcset', 'alt', 'placeholder', 'poster', 'value', 'd', 'aria-label'].find(
      (key) => a.getAttribute(key) !== b.getAttribute(key),
    )
    const text = (el: Element) =>
      Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent?.trim())
        .join('')
    const reason =
      changed ||
      (a.tagName !== b.tagName
        ? 'element'
        : text(a) !== text(b) && !listed.has(position(b))
          ? 'content'
          : prop || pseudo(a, b))
    if (!reason && a.getAttribute(attr.id) !== b.getAttribute(attr.id) && visible(a) && visible(b))
      markers.push({ before: a, after: b, reason: 'comment anchor changed · no detected style difference' })
    const start = hits.length
    const children = (el: Element) =>
      Array.from(el.children).filter((x) => !x.matches('style,script,template,noscript,defs'))
    const old = children(a),
      next = children(b)
    // Match a common suffix so inserting one item doesn't flag everything below it.
    let end = 0
    if (old.length !== next.length)
      while (
        end < Math.min(old.length, next.length) &&
        old[old.length - 1 - end]!.isEqualNode(next[next.length - 1 - end]!)
      )
        end++
    for (let i = 0; i < Math.max(old.length, next.length) - end; i++) {
      const x = i < old.length - end ? old[i] : undefined,
        y = i < next.length - end ? next[i] : undefined
      if (x && y) compare(x, y)
      else if (x ? visible(x) : y && visible(y))
        hits.push({ before: x, after: y, reason: x ? 'removed element' : 'added element' })
    }
    for (let i = 1; i <= end; i++) compare(old[old.length - i]!, next[next.length - i]!)
    // Prefer a changed child over the resulting resize of its container.
    if (reason && (hits.length === start || (reason !== 'width' && reason !== 'height')) && (visible(a) || visible(b)))
      hits.push({ before: visible(a) ? a : undefined, after: visible(b) ? b : undefined, reason })
  }
  compare(before.body, after.body)
  return hits.length ? hits : markers
}

export function visibleBounds(el: Element) {
  const win = el.ownerDocument.defaultView
  if (!win || el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return undefined
  const r = el.getBoundingClientRect()
  let left = Math.max(0, r.left),
    right = Math.min(win.innerWidth, r.right)
  let top = Math.max(0, r.top),
    bottom = Math.min(win.innerHeight, r.bottom)
  // checkVisibility includes opacity and visibility, but not the frame or overflow clips.
  for (let parent = el.parentElement; parent && right > left && bottom > top; parent = parent.parentElement) {
    const style = win.getComputedStyle(parent)
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
    const box = parent.getBoundingClientRect()
    if (style.overflowX !== 'visible') {
      left = Math.max(left, box.left)
      right = Math.min(right, box.right)
    }
    if (style.overflowY !== 'visible') {
      top = Math.max(top, box.top)
      bottom = Math.min(bottom, box.bottom)
    }
  }
  return right > left && bottom > top ? { left, top, right, bottom } : undefined
}
