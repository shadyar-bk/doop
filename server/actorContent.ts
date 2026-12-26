import { actors } from './actorClient.ts'
import type {
  ActorComponent,
  ActorRevision,
  ActorSeed,
  ActorToken,
  CanvasContent,
  RevisionKey,
} from '../actors/actor.ts'
import { MAX_COMPONENT_HISTORY, type ComponentDef, type ComponentSnapshot } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { Canvas } from '../shared/types.ts'
import type { LoadedContent } from './canvasContent.ts'
import { chunksBySize, chunksOf } from './chunks.ts'

/**
 * What the frames of a canvas on an actor are rendered from, kept in that actor alone: the
 * canvas's components, their earlier revisions, its design tokens and its token themes
 * (actors/actor.ts `content`). Postgres holds none of them; they are read from the actor the
 * first time something needs the canvas (`loadActorContent`, through `store.loadContent`).
 */

/** A canvas's components, tokens and themes, read whole from its actor for the store to take
 *  into memory: the index first, then the components and their revisions a bounded few at a
 *  time, sized by the lengths the index gives. Rejects when the actor does not answer or does
 *  not hold something its own index lists: a canvas is never taken for one with fewer
 *  components than it has. */
export async function loadActorContent(canvasId: string): Promise<LoadedContent> {
  const actor = actors.CanvasActor.get(canvasId)
  const index = (await actor.content()) as CanvasContent
  const components = await readDefinitions(canvasId, index, {
    componentsOf: async (ids) => (await actor.componentsOf(ids)) as ActorComponent[],
    revisionsOf: async (keys) => (await actor.revisionsOf(keys)) as ActorRevision[],
  })
  /* by name, as a canvas read from the database lists them */
  components.sort(byName)
  const themes = index.settings[THEMES_KEY]
  return {
    components,
    /* the index lists them in order already */
    tokens: index.tokens.map((row) => row.token as unknown as DesignToken),
    themes: Array.isArray(themes) ? themes.filter((theme): theme is string => typeof theme === 'string') : undefined,
  }
}

/** Both actor reads return rows in request order, omitting any missing keys. */
export async function readDefinitions(
  canvasId: string,
  index: Pick<CanvasContent, 'components' | 'revisions'>,
  actor: {
    componentsOf(ids: string[]): Promise<ActorComponent[]>
    revisionsOf(keys: RevisionKey[]): Promise<ActorRevision[]>
  },
): Promise<ComponentDef[]> {
  const defs = new Map<string, ComponentDef>()
  for (const batch of readBatches(index.components)) {
    const rows = await actor.componentsOf(batch.map((entry) => entry.id))
    if (rows.length !== batch.length)
      throw new Error(`canvas ${canvasId}'s actor answered ${rows.length} of ${batch.length} components`)
    for (const [i, row] of rows.entries()) {
      const def = row.def as unknown as ComponentDef
      if (row.id !== batch[i]!.id || def.id !== row.id) throw new Error(`Unexpected component for canvas ${canvasId}`)
      defs.set(row.id, { ...def, history: [] })
    }
  }
  for (const batch of readBatches(index.revisions)) {
    const rows = await actor.revisionsOf(batch.map(({ componentId, rev }) => ({ componentId, rev })))
    if (rows.length !== batch.length)
      throw new Error(`canvas ${canvasId}'s actor answered ${rows.length} of ${batch.length} revisions`)
    for (const [i, row] of rows.entries()) {
      const key = batch[i]!
      const def = defs.get(row.componentId)
      const snapshot = row.snapshot as unknown as ComponentSnapshot
      if (!def || row.componentId !== key.componentId || row.rev !== key.rev || snapshot.rev !== row.rev)
        throw new Error(`Unexpected revision for canvas ${canvasId}`)
      def.history.push(snapshot)
    }
  }
  for (const def of defs.values()) def.history = def.history.sort((a, b) => a.rev - b.rev).slice(-MAX_COMPONENT_HISTORY)
  return [...defs.values()]
}

const THEMES_KEY = 'tokenThemes'
/** JSON in one read, by the sizes the index gives (bytes, never below the characters) */
const BATCH_LENGTH = 4_000_000

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** A definition as the actor keeps it, beside its revisions (`actorRevisions`). */
function actorComponent(def: ComponentDef): ActorComponent {
  return { id: def.id, rev: def.rev, updatedAt: def.updatedAt, def: definitionOf(def) }
}

function actorRevisions(componentId: string, history: readonly ComponentSnapshot[]): ActorRevision[] {
  return history.map((entry) => ({ componentId, rev: entry.rev, snapshot: { ...entry } }))
}

function actorToken(token: DesignToken): ActorToken {
  return { name: token.name, order: token.order, updatedAt: token.updatedAt, token: { ...token } }
}

/** A copied canvas's components, tokens and themes, as its empty actor is filled with them
 *  (`CanvasActor.seed`, server/actorFrames.ts `seedActorCanvas`). */
export function seedContent(canvas: Canvas): Omit<ActorSeed, 'frames'> {
  const themes = canvas.tokenThemes
  return {
    components: (canvas.components ?? []).map(actorComponent),
    revisions: (canvas.components ?? []).flatMap((def) => actorRevisions(def.id, def.history)),
    tokens: (canvas.tokens ?? []).map(actorToken),
    settings: themes?.length ? { [THEMES_KEY]: [...themes] } : {},
  }
}

/** A definition as the actor keeps it: without its earlier revisions, which are rows of their own. */
function definitionOf(def: ComponentDef): Omit<ComponentDef, 'history'> {
  const { history: _history, ...definition } = def
  return definition
}

/** What the index lists, in reads small enough for one answer each. */
const readBatches = <Entry extends { length: number }>(entries: readonly Entry[]) =>
  chunksBySize(entries, (entry) => entry.length, BATCH_LENGTH).flatMap((batch) => chunksOf(batch, 50))
