import { editing } from './textSelection'
import { DOOP_ATTR } from '../../shared/doopAttrs'

/* The runtime's own stylesheets. Each is adopted rather than a <style> tag:
   the morph would wipe a tag from <head>, and no save or export carries an
   adopted sheet (serialize.ts leaves them out by identity). */

/* horizontal overscroll inside a frame must not chain to the parent page,
   where the browser turns it into a history back/forward swipe. A frame
   is an artboard, so it never wears a scrollbar either (its content still
   scrolls): important, and html:root so a design's own :root or body.x
   rule cannot outrank it. */
export let vSheet: CSSStyleSheet | null = null
/* ⌘Y outline mode: every box drawn as a hairline, fills and shadows off. */
export let vOutlineSheet: CSSStyleSheet | null = null
/* An edit is not an interaction: while one is applied (a new version of the
   html morphed in, a drag or scrub previewing) the design's transitions are
   held still, so an element jumps to its new box at once instead of trailing
   the pointer or being measured mid-way by the outline. Holds nest (a remote
   update can land mid-drag). Releasing flushes style first, so lifting the
   rule starts no transition of its own.
   In a layer: a layered !important outranks an unlayered one whatever its
   specificity, so a design's own `#id { transition: … !important }` is held
   too. Only an inline `style="transition: … !important"` is out of reach. */
export let stillSheet: CSSStyleSheet | null = null
let stillHolds = 0
/* The canvas's cursor, worn by the whole document. On the canvas the frame
   sits under a shield that takes the pointer, but the browser can still
   show the cursor the document asks for (a link's hand, a design's
   cursor:pointer) instead of the canvas's. So the editor sends the cursor it
   wants here (doop:cursor) and the document wears it; while text is edited
   the document's own cursors apply. The prototype player never sends one,
   so a played design keeps its cursors. */
export let vCursorSheet: CSSStyleSheet | null = null
let canvasCursor: string | null = null
let cursorRule = ''

/* On macOS Chromium can reuse a 28px system font at 1x for 14px at
   2x, including its optical size. An unsupported axis keys the font cache
   by density without changing the font's own automatic optical sizing.
   A universal rule would shadow inherited axes, so skip authored settings. */
let densityRule: CSSMediaRule | undefined
export function syncFontDensity(html: string) {
  if (!vSheet || navigator.platform !== 'MacIntel' || !/Chrom(?:e|ium)\//.test(navigator.userAgent)) return
  const enabled =
    /(?:\bsystem-ui|\bui-sans-serif|-apple-system)\b/i.test(html) &&
    !/font-(?:variation-settings|optical-sizing)\s*:/i.test(html)
  if (!densityRule && enabled) {
    /* Resolution queries change before layout. Cover 16x canvas zoom on
       up to 4x displays. Switching text rendering on adjacent densities
       also invalidates Chromium's cached 16px at 3x for 12px at 4x. */
    let rules = ''
    for (let d = 2; d <= 64; d++) {
      const rendering = d % 2 ? 'auto' : 'geometricPrecision'
      rules += `@media(min-resolution:${d}dppx){*{font-variation-settings:"D00P" ${d}}:where(:root){text-rendering:${rendering}}}`
    }
    const index = vSheet.insertRule(`@media all{${rules}}`, vSheet.cssRules.length)
    densityRule = vSheet.cssRules[index] as CSSMediaRule
  }
  const media = enabled ? 'all' : 'not all'
  if (densityRule && densityRule.media.mediaText !== media) densityRule.media.mediaText = media
}

export function installSheets(): void {
  try {
    vSheet = new CSSStyleSheet()
    vSheet.replaceSync(
      `html,body{overscroll-behavior-x:none}html:root,html:root>body{scrollbar-width:none!important}html:root::-webkit-scrollbar,html:root>body::-webkit-scrollbar{display:none!important}[data-v-path-hidden],[data-v-crop-hidden]{visibility:hidden!important}[data-v-crop-bg-hidden]{background-image:none!important}svg[${DOOP_ATTR.drawing}="path"]{overflow:visible}`,
    )
    document.adoptedStyleSheets = document.adoptedStyleSheets.concat(vSheet)
  } catch {
    /* an engine without constructable sheets goes without */
  }
  try {
    vOutlineSheet = new CSSStyleSheet()
    vOutlineSheet.replaceSync(
      'html,body{background:transparent!important}body *{outline:1px solid rgba(1,119,211,.6)!important;outline-offset:-1px!important;background:transparent!important;box-shadow:none!important;text-shadow:none!important}body img,body video,body canvas,body svg{opacity:.25!important}',
    )
  } catch {
    /* no outline mode */
  }
  try {
    stillSheet = new CSSStyleSheet()
    stillSheet.replaceSync('@layer doop-still{*,*::before,*::after{transition:none!important}}')
  } catch {
    /* transitions run during edits */
  }
  try {
    vCursorSheet = new CSSStyleSheet()
  } catch {
    /* the document keeps its own cursors */
  }
}

export function holdStill(): void {
  if (!stillSheet || stillHolds++ > 0) return
  document.adoptedStyleSheets = document.adoptedStyleSheets.concat(stillSheet)
}

export function releaseStill(): void {
  if (!stillSheet || stillHolds === 0 || --stillHolds > 0) return
  void getComputedStyle(document.documentElement).transitionProperty
  void document.documentElement.offsetWidth
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== stillSheet)
}

/** the cursor the editor asks for (a cursor value, never rules), or null */
export function setCanvasCursor(cursor: unknown): void {
  /* a brace is refused: it would add rules of its own */
  canvasCursor = typeof cursor === 'string' && cursor && !/[{}<]/.test(cursor) ? cursor : null
  applyCursor()
}

export function applyCursor(): void {
  if (!vCursorSheet) return
  const on = !!canvasCursor && !editing
  /* a rule on every element restyles the whole document, so only when the
     cursor or whether it applies actually changes */
  if (on && cursorRule !== canvasCursor) {
    vCursorSheet.replaceSync('*,*::before,*::after{cursor:' + canvasCursor + '!important}')
    cursorRule = canvasCursor!
  }
  const adopted = document.adoptedStyleSheets
  if (on === adopted.indexOf(vCursorSheet) >= 0) return
  const rest = adopted.filter((s) => s !== vCursorSheet)
  document.adoptedStyleSheets = on ? rest.concat(vCursorSheet) : rest
}

export function setOutlines(on: boolean): void {
  if (!vOutlineSheet) return
  const rest = document.adoptedStyleSheets.filter((s) => s !== vOutlineSheet)
  document.adoptedStyleSheets = on ? rest.concat(vOutlineSheet) : rest
}
