import { describe, expect, it, vi } from 'vitest'
import { INITIAL_FEN } from 'chessops/fen'
import { createMockMaia, createMockStockfish } from '../engine/mock'
import { applyMove, uciToSan } from './treeBuilder'
import { analyzeGameForDisagreements, analyzePositionForDisagreement, DEFAULT_WIN_FINDER_CONFIG } from './winFinder'
import { winFinderValues } from './winFinderValues'

const config = { ...DEFAULT_WIN_FINDER_CONFIG, skipFirstPly: 0 }
const start = { fen: INITIAL_FEN, ply: 0 }
const next = { fen: applyMove(INITIAL_FEN, 'e2e4')!, ply: 1 }

async function engines() {
  const sf = createMockStockfish()
  const maia = createMockMaia()
  await sf.init()
  await maia.init()
  return { sf, maia }
}

describe('Win Finder game optimization', () => {
  it('skips impossible spreads and forced moves only in filtered game analysis', async () => {
    const { sf, maia } = await engines()
    sf.setMoveEvaluations({ e2e4: 1 })
    const predict = vi.spyOn(maia, 'predictBatch')
    const forced = { fen: '7k/8/6K1/8/8/8/8/7R b - - 0 1', ply: 1 }
    const game = await analyzeGameForDisagreements([start, forced], config, sf, maia)
    expect(game.analyzedPositions).toBe(2)
    expect(game.positions).toEqual([])
    expect(predict).not.toHaveBeenCalled()
    const result = await analyzePositionForDisagreement(start.fen, 0, sf, maia, config)
    expect(result.allMoves).toHaveLength(20)
    expect(predict).toHaveBeenCalledOnce()
    for (const minDisagreement of [0, -1]) {
      const unfiltered = await analyzeGameForDisagreements([start, forced], { ...config, minDisagreement }, sf, maia)
      expect(unfiltered.positions[0]).toEqual(result)
      expect(unfiltered.positions[1].allMoves).toHaveLength(1)
    }
  })

  it('keeps a score exactly at the maximum achievable cutoff', async () => {
    const { sf, maia } = await engines()
    sf.setMoveEvaluations({ e2e4: 0.75, d2d4: 0.625 })
    const predictValuesBatch = vi.fn(async (fens: string[]) => fens.map((_, i) => i ? 1 : 0))
    const minDisagreement = 1 / (0.125 + 0.01)
    const result = await analyzeGameForDisagreements([start], { ...config, sfTopN: 2, minDisagreement },
      sf, Object.assign(maia, { predictValuesBatch }))
    expect(result.positions[0].disagreementScore).toBe(minDisagreement)
    expect(predictValuesBatch).toHaveBeenCalledOnce()
  })

  it('stops after two candidates only when neither a known nor unseen winner can qualify', async () => {
    const { sf, maia } = await engines()
    sf.setMoveEvaluations({ e2e4: 0.75, d2d4: 0.625 })
    const opts = { ...config, sfTopN: 2, minDisagreement: 0.5 / (0.125 + 0.01) }
    maia.setValueOverride(0.25)
    const predict = vi.spyOn(maia, 'predictBatch')
    const result = await analyzeGameForDisagreements([start], opts, sf, maia)
    expect(result.positions).toEqual([])
    expect(predict.mock.calls.map(([batch]) => batch.length)).toEqual([2])
  })

  it.each(['e2e4', 'b1c3'])('preserves a borderline winner on %s across split batches', async uci => {
    const { sf, maia } = await engines()
    sf.setMoveEvaluations({ e2e4: 0.75, d2d4: 0.625 })
    const opts = { ...config, sfTopN: 2, minDisagreement: 0.5 / (0.125 + 0.01) }
    const winner = applyMove(start.fen, uci)
    maia.predictBatch = async fens => fens.map(fen => ({
      policy: {}, value: fen === winner ? 0 : 0.5, eloLevel: 1500,
    }))
    const full = await analyzePositionForDisagreement(start.fen, 0, sf, maia, opts)
    const predict = vi.spyOn(maia, 'predictBatch')
    const result = await analyzeGameForDisagreements([start], opts, sf, maia)
    expect(predict.mock.calls.map(([batch]) => batch.length)).toEqual([2, 18])
    expect(result.positions).toStrictEqual([full])
    expect(full.maiaTopMove.uci).toBe(uci)
  })

  it('matches full sequential rankings, stable ties, metadata and truncation', async () => {
    const { sf, maia } = await engines()
    const positions = [start, { ...next, path: [0], playedMove: 'e5' },
      { fen: 'r3k2r/1P6/8/3pP3/8/8/8/R3K2R w KQkq d6 0 20', ply: 38 },
      { ...next, ply: 39 }, { fen: '7k/6Q1/6K1/8/8/8/8/8 b - - 0 1', ply: 40 }]
    const opts = { ...config, minDisagreement: 0, skipFirstPly: 1, maxResults: 3 }
    const value = (fen: string) => [...fen].reduce((v, c) => (v * 31 + c.charCodeAt(0)) % 101, 0) / 100
    maia.predictBatch = async fens => fens.map(fen => ({ policy: {}, eloLevel: 1500, value: value(fen) }))
    const reference = []
    for (const pos of positions.slice(1)) {
      const full = await analyzePositionForDisagreement(pos.fen, pos.ply, sf, maia, opts)
      for (const move of full.allMoves) {
        expect(move.move).toBe(uciToSan(pos.fen, move.uci))
        expect(move.maiaWinrate).toBe(1 - value(applyMove(pos.fen, move.uci)!))
      }
      reference.push({ ...full, ...pos })
    }
    reference.sort((a, b) => b.disagreementScore - a.disagreementScore)
    const result = await analyzeGameForDisagreements(positions, opts, sf, maia)
    expect(result.analyzedPositions).toBe(4)
    expect(result.positions).toStrictEqual(reference.slice(0, opts.maxResults))
  })

  it('deduplicates, restores order, isolates adapters and ELOs, and limits batch size', async () => {
    const { maia } = await engines()
    const predictValuesBatch = vi.fn(async (fens: string[]) => fens.map(Number))
    const adapter = Object.assign(maia, { predictValuesBatch })
    const run = (fens: string[], elo = 1500) => winFinderValues(adapter, fens, elo, () => {})
    expect(await run(['0', '1', '0'])).toEqual([0, 1, 0])
    expect(await run(['1', '0'])).toEqual([1, 0])
    await run(['0'], 1600)
    expect(predictValuesBatch.mock.calls.map(args => args[0])).toEqual([['0', '1'], ['0']])
    await run(Array.from({ length: 65 }, (_, i) => String(i + 2)))
    expect(predictValuesBatch.mock.calls.slice(2).map(args => args[0].length)).toEqual([64, 1])
    const other = Object.assign(createMockMaia(), { predictValuesBatch })
    await winFinderValues(other, ['0'], 1500, () => {})
    expect(predictValuesBatch).toHaveBeenCalledTimes(5)
  })

  it('refreshes cache hits and evicts the oldest scalar at capacity', async () => {
    const { maia } = await engines()
    const predictValuesBatch = vi.fn(async (batch: string[]) => batch.map(() => 0.5))
    const adapter = Object.assign(maia, { predictValuesBatch })
    const run = (fens: string[]) => winFinderValues(adapter, fens, 1500, () => {})
    await run(Array.from({ length: 4096 }, (_, i) => String(i)))
    await run(['0', '4096'])
    await run(['0', '1', '4096'])
    expect(predictValuesBatch.mock.calls.at(-1)?.[0]).toEqual(['1'])
  })

  it('overlaps one SF search, retries its cancellation and reuses game values on rerun', async () => {
    const { sf, maia } = await engines()
    const evaluate = sf.evaluate.bind(sf)
    let active = 0
    let peak = 0
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const original = maia.predictBatch.bind(maia)
    const predict = vi.spyOn(maia, 'predictBatch')
    predict.mockImplementationOnce(async fens => {
      await gate
      return original(fens)
    })
    sf.evaluate = async (fen, opts) => {
      peak = Math.max(peak, ++active)
      try {
        if (++calls === 2) {
          release()
          throw new Error('cancelled by new request')
        }
        return await evaluate(fen, opts)
      } finally {
        active--
      }
    }
    const progress = vi.fn()
    const run = () => analyzeGameForDisagreements([start, next, start], { ...config, minDisagreement: 0 }, sf, maia, progress)
    const first = await run()
    expect(first.positions).toHaveLength(3)
    expect(progress.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]])
    expect(calls).toBe(4)
    expect((await run()).positions).toEqual(first.positions)
    expect(peak).toBe(1)
    expect(predict).toHaveBeenCalledTimes(2)
  })

  it('drains pending SF without retry or additional progress when cancelled during Maia', async () => {
    const { sf, maia } = await engines()
    let cancelled = false
    const evaluate = sf.evaluate.bind(sf)
    const search = vi.spyOn(sf, 'evaluate').mockImplementationOnce(evaluate).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      throw new Error('cancelled by new request')
    })
    const predict = vi.spyOn(maia, 'predictBatch').mockImplementation(async fens => {
      await Promise.resolve()
      cancelled = true
      return fens.map(() => ({ policy: {}, value: 0, eloLevel: 1500 }))
    })
    const progress = vi.fn()
    const result = await analyzeGameForDisagreements([start, next, start], config, sf, maia, progress, () => cancelled)
    expect(result.positions).toEqual([])
    expect(search).toHaveBeenCalledTimes(2)
    expect(predict).toHaveBeenCalledOnce()
    expect(progress).toHaveBeenCalledOnce()
  })
})
