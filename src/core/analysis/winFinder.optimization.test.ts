import { describe, expect, it, vi } from 'vitest'
import { INITIAL_FEN, parseFen } from 'chessops/fen'
import { Chess } from 'chessops/chess'
import { makeUci } from 'chessops/util'
import { createMockMaia, createMockStockfish } from '../engine/mock'
import { applyMove, uciToSan } from './treeBuilder'
import { analyzeGameForDisagreements, analyzePositionForDisagreement, DEFAULT_WIN_FINDER_CONFIG } from './winFinder'
import { winFinderValues } from './winFinderValues'
import { mainAnalyzeGameForDisagreements } from './winFinder.mainReference'
import type { PositionInput, WinFinderConfig } from './winFinder'
import type { MaiaAdapter, StockfishAdapter } from '../engine/types'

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
    // Reference is main's copied algorithm, not the refactored helpers.
    const everything = await mainAnalyzeGameForDisagreements(positions, { ...opts, maxResults: Infinity }, sf, maia)
    for (const full of everything.positions) {
      for (const move of full.allMoves) {
        expect(move.move).toBe(uciToSan(full.fen, move.uci))
        expect(move.maiaWinrate).toBe(1 - value(applyMove(full.fen, move.uci)!))
      }
    }
    const reference = await mainAnalyzeGameForDisagreements(positions, opts, sf, maia)
    const result = await analyzeGameForDisagreements(positions, opts, sf, maia)
    expect(result.analyzedPositions).toBe(4)
    expect(reference.positions).toHaveLength(opts.maxResults)
    expect(result.positions).toStrictEqual(reference.positions)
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

  it('drains the prefetched SF search before settling on cancellation or a throwing progress callback', async () => {
    for (const mode of ['cancel', 'throw'] as const) {
      const { sf, maia } = await engines()
      const evaluate = sf.evaluate.bind(sf)
      let active = 0
      let settledWhileActive = false
      sf.evaluate = async (fen, opts) => {
        active++
        try {
          if (active > 1) throw new Error('concurrent SF search')
          await new Promise(resolve => setTimeout(resolve, 10))
          return await evaluate(fen, opts)
        } finally {
          active--
        }
      }
      let cancelled = false
      maia.predictBatch = async fens => {
        if (mode === 'cancel') cancelled = true
        return fens.map(() => ({ policy: {}, value: 0.5, eloLevel: 1500 }))
      }
      const progress = vi.fn((current: number) => {
        if (mode === 'throw' && current === 2) throw new Error('progress failed')
      })
      const run = analyzeGameForDisagreements([start, next, start], { ...config, minDisagreement: 0 },
        sf, maia, progress, () => cancelled)
      const outcome = await run.then(
        value => { settledWhileActive ||= active > 0; return value },
        (error: Error) => { settledWhileActive ||= active > 0; return error },
      )
      expect(settledWhileActive).toBe(false)
      if (mode === 'cancel') expect(outcome).toMatchObject({ positions: [] })
      else expect(outcome).toEqual(new Error('progress failed'))
    }
  })
})

describe('Win Finder transient Maia cancellation', () => {
  // Four positions with minDisagreement 0, so every one must be returned.
  // Distinct FENs so the branch's value cache cannot hide a Maia call.
  const positions: PositionInput[] = ['e2e4', 'e7e5', 'g1f3']
    .reduce((acc, uci) => [...acc, applyMove(acc.at(-1)!, uci)!], [INITIAL_FEN])
    .map((fen, ply) => ({ fen, ply, path: [ply] }))
  const opts = { ...config, minDisagreement: 0 }

  // Slow SF so the prefetched search is still running while Maia retries,
  // and Maia batches that reject with a plain 'cancelled' on chosen calls.
  async function adapters(failOn: number[], onFail?: () => void, sfFailOn: number[] = []) {
    const { sf, maia } = await engines()
    const evaluate = sf.evaluate.bind(sf)
    let active = 0
    let peak = 0
    let searches = 0
    sf.evaluate = async (fen, evalOpts) => {
      peak = Math.max(peak, ++active)
      try {
        await new Promise(resolve => setTimeout(resolve, 5))
        if (sfFailOn.includes(++searches)) throw new Error('cancelled')
        return await evaluate(fen, evalOpts)
      } finally {
        active--
      }
    }
    const original = maia.predictBatch.bind(maia)
    let calls = 0
    const predict = vi.spyOn(maia, 'predictBatch').mockImplementation(async (fens, maiaOpts) => {
      if (failOn.includes(++calls)) {
        onFail?.()
        throw new Error('cancelled')
      }
      return original(fens, maiaOpts)
    })
    return { sf, maia, predict, stats: () => ({ active, peak }) }
  }

  const strip = ({ positions: found, analyzedPositions }: { positions: unknown[]; analyzedPositions: number }) =>
    ({ positions: found, analyzedPositions })

  it.each([[[1]], [[2]], [[4]], [[2, 3]]])('matches main when Maia batch calls %j reject with cancelled', async failOn => {
    const main = await adapters(failOn)
    const expected = await mainAnalyzeGameForDisagreements(positions, opts, main.sf, main.maia)
    const branch = await adapters(failOn)
    const result = await analyzeGameForDisagreements(positions, opts, branch.sf, branch.maia)
    expect(strip(result)).toStrictEqual(strip(expected))
    // A single transient failure is retried; two in a row drop that position.
    expect(result.positions).toHaveLength(failOn.length === 1 ? 4 : 3)
    expect(branch.predict).toHaveBeenCalledTimes(positions.length + 1)
    expect(main.predict).toHaveBeenCalledTimes(positions.length + 1)
    expect(branch.stats().peak).toBe(1)
  })

  // Main allows ONE retry per position, shared by both engines: SF failing
  // once and then Maia failing once drops the position.
  it('shares one retry per position across a Stockfish and a Maia cancellation', async () => {
    const main = await adapters([1], undefined, [1])
    const expected = await mainAnalyzeGameForDisagreements(positions, opts, main.sf, main.maia)
    const branch = await adapters([1], undefined, [1])
    const result = await analyzeGameForDisagreements(positions, opts, branch.sf, branch.maia)
    expect(strip(result)).toStrictEqual(strip(expected))
    expect(result.positions.map(p => p.ply)).toEqual([1, 2, 3])
    expect(branch.predict).toHaveBeenCalledTimes(positions.length)
    expect(branch.stats().peak).toBe(1)
  })

  it('does not retry Maia when the caller cancelled, and drains the pending SF search', async () => {
    let cancelled = false
    const branch = await adapters([2], () => { cancelled = true })
    let activeAtSettle = -1
    const result = await analyzeGameForDisagreements(positions, opts, branch.sf, branch.maia, undefined,
      () => cancelled).finally(() => { activeAtSettle = branch.stats().active })
    expect(result.positions).toHaveLength(1)
    expect(branch.predict).toHaveBeenCalledTimes(2)
    expect(activeAtSettle).toBe(0)
    expect(branch.stats().peak).toBe(1)
  })
})

