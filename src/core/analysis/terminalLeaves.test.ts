/**
 * Regression tests: terminal (checkmate / stalemate) positions in EW trees
 * must use the exact game result, not the engines' heuristic values.
 *
 * - Checkmate: side to move has lost (0 for side to move, 1 for the other side)
 * - Stalemate: draw (0.5 for both sides)
 *
 * Mock engines deliberately return misleading values at terminal positions
 * (Maia value 0.9 for the side to move, SF cp +20) so the tests only pass if
 * the tree code detects terminal positions itself.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { parseFen } from 'chessops/fen'
import { Chess } from 'chessops/chess'
import {
  buildTree,
  buildTreeWithInlineSF,
  batchEvaluateWithStockfish,
  applyMove,
} from './treeBuilder'
import { calculateMaiaOnlyEW, enrichWithStockfish } from './expectedWinrate'
import { clearCache } from './predictionCache'
import { createMockStockfish, createMockMaia } from '../engine/mock'
import type { MaiaEvaluation } from '../engine/types'

// Scholar's mate: White plays Qxf7# (h5f7). Black is mated.
const SCHOLAR_PRE = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4'
// Fool's mate: Black plays Qh4# (d8h4). White is mated.
const FOOL_PRE = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq g3 0 2'
// White plays Qb6 (b5b6) stalemating the black king on a8.
const WHITE_STALEMATES_PRE = 'k7/2K5/8/1Q6/8/8/8/8 w - - 0 1'
// Black plays Qb3 (b4b3) stalemating the white king on a1.
const BLACK_STALEMATES_PRE = '8/8/8/8/1q6/8/2k5/K7 b - - 0 1'

const SCHOLAR_MATED = applyMove(SCHOLAR_PRE, 'h5f7')!
const FOOL_MATED = applyMove(FOOL_PRE, 'd8h4')!
const BLACK_STALEMATED = applyMove(WHITE_STALEMATES_PRE, 'b5b6')!
const WHITE_STALEMATED = applyMove(BLACK_STALEMATES_PRE, 'b4b3')!

/** Misleading Maia output: side to move "thinks" it is winning. */
const MISLEADING: MaiaEvaluation = { policy: {}, value: 0.9, eloLevel: 1500 }

function status(fen: string): 'checkmate' | 'stalemate' | 'other' {
  const pos = Chess.fromSetup(parseFen(fen).unwrap()).unwrap()
  if (pos.isCheckmate()) return 'checkmate'
  if (pos.isStalemate()) return 'stalemate'
  return 'other'
}

function maiaWith(predictions: Record<string, MaiaEvaluation>) {
  const maia = createMockMaia({ positionPredictions: predictions, defaultValue: 0.5 })
  maia.setPolicyOverride({})
  return maia
}

beforeEach(() => {
  clearCache()
})

describe('test fixtures', () => {
  it('are the intended terminal positions', () => {
    expect(status(SCHOLAR_MATED)).toBe('checkmate')
    expect(status(FOOL_MATED)).toBe('checkmate')
    expect(status(BLACK_STALEMATED)).toBe('stalemate')
    expect(status(WHITE_STALEMATED)).toBe('stalemate')
    expect(SCHOLAR_MATED.split(' ')[1]).toBe('b')
    expect(FOOL_MATED.split(' ')[1]).toBe('w')
    expect(BLACK_STALEMATED.split(' ')[1]).toBe('b')
    expect(WHITE_STALEMATED.split(' ')[1]).toBe('w')
  })
})

describe('buildTree: terminal root (candidate move ends the game)', () => {
  it.each([
    ['White mates (Black to move)', SCHOLAR_MATED, 'w' as const, 1],
    ['Black mates (White to move)', FOOL_MATED, 'b' as const, 1],
    ['White stalemates (Black to move)', BLACK_STALEMATED, 'w' as const, 0.5],
    ['Black stalemates (White to move)', WHITE_STALEMATED, 'b' as const, 0.5],
  ])('%s: root maiaWinrate is exact', async (_label, fen, rootTurn, expected) => {
    const maia = maiaWith({ [fen]: MISLEADING })
    await maia.init()
    const tree = await buildTree(fen, { probabilityThreshold: 0.01 }, maia, rootTurn)
    expect(tree.isLeaf).toBe(true)
    expect(tree.maiaWinrate).toBe(expected)
  })
})

