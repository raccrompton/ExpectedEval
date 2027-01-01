import type { MaiaAdapter } from '../engine/types'

const MAX_VALUES = 4096
const BATCH_SIZE = 64

// Keep model instances isolated and let the cache die with the adapter.
const caches = new WeakMap<MaiaAdapter, Map<string, number>>()

export async function winFinderValues(
  maia: MaiaAdapter,
  fens: string[],
  eloLevel: number,
  checkCancel: () => void,
): Promise<number[]> {
  let cache = caches.get(maia)
  if (!cache) {
    cache = new Map()
    caches.set(maia, cache)
  }

  const values = new Map<string, number>()
  const missing: string[] = []
  for (const fen of new Set(fens)) {
    const key = `${eloLevel}::${fen}`
    const value = cache.get(key)
    if (value === undefined) {
      missing.push(fen)
    } else {
      cache.delete(key)
      cache.set(key, value)
      values.set(fen, value)
    }
  }

  for (let i = 0; i < missing.length; i += BATCH_SIZE) {
    checkCancel()
    const batch = missing.slice(i, i + BATCH_SIZE)
    const predictions = maia.predictValuesBatch
      ? await maia.predictValuesBatch(batch, { eloLevel })
      : (await maia.predictBatch(batch, { eloLevel })).map(result => result.value)
    checkCancel()
    if (predictions.length !== batch.length) throw new Error('Incomplete Maia batch')
    for (const [index, fen] of batch.entries()) {
      const value = predictions[index]
      values.set(fen, value)
      cache.set(`${eloLevel}::${fen}`, value)
      if (cache.size > MAX_VALUES) cache.delete(cache.keys().next().value!)
    }
  }

  return fens.map(fen => values.get(fen)!)
}