describe('Win Finder Top-K threshold tightening', () => {
  // Repeated FENs at different plies produce exact score ties; the unique
  // tail is only reachable for Maia if Top-K pruning does not skip it.
  const line = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6', 'b5a4', 'g8f6',
    'e1g1', 'f8e7', 'f1e1', 'b7b5', 'a4b3', 'd7d6', 'c2c3', 'e8g8', 'h2h3', 'c6a5']
  const all = line.reduce((acc, uci) => [...acc, applyMove(acc.at(-1)!, uci)!], [INITIAL_FEN])
  const fens = all.slice(0, 9)
  const hash = (text: string, mod: number) => [...text].reduce((v, c) => (v * 31 + c.charCodeAt(0)) % mod, 7)
  const spreads = [0, 0, 0.02, 0.3, 0.6]
  const positions: PositionInput[] = [...fens, ...fens.slice(0, 5), ...fens.slice(2), ...all.slice(9)]
    .map((fen, ply) => ({ fen, ply, path: [ply], playedMove: `m${ply}` }))

  function adapters() {
    let searches = 0
    let predictions = 0
    const sf = createMockStockfish()
    const maia = createMockMaia()
    // Per-position spread: SF's first legal move leads by `spread`, the rest tie.
    sf.evaluate = async fen => {
      searches++
      const chess = Chess.fromSetup(parseFen(fen).unwrap()).unwrap()
      const [from, dests] = [...chess.allDests()].find(([, d]) => d.nonEmpty())!
      const first = makeUci({ from, to: dests.first()! })
      return { depth: 8, bestMove: first, cp: 0, winrate: 0.5, isMate: false,
        moveWinrates: { [first]: 0.5 + spreads[hash(fen, spreads.length)] } }
    }
    const original = maia.predictBatch.bind(maia)
    maia.predictBatch = async (batch, opts) => {
      predictions += batch.length
      return (await original(batch, opts)).map((r, i) => ({ ...r, value: hash(batch[i], 101) / 100 }))
    }
    return { sf: sf as StockfishAdapter, maia: maia as MaiaAdapter, counts: () => ({ searches, predictions }) }
  }

  async function reference(opts: WinFinderConfig) {
    const { sf, maia } = adapters()
    await sf.init()
    await maia.init()
    // main's copied, unpruned algorithm (no shared ranking code).
    return (await mainAnalyzeGameForDisagreements(positions, opts, sf, maia)).positions
  }

  it.each([
    [0, 1], [0, 2], [0, 3], [0, 5], [0, 8], [0, 12], [0, 16], [0, 20], [0, 100],
    [1, 1], [1, 4], [50, 2], [-1, 3], [0, 0], [0, -2], [0, 2.7],
  ])('minDisagreement %s, maxResults %s matches the unpruned ranking exactly', async (minDisagreement, maxResults) => {
    const opts = { ...config, minDisagreement, maxResults }
    const expected = await reference(opts)
    const { sf, maia, counts } = adapters()
    await sf.init()
    await maia.init()
    const result = await analyzeGameForDisagreements(positions, opts, sf, maia)
    expect(result.positions).toStrictEqual(expected)
    expect(counts().searches).toBe(positions.length)
  })

  it('has ties exactly at the cutoff and still prunes Maia work', async () => {
    const opts = { ...config, minDisagreement: 0, maxResults: 4 }
    const everything = await reference({ ...opts, maxResults: Infinity })
    const kth = everything[opts.maxResults - 1].disagreementScore
    // A later position with the kth score exists and must stay excluded.
    expect(everything.slice(opts.maxResults).some(r => r.disagreementScore === kth)).toBe(true)

    const run = async (maxResults: number) => {
      const { sf, maia, counts } = adapters()
      await sf.init()
      await maia.init()
      const result = await analyzeGameForDisagreements(positions, { ...opts, maxResults }, sf, maia)
      return { result, ...counts() }
    }
    const tight = await run(opts.maxResults)
    const loose = await run(Infinity)
    expect(tight.result.positions).toStrictEqual(everything.slice(0, opts.maxResults))
    expect(loose.result.positions).toStrictEqual(everything)
    expect(tight.predictions).toBeLessThan(loose.predictions)
  })
})
