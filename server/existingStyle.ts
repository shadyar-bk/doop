import { canvasPages, COMPONENTS_PAGE, framePageId } from '../shared/pages.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import type { ComponentDef } from '../shared/components.ts'
import { componentClosure } from '../shared/frameCompose.ts'
import { styleIn } from './authoredCss.ts'
import { frameStyle, placedIn } from './storedText.ts'

/**
 * What an agent should know before adding to a canvas that already has a look: the colors
 * and fonts its frames share. Without it an agent asked
 * for "one more page" copies hex values and redraws the nav by hand, and the canvas ends up
 * with seven copies of a header instead of a component and a set of tokens.
 */

/** Below this many frames there is no established style to read, only a first frame. */
const MIN_FRAMES = 2
const MAX_COLORS = 8
const MAX_FONTS = 4

export interface ExistingStyle {
  frames: number
  /** most shared first; only filled when the canvas has no tokens */
  colors: { value: string; frames: number }[]
  fonts: { family: string; frames: number }[]
}

/** How many frames name each value, most first. */
function mostShared(counts: Map<string, number>, limit: number) {
  return [...counts]
    .map(([value, frames]) => ({ value, frames }))
    .sort((a, b) => b.frames - a.frames)
    .slice(0, limit)
}

/** The colors and fonts each frame shows: those its own HTML names, and those in the markup of the
 *  components it uses, as they are now. */
function shownStyles(defs: readonly ComponentDef[], frames: readonly Frame[]) {
  const brought = new Map<string, { colors: string[]; fonts: string[] }>()
  const broughtBy = (id: string) => {
    let style = brought.get(id)
    if (!style)
      brought.set(
        id,
        (style = styleIn(
          componentClosure([id], defs)
            .map(({ template }) => template)
            .join('\n'),
        )),
      )
    return style
  }
  const colors = new Map<string, number>()
  const fonts = new Map<string, number>()
  for (const frame of frames) {
    const own = frameStyle(frame)
    const frameColors = new Set(own.colors)
    const frameFonts = new Set(own.fonts)
    for (const id of placedIn(frame, defs).keys()) {
      const style = broughtBy(id)
      for (const color of style.colors) frameColors.add(color)
      for (const font of style.fonts) frameFonts.add(font)
    }
    for (const color of frameColors) colors.set(color, (colors.get(color) ?? 0) + 1)
    for (const font of frameFonts) fonts.set(font, (fonts.get(font) ?? 0) + 1)
  }
  return {
    colors: mostShared(colors, MAX_COLORS),
    fonts: mostShared(fonts, MAX_FONTS).map(({ value, frames }) => ({ family: value, frames })),
  }
}

/** The established style of a canvas, or null when it has fewer than two of the user's frames. */
export function existingStyle(canvas: Canvas): ExistingStyle | null {
  /* the Components page holds the library's mains, not screens in the canvas's style */
  const library = new Set(
    canvasPages(canvas)
      .filter((page) => page.name === COMPONENTS_PAGE)
      .map((page) => page.id),
  )
  const frames = canvas.frames.filter((frame) => !frame.demo && !library.has(framePageId(canvas, frame)))
  if (frames.length < MIN_FRAMES) return null
  /* with tokens the palette is already named: nothing to read off the frames */
  if ((canvas.tokens ?? []).length) return { frames: frames.length, colors: [], fonts: [] }
  return { frames: frames.length, ...shownStyles(canvas.components ?? [], frames) }
}

/** What to do with it, in the words both get_canvas and the resident kickoff use. */
export function existingStyleBrief(style: ExistingStyle, { tokens }: { tokens: boolean }): string {
  const lines = [
    `This canvas already has a style: ${style.frames} frames set it. New work follows it rather than a fresh brief.`,
  ]
  if (!tokens) {
    const colors = style.colors.map((color) => `${color.value} (${color.frames} frames)`).join(', ')
    const fonts = style.fonts.map((font) => `${font.family} (${font.frames} frames)`).join(', ')
    lines.push(
      'It has no design tokens yet. Before your first new frame, read its values off the existing frames' +
        (colors
          ? ` (shared colors: ${colors}` + (fonts ? `; fonts: ${fonts})` : ')')
          : fonts
            ? ` (fonts: ${fonts})`
            : '') +
        ' and get_frame on a page or two for type sizes, radii and spacing, then create them with create_tokens by role ' +
        'and write var(--name) in what you add.',
    )
  }
  lines.push(
    'Do not rewrite the existing frames to use new tokens or components unless the human asked: ' +
      'when you finish, offer to bring them onto the same tokens and components.',
  )
  return lines.join(' ')
}
