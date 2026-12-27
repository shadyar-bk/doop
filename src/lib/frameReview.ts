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
}

interface Link {
  label: string
  selector: string
  target: string
  frameTarget: boolean
  action: string
}

/* Only numeric positions enter preview CSS. Never interpolate frame text, IDs or URLs. */
function position(el: Element) {
  const path: string[] = []
  for (let node: Element | null = el; node?.parentElement; node = node.parentElement) {
    path.unshift(`:nth-child(${Array.prototype.indexOf.call(node.parentElement.children, node) + 1})`)
  }
  return 'html>' + path.join('>')
}

function inspect(html: string) {
  const doc = new DOMParser().parseFromString(html, 'text/html')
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
    const identity = el.getAttribute(attr.id) || el.id || selector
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
  if (!previous)
    return [note('Review the saved frame', 'No exact approval copy is available. Check the entire saved version.')]
  if (previous.html === current.html && previous.width === current.width && previous.height === current.height)
    return [note('Same saved design', 'The saved document and frame size match the last approval.')]
  const old = inspect(previous.html)
  const next = inspect(current.html)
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
    result.push(note('Shared styles changed', 'Compare the styles supplied by components and design tokens.'))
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
  if (!foundText && old.text !== next.text)
    result.push(note('Text changed', 'Text was added, removed or reordered. Compare the full frame.'))
  if (old.markup !== next.markup) {
    const delta = next.elements - old.elements
    const label = delta
      ? `${Math.abs(delta)} ${Math.abs(delta) === 1 ? 'element' : 'elements'} ${delta > 0 ? 'more' : 'fewer'} in the saved frame`
      : 'Compare the design'
    const inComponent = previous.html.includes(attr.instance) || current.html.includes(attr.instance)
    result.push(
      note(
        label,
        inComponent
          ? 'The documents differ. Check shared components as well as the frame itself.'
          : 'Check both versions for content, layout and style changes.',
      ),
    )
  }
  if (!result.length)
    result.push(
      note('Check the saved frame', 'No specific difference identified. Check the entire frame before approving.'),
    )
  return result
}

export function highlighted(html: string, selectors: string[], previous: boolean) {
  if (!selectors.length) return html
  return (
    html +
    `<style>${selectors.join(',')}{outline:2px solid ${previous ? '#f58a43' : '#0177d3'}!important;outline-offset:3px!important}</style>`
  )
}
