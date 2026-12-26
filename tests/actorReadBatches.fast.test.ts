import { describe, expect, it } from 'vitest'
import { readBatches, readInBatches } from '../server/actorFrames'
import type { ActorFrame } from '../actors/actor'

/* canvas-actors: a canvas loads from its actor as an index, then its frames in
   reads of bounded size, since one answer with every frame whole stopped coming
   back once a canvas held tens of megabytes. */

const entry = (id: string, htmlLength: number) => ({ id, updatedAt: 1, htmlLength })
const frame = (id: string) => ({ id }) as ActorFrame
/** one entry per id, each filling a read on its own */
const alone = (...ids: string[]) => ids.map((id) => entry(id, 10))

describe('readBatches', () => {
  it('reads nothing for an empty canvas', () => {
    expect(readBatches([])).toEqual([])
  })

  it('fills each read up to the limit, in index order', () => {
    expect(readBatches([entry('a', 4), entry('b', 4), entry('c', 4), entry('d', 1)], 10)).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ])
  })

  it('keeps a frame that fills the read exactly in the same batch', () => {
    expect(readBatches([entry('a', 4), entry('b', 6), entry('c', 1)], 10)).toEqual([['a', 'b'], ['c']])
  })

  it('reads a frame larger than the limit on its own', () => {
    expect(readBatches([entry('a', 2), entry('huge', 25), entry('b', 2)], 10)).toEqual([['a'], ['huge'], ['b']])
  })
})

describe('readInBatches', () => {
  it('reads every batch, at most three at once', async () => {
    let running = 0
    let most = 0
    const read = async (ids: string[]) => {
      most = Math.max(most, ++running)
      await new Promise<void>((resolve) => setImmediate(resolve))
      running--
      return ids.map(frame)
    }
    const result = await readInBatches(alone('a', 'b', 'c', 'd', 'e', 'f', 'g'), read, undefined, 10)
    expect(result.failed).toEqual([])
    expect(result.frames.map((f) => f.id).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
    expect(most).toBe(3)
  })

  it('stops handing out reads after a failure, waits out the ones in flight and reports what it did not read', async () => {
    const asked: string[] = []
    let inFlight = 0
    const read = async (ids: string[]) => {
      asked.push(...ids)
      inFlight++
      try {
        if (ids[0] === 'a') throw new Error('actor away')
        await new Promise<void>((resolve) => setImmediate(resolve))
        return ids.map(frame)
      } finally {
        inFlight--
      }
    }
    const result = await readInBatches(alone('a', 'b', 'c', 'd', 'e', 'f'), read, undefined, 10)
    /* the two reads started with the failed one finish before it returns */
    expect(inFlight).toBe(0)
    expect(asked.sort()).toEqual(['a', 'b', 'c'])
    expect(result.frames.map((f) => f.id).sort()).toEqual(['b', 'c'])
    expect(result.failed.sort()).toEqual(['a', 'd', 'e', 'f'])
    expect((result.error as Error).message).toBe('actor away')
  })

  it('stops handing out reads once told to stop, without an error', async () => {
    const asked: string[] = []
    const read = async (ids: string[]) => {
      asked.push(...ids)
      return ids.map(frame)
    }
    const result = await readInBatches(alone('a', 'b', 'c', 'd', 'e'), read, () => asked.length > 0, 10)
    expect(result.error).toBeUndefined()
    expect(asked).toEqual(['a'])
    expect(result.frames).toEqual([frame('a')])
    expect(result.failed.sort()).toEqual(['b', 'c', 'd', 'e'])
  })
})