describe('buildTree: terminal child (opponent reply ends the game)', () => {
  it.each([
    // rootTurn = side that made the candidate move; opponent then mates/stalemates.
    ['Black mates White', FOOL_PRE, 'd8h4', FOOL_MATED, 'w' as const, 0],
    ['White mates Black', SCHOLAR_PRE, 'h5f7', SCHOLAR_MATED, 'b' as const, 0],
    ['White stalemates Black', WHITE_STALEMATES_PRE, 'b5b6', BLACK_STALEMATED, 'b' as const, 0.5],
    ['Black stalemates White', BLACK_STALEMATES_PRE, 'b4b3', WHITE_STALEMATED, 'w' as const, 0.5],
  ])('%s: leaf maiaWinrate is exact', async (_label, pre, move, terminal, rootTurn, expected) => {
    const maia = maiaWith({
      [pre]: { policy: { [move]: 1.0 }, value: 0.5, eloLevel: 1500 },
      [terminal]: MISLEADING,
    })
    await maia.init()
    const tree = await buildTree(pre, { probabilityThreshold: 0.01 }, maia, rootTurn)
    expect(tree.children).toHaveLength(1)
    const leaf = tree.children[0]
    expect(leaf.fen).toBe(terminal)
    expect(leaf.isLeaf).toBe(true)
    expect(leaf.maiaWinrate).toBe(expected)
  })
})

describe('Stockfish evaluation of terminal positions', () => {
  it.each([
    // [fen, expected side-to-move winrate, expected White-perspective cp]
    ['Black mated', SCHOLAR_MATED, 0, 10000],
    ['White mated', FOOL_MATED, 0, -10000],
    ['Black stalemated', BLACK_STALEMATED, 0.5, 0],
    ['White stalemated', WHITE_STALEMATED, 0.5, 0],
  ])('%s: batchEvaluateWithStockfish returns the exact result', async (_l, fen, winrate, cp) => {
    const sf = createMockStockfish({ defaultCp: 20 })
    await sf.init()
    const results = await batchEvaluateWithStockfish(sf, new Map([[fen, fen.split(' ')[1] as 'w' | 'b']]), {})
    expect(results.get(fen)).toEqual({ winrate, cp })
  })

  it('populates exact sfWinrate/sfCp at a mated leaf (root = White)', async () => {
    const maia = maiaWith({
      [FOOL_PRE]: { policy: { d8h4: 1.0 }, value: 0.5, eloLevel: 1500 },
      [FOOL_MATED]: MISLEADING,
    })
    await maia.init()
    const sf = createMockStockfish({ defaultCp: 20 })
    await sf.init()
    // FOOL_PRE is Black to move, so buildTreeWithInlineSF infers rootTurn = 'w'
    const tree = await buildTreeWithInlineSF(FOOL_PRE, { probabilityThreshold: 0.01 }, sf, maia)
    const leaf = tree.children[0]
    expect(leaf.sfWinrate).toBe(0)
    expect(leaf.sfCp).toBe(-10000)
  })
})

describe('calculateMaiaOnlyEW / enrichWithStockfish with a mating candidate', () => {
  it.each([
    ['White to move, Qxf7#', SCHOLAR_PRE, 'h5f7', SCHOLAR_MATED, 10000],
    ['Black to move, Qh4#', FOOL_PRE, 'd8h4', FOOL_MATED, 10000],
  ])('%s: candidate EW is exactly 100%%', async (_l, pre, move, mated, cpForMover) => {
    const maia = maiaWith({
      [pre]: { policy: { [move]: 0.9 }, value: 0.5, eloLevel: 1500 },
      [mated]: MISLEADING,
    })
    await maia.init()
    const result = await calculateMaiaOnlyEW(pre, { probabilityThreshold: 0.01 }, maia)
    const cand = result.candidates.find(c => c.move === move)!
    expect(cand.maiaWinrate).toBe(1)
    expect(cand.expectedWinrateMaia).toBe(1)

    const sf = createMockStockfish({ defaultCp: 20 })
    await sf.init()
    const enriched = await enrichWithStockfish(result, sf)
    const e = enriched.candidates.find(c => c.move === move)!
    expect(e.expectedWinrateSF).toBe(1)
    expect(e.stockfishWinrate).toBe(1)
    expect(e.stockfishCp).toBe(cpForMover)
  })

  it.each([
    ['White stalemates', WHITE_STALEMATES_PRE, 'b5b6', BLACK_STALEMATED],
    ['Black stalemates', BLACK_STALEMATES_PRE, 'b4b3', WHITE_STALEMATED],
  ])('%s: candidate EW is exactly 50%%', async (_l, pre, move, stalemated) => {
    const maia = maiaWith({
      [pre]: { policy: { [move]: 0.9 }, value: 0.5, eloLevel: 1500 },
      [stalemated]: MISLEADING,
    })
    await maia.init()
    const result = await calculateMaiaOnlyEW(pre, { probabilityThreshold: 0.01 }, maia)
    const cand = result.candidates.find(c => c.move === move)!
    expect(cand.maiaWinrate).toBe(0.5)
    expect(cand.expectedWinrateMaia).toBe(0.5)

    const sf = createMockStockfish({ defaultCp: 20 })
    await sf.init()
    const enriched = await enrichWithStockfish(result, sf)
    const e = enriched.candidates.find(c => c.move === move)!
    expect(e.expectedWinrateSF).toBe(0.5)
    expect(e.stockfishWinrate).toBe(0.5)
    expect(e.stockfishCp).toBeCloseTo(0) // may be -0 when the mover is Black (cp negation)
  })
})
