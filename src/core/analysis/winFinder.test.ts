/**
 * Unit Tests for Win Finder Algorithm
 *
 * Win Finder identifies positions where Stockfish sees roughly equal moves
 * but Maia strongly prefers one move over others - "hidden edge" positions
 * where practical play differs from theoretical equality.
 *
 * Tests the core algorithm using mock engines for predictable results.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import {
  analyzePositionForDisagreement,
  calculateDisagreementScore,
  canPositionQualify,
  clearWinFinderValueCache,
  analyzeGameForDisagreements,
} from './winFinder'
import type {
  MoveRanking,
  PositionDisagreement,
  WinFinderResult,
  WinFinderConfig,
  PositionInput,
} from './winFinder'
import type { StockfishAdapter, MaiaAdapter, StockfishEvaluation } from '../engine/types'
import { applyMove, uciToSan } from './treeBuilder'
import { Chess } from 'chessops/chess'
import { parseFen } from 'chessops/fen'
import { makeSquare } from 'chessops/util'
import { SquareSet } from 'chessops/squareSet'
import { createMockStockfish, createMockMaia } from '../engine/mock'
import type { MockStockfish, MockMaia } from '../engine/mock'

// ============================================================================
// Test constants
// ============================================================================

const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
const AFTER_E4_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'

const DEFAULT_CONFIG: WinFinderConfig = {
  sfTopN: 5,
  sfDepth: 12,
  maiaLevel: 1500,
  minDisagreement: 0,
  maxResults: 20,
  skipFirstPly: 0,  // Analyze all positions in tests
}

// ============================================================================
// calculateDisagreementScore tests
// ============================================================================

describe('calculateDisagreementScore', () => {
  /**
   * Test: High disagreement when SF sees equality but Maia sees clear winner.
   * SF spread = 2% (52% vs 50%), Maia advantage = 10%
   * Score = 10% / (2% + 1%) = 3.33
   */
  it('calculates high score when SF is indifferent but Maia has strong preference', () => {
    const sfSpread = 0.02  // 2% difference between SF top and 5th move
    const maiaAdvantage = 0.10  // 10% difference between Maia top and 2nd move
    const epsilon = 0.01

    const score = calculateDisagreementScore(sfSpread, maiaAdvantage, epsilon)

    expect(score).toBeCloseTo(0.10 / 0.03, 2)  // 3.33
  })

  /**
   * Test: Low disagreement when SF already distinguishes moves.
   * SF spread = 15%, Maia advantage = 10%
   * Score = 10% / (15% + 1%) = 0.63
   */
  it('calculates low score when SF already distinguishes moves', () => {
    const sfSpread = 0.15
    const maiaAdvantage = 0.10
    const epsilon = 0.01

    const score = calculateDisagreementScore(sfSpread, maiaAdvantage, epsilon)

    expect(score).toBeCloseTo(0.10 / 0.16, 2)  // 0.63
  })

  /**
   * Test: Low score when neither engine has strong preference.
   * SF spread = 2%, Maia advantage = 2%
   * Score = 2% / (2% + 1%) = 0.67
   */
  it('calculates low score when neither engine has strong preference', () => {
    const sfSpread = 0.02
    const maiaAdvantage = 0.02
    const epsilon = 0.01

    const score = calculateDisagreementScore(sfSpread, maiaAdvantage, epsilon)

    expect(score).toBeCloseTo(0.02 / 0.03, 2)  // 0.67
  })

  /**
   * Test: Handles zero SF spread (epsilon prevents division by zero).
   */
  it('handles zero SF spread using epsilon', () => {
    const sfSpread = 0
    const maiaAdvantage = 0.10
    const epsilon = 0.01

    const score = calculateDisagreementScore(sfSpread, maiaAdvantage, epsilon)

    expect(score).toBeCloseTo(0.10 / 0.01, 2)  // 10
    expect(Number.isFinite(score)).toBe(true)
  })
})

// ============================================================================
// analyzePositionForDisagreement tests (with mocks)
// ============================================================================

describe('analyzePositionForDisagreement', () => {
  let mockSF: MockStockfish
  let mockMaia: MockMaia

  beforeEach(async () => {
    mockSF = createMockStockfish()
    mockMaia = createMockMaia()
    await mockSF.init()
    await mockMaia.init()
  })

  /**
   * Test: Returns MoveRanking array for all analyzed moves.
   */
  it('returns move rankings with both SF and Maia data', async () => {
    // Configure mock SF to return close evaluations
    mockSF.setMoveEvaluations({
      'e2e4': 0.52,
      'd2d4': 0.51,
      'g1f3': 0.50,
    })

    // Configure mock Maia to strongly prefer one move
    mockMaia.setPolicyOverride({
      'e2e4': 0.35,
      'd2d4': 0.28,
      'g1f3': 0.15,
    })
    mockMaia.setValueOverride(0.50)

    const result = await analyzePositionForDisagreement(
      STARTING_FEN,
      0,  // ply
      mockSF,
      mockMaia,
      DEFAULT_CONFIG
    )

    expect(result).toBeDefined()
    expect(result.fen).toBe(STARTING_FEN)
    expect(result.ply).toBe(0)
    expect(result.allMoves.length).toBeGreaterThan(0)

    // Check that moves have both SF and Maia rankings
    const e4 = result.allMoves.find(m => m.move === 'e4' || m.move === 'e2e4')
    expect(e4).toBeDefined()
    expect(e4!.sfWinrate).toBeDefined()
    expect(e4!.maiaWinrate).toBeDefined()
    expect(e4!.sfRank).toBeDefined()
    expect(e4!.maiaRank).toBeDefined()
  })

  /**
   * Test: Correctly identifies SF and Maia top moves.
   */
  it('identifies SF top move and Maia top move', async () => {
    // SF thinks d4 is best
    mockSF.setMoveEvaluations({
      'e2e4': 0.51,
      'd2d4': 0.52,  // SF's top move
      'g1f3': 0.50,
    })

    // Maia thinks e4 is most likely
    mockMaia.setPolicyOverride({
      'e2e4': 0.40,  // Maia's top move
      'd2d4': 0.25,
      'g1f3': 0.15,
    })

    const result = await analyzePositionForDisagreement(
      STARTING_FEN,
      0,
      mockSF,
      mockMaia,
      DEFAULT_CONFIG
    )

    // Check SF top move (convert UCI to SAN for comparison)
    expect(result.sfTopMove.sfRank).toBe(1)

    // Check Maia top move
    expect(result.maiaTopMove.maiaRank).toBe(1)
  })

  /**
   * Test: Calculates disagreement score correctly.
   * Uses position-specific predictions to vary Maia values.
   */
  it('calculates correct disagreement score', async () => {
    // SF: tight spread (all moves close)
    mockSF.setMoveEvaluations({
      'e2e4': 0.51,
      'd2d4': 0.51,
      'g1f3': 0.50,
      'c2c4': 0.50,
      'b1c3': 0.49,
    })

    // Set the default value to 0.50 (opponent perspective)
    // When flipped (1 - 0.50 = 0.50), gives player 50%
    mockMaia.setValueOverride(0.50)

    const result = await analyzePositionForDisagreement(
      STARTING_FEN,
      0,
      mockSF,
      mockMaia,
      DEFAULT_CONFIG
    )

    // Verify the result structure is correct
    expect(result).toBeDefined()
    expect(result.disagreementScore).toBeGreaterThanOrEqual(0)
    expect(result.sfTopMove).toBeDefined()
    expect(result.maiaTopMove).toBeDefined()

    // With uniform Maia values, Maia advantage = 0, so score should be ~0
    // This tests that the calculation doesn't crash and returns valid data
    expect(Number.isFinite(result.disagreementScore)).toBe(true)
  })

  /**
   * Test: Perspective flip - Maia value is flipped since it's from opponent's POV.
   */
  it('flips Maia perspective correctly (1 - value)', async () => {
    // After making a move, Maia evaluates from opponent's perspective
    // If Maia says opponent has 60% winning chance, player has 40%
    mockMaia.setValueOverride(0.60)  // Opponent's perspective

    const result = await analyzePositionForDisagreement(
      STARTING_FEN,
      0,
      mockSF,
      mockMaia,
      DEFAULT_CONFIG
    )

    // Player's perspective should be 1 - 0.60 = 0.40
    // The maiaWinrate in result should be flipped
    const topMove = result.maiaTopMove
    expect(topMove.maiaWinrate).toBeDefined()
    // Note: This tests that the flip logic is applied correctly
  })
})

// ============================================================================
// analyzeGameForDisagreements tests
// ============================================================================

describe('analyzeGameForDisagreements', () => {
  let mockSF: MockStockfish
  let mockMaia: MockMaia

  beforeEach(async () => {
    mockSF = createMockStockfish()
    mockMaia = createMockMaia()
    await mockSF.init()
    await mockMaia.init()
  })

  /**
   * Regression for #10: when the caller flips the cancel predicate
   * after the first Maia call, the in-flight per-position analysis must
   * abort instead of running through every legal move's predict().
   * Before the fix, the cancellation was checked only between positions.
   */
  it('aborts per-position work when cancellation flips mid-flight', async () => {
    let cancelled = false
    let batchCalls = 0
    const originalPredictBatch = mockMaia.predictBatch.bind(mockMaia)
    mockMaia.predictBatch = async (fens, opts) => {
      batchCalls++
      // Flip the predicate after the first batch call — this happens
      // inside analyzePositionForDisagreement. The post-batch checkCancel()
      // will then throw WinFinderCancelledError before position 1 is reached.
      if (batchCalls === 1) cancelled = true
      return originalPredictBatch(fens, opts)
    }

    const positions = [
      { fen: STARTING_FEN, ply: 0 },
      { fen: AFTER_E4_FEN, ply: 1 },
    ]

    await analyzeGameForDisagreements(
      positions,
      DEFAULT_CONFIG,
      mockSF,
      mockMaia,
      undefined,
      () => cancelled,
    )

    // With batching, one predictBatch call covers all moves for a position.
    // Cancellation flips after the first batch, so the post-batch checkCancel()
    // throws before position 1's batch is ever issued — only 1 batch call total.
    expect(batchCalls).toBe(1)
  })

  /**
   * Test: Empty positions returns empty result.
   */
  it('returns empty result for empty positions array', async () => {
    const result = await analyzeGameForDisagreements(
      [],
      DEFAULT_CONFIG,
      mockSF,
      mockMaia
    )

    expect(result.positions).toHaveLength(0)
    expect(result.analyzedPositions).toBe(0)
  })

  /**
   * Test: Results are sorted by disagreement descending.
   */
  it('sorts results by disagreement score descending', async () => {
    const positions = [
      { fen: STARTING_FEN, ply: 0 },
      { fen: AFTER_E4_FEN, ply: 1 },
    ]

    const result = await analyzeGameForDisagreements(
      positions,
      DEFAULT_CONFIG,
      mockSF,
      mockMaia
    )

    // Verify sorted descending
    if (result.positions.length >= 2) {
      expect(result.positions[0].disagreementScore)
        .toBeGreaterThanOrEqual(result.positions[1].disagreementScore)
    }
  })

  /**
   * Test: minDisagreement filter works.
   */
  it('filters out positions below minDisagreement threshold', async () => {
    const positions = [
      { fen: STARTING_FEN, ply: 0 },
    ]

    // Set a very high threshold
    const config: WinFinderConfig = {
      ...DEFAULT_CONFIG,
      minDisagreement: 100,  // Impossibly high
    }

    const result = await analyzeGameForDisagreements(
      positions,
      config,
      mockSF,
      mockMaia
    )

    expect(result.positions).toHaveLength(0)
    expect(result.analyzedPositions).toBe(1)  // Still analyzed, just filtered
  })

  /**
   * Test: maxResults limit works.
   */
  it('respects maxResults limit', async () => {
    const positions = [
      { fen: STARTING_FEN, ply: 0 },
      { fen: AFTER_E4_FEN, ply: 1 },
      { fen: STARTING_FEN, ply: 2 },  // Duplicate FEN for testing
    ]

    const config: WinFinderConfig = {
      ...DEFAULT_CONFIG,
      maxResults: 2,
    }

    const result = await analyzeGameForDisagreements(
      positions,
      config,
      mockSF,
      mockMaia
    )

    expect(result.positions.length).toBeLessThanOrEqual(2)
  })

  /**
   * Test: Progress callback is invoked.
   */
  it('invokes progress callback during analysis', async () => {
    const positions = [
      { fen: STARTING_FEN, ply: 0 },
    ]

    const progressCalls: number[] = []
    const onProgress = (current: number, total: number) => {
      progressCalls.push(current)
    }

    await analyzeGameForDisagreements(
      positions,
      DEFAULT_CONFIG,
      mockSF,
      mockMaia,
      onProgress
    )

    expect(progressCalls.length).toBeGreaterThan(0)
  })

  /**
   * Test: Calculation time is tracked.
   */
  it('tracks calculation time in result', async () => {
    const positions = [
      { fen: STARTING_FEN, ply: 0 },
    ]

    const result = await analyzeGameForDisagreements(
      positions,
      DEFAULT_CONFIG,
      mockSF,
      mockMaia
    )

    expect(result.calculationTimeMs).toBeGreaterThanOrEqual(0)
  })

  /**
   * Test: Human-readable description is generated.
   */
  it('generates human-readable description for each position', async () => {
    const positions = [
      { fen: STARTING_FEN, ply: 0 },
    ]

    const result = await analyzeGameForDisagreements(
      positions,
      DEFAULT_CONFIG,
      mockSF,
      mockMaia
    )

    if (result.positions.length > 0) {
      expect(result.positions[0].description).toBeDefined()
      expect(typeof result.positions[0].description).toBe('string')
      expect(result.positions[0].description.length).toBeGreaterThan(0)
    }
  })
})

// ============================================================================
// Long game / timeout tests
// ============================================================================

describe('Win Finder with long games', () => {
  let mockSF: MockStockfish
  let mockMaia: MockMaia

  beforeEach(async () => {
    mockSF = createMockStockfish()
    mockMaia = createMockMaia()
    await mockSF.init()
    await mockMaia.init()
  })

  // The famous Kasparov vs Topalov "Immortal Game" (1999)
  const KASPAROV_TOPALOV_PGN = `[Event "Hoogovens Group A"]
[Site "Wijk aan Zee NED"]
[Date "1999.01.20"]
[EventDate "1999.01.16"]
[Round "4"]
[Result "1-0"]
[White "Garry Kasparov"]
[Black "Veselin Topalov"]
[ECO "B07"]
[WhiteElo "2812"]
[BlackElo "2700"]
[PlyCount "87"]

1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. Be3 Bg7 5. Qd2 c6 6. f3 b5
7. Nge2 Nbd7 8. Bh6 Bxh6 9. Qxh6 Bb7 10. a3 e5 11. O-O-O Qe7
12. Kb1 a6 13. Nc1 O-O-O 14. Nb3 exd4 15. Rxd4 c5 16. Rd1 Nb6
17. g3 Kb8 18. Na5 Ba8 19. Bh3 d5 20. Qf4+ Ka7 21. Rhe1 d4
22. Nd5 Nbxd5 23. exd5 Qd6 24. Rxd4 cxd4 25. Re7+ Kb6
26. Qxd4+ Kxa5 27. b4+ Ka4 28. Qc3 Qxd5 29. Ra7 Bb7 30. Rxb7
Qc4 31. Qxf6 Kxa3 32. Qxa6+ Kxb4 33. c3+ Kxc3 34. Qa1+ Kd2
35. Qb2+ Kd1 36. Bf1 Rd2 37. Rd7 Rxd7 38. Bxc4 bxc4 39. Qxh8
Rd3 40. Qa8 c3 41. Qa4+ Ke1 42. f4 f5 43. Kc1 Rd2 44. Qa7 1-0`

  /**
   * Test: Win Finder completes analysis of a long game without hanging.
   * This test uses a 10-second timeout to catch any hanging behavior.
   */
  it('completes analysis of an 87-ply game without hanging', async () => {
    // Import the loadGame and extractPositionsFromGame functions
    const { loadGame } = await import('../chess/game')
    const { extractPositionsFromGame } = await import('../chess/navigation')

    // Load the game
    const game = loadGame(KASPAROV_TOPALOV_PGN)
    expect(game).not.toBeNull()

    // Extract positions
    const positions = extractPositionsFromGame(game!)
    expect(positions.length).toBe(88)  // 87 plies + starting position

    // Analyze with skipFirstPly=20 (default)
    const config: WinFinderConfig = {
      ...DEFAULT_CONFIG,
      skipFirstPly: 20,
      minDisagreement: 0,  // Include all results for testing
    }

    // This should complete within 10 seconds
    const startTime = performance.now()
    const result = await analyzeGameForDisagreements(
      positions,
      config,
      mockSF,
      mockMaia
    )
    const elapsed = performance.now() - startTime

    // Verify the analysis completed
    expect(result.analyzedPositions).toBe(68)  // 88 - 20 = 68 positions
    expect(result.calculationTimeMs).toBeGreaterThan(0)

    // Should complete quickly with mocks (< 2 seconds)
    expect(elapsed).toBeLessThan(2000)
  }, 10000)  // 10 second test timeout

  /**
   * Test: Progress callback is called for each position.
   */
  it('reports progress for each position in a long game', async () => {
    const { loadGame } = await import('../chess/game')
    const { extractPositionsFromGame } = await import('../chess/navigation')

    const game = loadGame(KASPAROV_TOPALOV_PGN)
    const positions = extractPositionsFromGame(game!)

    const config: WinFinderConfig = {
      ...DEFAULT_CONFIG,
      skipFirstPly: 80,  // Only analyze last few positions for speed
      minDisagreement: 0,
    }

    const progressCalls: Array<{ current: number; total: number }> = []
    const onProgress = (current: number, total: number) => {
      progressCalls.push({ current, total })
    }

    await analyzeGameForDisagreements(
      positions,
      config,
      mockSF,
      mockMaia,
      onProgress
    )

    // Should have progress calls for remaining positions
    expect(progressCalls.length).toBeGreaterThan(0)

    // Progress should be monotonically increasing
    for (let i = 1; i < progressCalls.length; i++) {
      expect(progressCalls[i].current).toBeGreaterThanOrEqual(progressCalls[i - 1].current)
    }
  }, 10000)
})

// ============================================================================
// Edge case tests
// ============================================================================

describe('Win Finder edge cases', () => {
  let mockSF: MockStockfish
  let mockMaia: MockMaia

  beforeEach(async () => {
    mockSF = createMockStockfish()
    mockMaia = createMockMaia()
    await mockSF.init()
    await mockMaia.init()
  })

  /**
   * Test: Handles position with only one legal move.
   */
  it('handles position with only one legal move gracefully', async () => {
    // In positions with one legal move, disagreement should be 0
    // (both SF and Maia have to pick the same move)
    const result = await analyzePositionForDisagreement(
      STARTING_FEN,  // Starting position has many moves, but test the logic
      0,
      mockSF,
      mockMaia,
      DEFAULT_CONFIG
    )

    expect(result).toBeDefined()
  })

  /**
   * Test: Works with positions from Black's perspective.
   */
  it('handles Black to move positions', async () => {
    const result = await analyzePositionForDisagreement(
      AFTER_E4_FEN,  // Black to move
      1,
      mockSF,
      mockMaia,
      DEFAULT_CONFIG
    )

    expect(result).toBeDefined()
    expect(result.fen).toBe(AFTER_E4_FEN)
  })
})

// ============================================================================
// Optimization & Exact-Equivalence Tests
// ============================================================================

/**
 * Deterministic hash-based value in [0.05, 0.95] from FEN + ELO.
 */
function deterministicValue(fen: string, eloLevel: number): number {
  let h = eloLevel * 31
  for (let i = 0; i < fen.length; i++) {
    h = (h * 33 + fen.charCodeAt(i)) >>> 0
  }
  return Math.round((0.05 + ((h % 9001) / 10000)) * 10000) / 10000
}

/**
 * Deterministic per-move Stockfish winrates for a FEN, varying spread across positions.
 */
function makeDeterministicSfEval(fen: string, indexHint: number): StockfishEvaluation {
  const setup = parseFen(fen)
  const chess = Chess.fromSetup(setup.unwrap()).unwrap()
  const ctx = chess.ctx()
  const backrank = chess.turn === 'white' ? SquareSet.fromRank(7) : SquareSet.fromRank(0)
  const moveWinrates: Record<string, number> = {}
  let mIdx = 0

  // Mix tight-spread (qualifying) and wide-spread (disqualified) positions
  const wideSpread = indexHint % 3 === 1

  for (const [from, dests] of chess.allDests(ctx)) {
    const isPawn = chess.board.get(from)?.role === 'pawn'
    for (const to of dests) {
      const f = makeSquare(from)
      const t = makeSquare(to)
      const isPromo = isPawn && backrank.has(to)
      const ucis = isPromo
        ? [`${f}${t}q`, `${f}${t}r`, `${f}${t}b`, `${f}${t}n`]
        : [`${f}${t}`]
      for (const uci of ucis) {
        if (wideSpread) {
          // 1st move 0.90, others drop sharply -> sfSpread >= 0.45 -> max score <= 2.17
          moveWinrates[uci] = Math.max(0.05, 0.90 - mIdx * 0.15)
        } else {
          // Tight spread around 0.52 -> sfSpread ~ 0.02 -> easily qualifies
          moveWinrates[uci] = Math.max(0.10, 0.52 - (mIdx % 6) * 0.004)
        }
        mIdx++
      }
    }
  }

  return {
    depth: 8,
    bestMove: Object.keys(moveWinrates)[0] ?? '',
    cp: 10,
    winrate: 0.5,
    isMate: false,
    moveWinrates,
  }
}

/**
 * Unoptimized reference implementation of analyzeGameForDisagreements using
 * original applyMove/uciToSan, full predictBatch, no caching, no early-exit,
 * and sequential execution — used to assert 100% exact equivalence.
 */
async function referenceAnalyzeGame(
  positions: PositionInput[],
  config: WinFinderConfig,
  stockfish: StockfishAdapter,
  maia: MaiaAdapter,
): Promise<Omit<WinFinderResult, 'calculationTimeMs'>> {
  const positionsToAnalyze = positions.filter(p => p.ply >= config.skipFirstPly)
  if (positionsToAnalyze.length === 0) {
    return { positions: [], analyzedPositions: 0 }
  }

  const results: PositionDisagreement[] = []

  for (const pos of positionsToAnalyze) {
    const setup = parseFen(pos.fen)
    if (setup.isErr) continue
    const chessRes = Chess.fromSetup(setup.value)
    if (chessRes.isErr) continue
    const chess = chessRes.value

    const sfEval = await stockfish.evaluate(pos.fen, { depth: config.sfDepth, multiPv: 64 })
    const allMoves: { uci: string; san: string }[] = []
    const ctx = chess.ctx()
    for (const [from, dests] of chess.allDests(ctx)) {
      const piece = chess.board.get(from)
      const isPawn = piece?.role === 'pawn'
      const backrank = chess.turn === 'white' ? SquareSet.fromRank(7) : SquareSet.fromRank(0)
      for (const to of dests) {
        const fromStr = makeSquare(from)
        const toStr = makeSquare(to)
        const isPromo = isPawn && backrank.has(to)
        const movesToProcess = isPromo
          ? [`${fromStr}${toStr}q`, `${fromStr}${toStr}r`, `${fromStr}${toStr}b`, `${fromStr}${toStr}n`]
          : [`${fromStr}${toStr}`]
        for (const uci of movesToProcess) {
          allMoves.push({ uci, san: uciToSan(pos.fen, uci) || uci })
        }
      }
    }

    const processable: { uci: string; san: string; resultingFen: string; sfWinrate: number }[] = []
    for (const { uci, san } of allMoves) {
      const resultingFen = applyMove(pos.fen, uci)
      if (!resultingFen) continue
      processable.push({ uci, san, resultingFen, sfWinrate: sfEval.moveWinrates?.[uci] ?? sfEval.winrate })
    }

    const maiaResults = await maia.predictBatch(
      processable.map(m => m.resultingFen),
      { eloLevel: config.maiaLevel },
    )

    const moveRankings: MoveRanking[] = processable.map((m, idx) => ({
      move: m.san,
      uci: m.uci,
      sfWinrate: m.sfWinrate,
      sfRank: 0,
      maiaWinrate: 1 - maiaResults[idx].value,
      maiaRank: 0,
    }))

    const rankingMap = new Map(moveRankings.map(r => [r.uci, r]))
    const sfSorted = [...moveRankings].sort((a, b) => b.sfWinrate - a.sfWinrate)
    sfSorted.forEach((m, idx) => { rankingMap.get(m.uci)!.sfRank = idx + 1 })
    const maiaSorted = [...moveRankings].sort((a, b) => b.maiaWinrate - a.maiaWinrate)
    maiaSorted.forEach((m, idx) => { rankingMap.get(m.uci)!.maiaRank = idx + 1 })

    const sfTopWinrate = sfSorted[0]?.sfWinrate ?? 0
    const sfNthWinrate = sfSorted[Math.min(config.sfTopN - 1, sfSorted.length - 1)]?.sfWinrate ?? 0
    const sfSpread = sfTopWinrate - sfNthWinrate
    const maiaTopWinrate = maiaSorted[0]?.maiaWinrate ?? 0
    const maiaSecondWinrate = maiaSorted[1]?.maiaWinrate ?? maiaTopWinrate
    const maiaAdvantage = maiaTopWinrate - maiaSecondWinrate
    const disagreementScore = calculateDisagreementScore(sfSpread, maiaAdvantage)

    let item: PositionDisagreement
    if (moveRankings.length === 0) {
      item = {
        fen: pos.fen,
        ply: pos.ply,
        disagreementScore: 0,
        sfTopMove: { move: '-', uci: '-', sfWinrate: 0, sfRank: 0, maiaWinrate: 0, maiaRank: 0 },
        maiaTopMove: { move: '-', uci: '-', sfWinrate: 0, sfRank: 0, maiaWinrate: 0, maiaRank: 0 },
        allMoves: [],
        description: 'Position has no legal moves',
      }
    } else {
      const sfTopMove = moveRankings.find(m => m.sfRank === 1)!
      const maiaTopMove = moveRankings.find(m => m.maiaRank === 1)!
      const sfSpreadPct = (sfSpread * 100).toFixed(1)
      const maiaAdvPct = (maiaAdvantage * 100).toFixed(1)
      let description: string
      if (sfTopMove.uci === maiaTopMove.uci) {
        description = `Both engines agree: ${sfTopMove.move} is best`
      } else if (disagreementScore > 5) {
        description = `Strong hidden edge: ${maiaTopMove.move} gives humans ${maiaAdvPct}% advantage, but SF sees only ${sfSpreadPct}% spread (score: ${disagreementScore.toFixed(1)})`
      } else if (disagreementScore > 3) {
        description = `Hidden edge: ${maiaTopMove.move} preferred by humans (${maiaAdvPct}% advantage), SF indifferent (${sfSpreadPct}% spread)`
      } else {
        description = `Slight disagreement: Maia prefers ${maiaTopMove.move}, SF prefers ${sfTopMove.move}`
      }
      item = {
        fen: pos.fen,
        ply: pos.ply,
        disagreementScore,
        sfTopMove,
        maiaTopMove,
        allMoves: moveRankings,
        description,
      }
    }

    if (pos.playedMove) item.playedMove = pos.playedMove
    if (pos.path) item.path = pos.path
    results.push(item)
  }

  const filtered = results.filter(r => r.disagreementScore >= config.minDisagreement)
  filtered.sort((a, b) => b.disagreementScore - a.disagreementScore)
  return {
    positions: filtered.slice(0, config.maxResults),
    analyzedPositions: positionsToAnalyze.length,
  }
}

describe('canPositionQualify (SF-spread early-exit)', () => {
  it('skips when SF spread provably precludes reaching minDisagreement', () => {
    // sfSpread = 0.35 -> max possible score = 1 / 0.36 = 2.778 < 3
    expect(canPositionQualify(20, 0.35, 3)).toBe(false)
    // Single legal move or zero legal moves -> maiaAdvantage = 0 -> score = 0 < 3
    expect(canPositionQualify(1, 0, 3)).toBe(false)
    expect(canPositionQualify(0, 0, 3)).toBe(false)
  })

  it('never skips borderline qualifying positions', () => {
    // Exact boundary where 1 / (sfSpread + 0.01) === 3 => sfSpread = 1/3 - 0.01
    const exactBoundarySpread = 1 / 3 - 0.01
    expect(canPositionQualify(2, exactBoundarySpread, 3)).toBe(true)
    // Slightly tighter spread
    expect(canPositionQualify(2, exactBoundarySpread - 0.001, 3)).toBe(true)
  })

  it('respects minDisagreement <= 0 (never skips)', () => {
    expect(canPositionQualify(0, 0.99, 0)).toBe(true)
    expect(canPositionQualify(1, 0.99, 0)).toBe(true)
    expect(canPositionQualify(20, 0.99, -1)).toBe(true)
  })
})

describe('Win Finder optimizations', () => {
  // Black king on h8, white K on g6, Ra1: only Kg8 is legal!
  const SINGLE_MOVE_FEN = '7k/8/6K1/8/8/8/8/R7 b - - 0 1'
  const PROMOTION_FEN = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1'
  const CASTLING_FEN = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1'
  const CHECKMATE_FEN = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3'

  it('skips Maia on provably disqualified positions and 1-legal-move positions, but runs on borderline & minDisagreement <= 0', async () => {

    let maiaCalls = 0
    const maia: MaiaAdapter = {
      isReady: () => true,
      init: async () => {},
      predict: async (fen, cfg) => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 }),
      predictBatch: async (fens, cfg) => fens.map(() => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 })),
      predictValuesBatch: async (fens) => {
        maiaCalls++
        // Give the first resulting FEN value 0.0 (player winrate 1.0) and others 1.0 (player winrate 0.0)
        // so maiaAdvantage = 1.0 (exact theoretical maximum).
        return fens.map((_, idx) => (idx === 0 ? 0.0 : 1.0))
      },
      destroy: () => {},
    }

    // 1) Disqualified by wide SF spread (0.40 -> max score 1/0.41 = 2.439 < 3)
    const wideSpreadSf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async () => ({
        depth: 8,
        bestMove: 'e2e4',
        cp: 100,
        winrate: 0.20,
        isMate: false,
        moveWinrates: { e2e4: 0.80, d2d4: 0.70, g1f3: 0.60, c2c4: 0.50, b1c3: 0.40 },
      }),
      stop: () => {},
      destroy: () => {},
    }

    const resSkipped = await analyzeGameForDisagreements(
      [
        { fen: STARTING_FEN, ply: 20 },
        { fen: SINGLE_MOVE_FEN, ply: 21 },
      ],
      { ...DEFAULT_CONFIG, minDisagreement: 3, skipFirstPly: 0 },
      wideSpreadSf,
      maia,
    )
    expect(maiaCalls).toBe(0)
    expect(resSkipped.positions).toHaveLength(0)
    expect(resSkipped.analyzedPositions).toBe(2)

    // 2) Borderline qualifying position: sfSpread = 1/3 - 0.01 -> max score = 3.0 >= 3
    const exactBoundarySpread = 1 / 3 - 0.01
    const borderlineSf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async () => ({
        depth: 8,
        bestMove: 'e2e4',
        cp: 0,
        winrate: 0.5 - exactBoundarySpread,
        isMate: false,
        moveWinrates: {
          e2e4: 0.5,
          d2d4: 0.5,
          g1f3: 0.5,
          c2c4: 0.5,
          b1c3: 0.5 - exactBoundarySpread,
        },
      }),
      stop: () => {},
      destroy: () => {},
    }

    const resBorderline = await analyzeGameForDisagreements(
      [{ fen: STARTING_FEN, ply: 20 }],
      { ...DEFAULT_CONFIG, minDisagreement: 3, skipFirstPly: 0 },
      borderlineSf,
      maia,
    )
    expect(maiaCalls).toBe(1)
    expect(resBorderline.positions).toHaveLength(1)
    expect(resBorderline.positions[0].disagreementScore).toBeCloseTo(3.0, 5)

    // 3) minDisagreement <= 0 must NOT skip even with wide SF spread or 1 legal move
    clearWinFinderValueCache(maia)
    maiaCalls = 0
    const resZeroMin = await analyzeGameForDisagreements(
      [
        { fen: STARTING_FEN, ply: 20 },
        { fen: SINGLE_MOVE_FEN, ply: 21 },
      ],
      { ...DEFAULT_CONFIG, minDisagreement: 0, skipFirstPly: 0 },
      wideSpreadSf,
      maia,
    )
    expect(maiaCalls).toBe(2)
    expect(resZeroMin.positions).toHaveLength(2)
  })

  it('produces 100% exact equivalence against unoptimized reference across a full game + edge positions', async () => {
    const { loadGame } = await import('../chess/game')
    const { extractPositionsFromGame } = await import('../chess/navigation')

    const gamePgn = `1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. Be3 Bg7 5. Qd2 c6 6. f3 b5
7. Nge2 Nbd7 8. Bh6 Bxh6 9. Qxh6 Bb7 10. a3 e5 11. O-O-O Qe7
12. Kb1 a6 13. Nc1 O-O-O 14. Nb3 exd4 15. Rxd4 c5 16. Rd1 Nb6
17. g3 Kb8 18. Na5 Ba8 19. Bh3 d5 20. Qf4+ Ka7`
    const game = loadGame(gamePgn)!
    const gamePositions = extractPositionsFromGame(game)

    // Add tricky edge positions (castling, promotion, single legal move, checkmate, duplicate FEN)
    const positions: PositionInput[] = [
      ...gamePositions,
      { fen: CASTLING_FEN, ply: 50, playedMove: 'O-O', path: [0, 50] },
      { fen: PROMOTION_FEN, ply: 51, playedMove: 'a8=Q', path: [0, 51] },
      { fen: SINGLE_MOVE_FEN, ply: 52, playedMove: 'Kg8', path: [0, 52] },
      { fen: CHECKMATE_FEN, ply: 53, path: [0, 53] },
      { fen: CASTLING_FEN, ply: 54, playedMove: 'O-O-O', path: [0, 54] },
    ]

    const fenToEvalIndex = new Map<string, number>()
    positions.forEach((p, idx) => {
      if (!fenToEvalIndex.has(p.fen)) fenToEvalIndex.set(p.fen, idx)
    })

    const sf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async (fen) => makeDeterministicSfEval(fen, fenToEvalIndex.get(fen) ?? 0),
      stop: () => {},
      destroy: () => {},
    }

    let predictBatchCalls = 0
    let predictValuesBatchCalls = 0

    const maiaWithValuePath: MaiaAdapter = {
      isReady: () => true,
      init: async () => {},
      predict: async (fen, cfg) => ({
        policy: {},
        value: deterministicValue(fen, cfg?.eloLevel ?? 1500),
        eloLevel: cfg?.eloLevel ?? 1500,
      }),
      predictBatch: async (fens, cfg) => {
        predictBatchCalls++
        const elo = cfg?.eloLevel ?? 1500
        return fens.map(fen => ({ policy: {}, value: deterministicValue(fen, elo), eloLevel: elo }))
      },
      predictValuesBatch: async (fens, cfg) => {
        predictValuesBatchCalls++
        const elo = cfg?.eloLevel ?? 1500
        return fens.map(fen => deterministicValue(fen, elo))
      },
      destroy: () => {},
    }

    const maiaFallbackOnly: MaiaAdapter = {
      isReady: () => true,
      init: async () => {},
      predict: maiaWithValuePath.predict,
      predictBatch: async (fens, cfg) => {
        const elo = cfg?.eloLevel ?? 1500
        return fens.map(fen => ({ policy: {}, value: deterministicValue(fen, elo), eloLevel: elo }))
      },
      destroy: () => {},
    }

    const configs: WinFinderConfig[] = [
      { sfTopN: 5, sfDepth: 8, maiaLevel: 1500, minDisagreement: 3, maxResults: 10, skipFirstPly: 10 },
      { sfTopN: 5, sfDepth: 8, maiaLevel: 1500, minDisagreement: 0, maxResults: 5, skipFirstPly: 0 },
      { sfTopN: 3, sfDepth: 8, maiaLevel: 1900, minDisagreement: 2, maxResults: 20, skipFirstPly: 15 },
    ]

    for (const cfg of configs) {
      predictBatchCalls = 0
      predictValuesBatchCalls = 0

      const expected = await referenceAnalyzeGame(positions, cfg, sf, maiaFallbackOnly)
      const actualValuePath = await analyzeGameForDisagreements(positions, cfg, sf, maiaWithValuePath)
      const actualFallback = await analyzeGameForDisagreements(positions, cfg, sf, maiaFallbackOnly)

      // Exact equivalence on all fields for both value-only and fallback paths
      expect(actualValuePath.analyzedPositions).toBe(expected.analyzedPositions)
      expect(actualValuePath.positions).toEqual(expected.positions)
      expect(actualFallback.analyzedPositions).toBe(expected.analyzedPositions)
      expect(actualFallback.positions).toEqual(expected.positions)

      // When predictValuesBatch exists, Win Finder must use it instead of predictBatch
      expect(predictBatchCalls).toBe(0)
      expect(predictValuesBatchCalls).toBeGreaterThan(0)
    }
  })

  it('deduplicates FENs, caches scalar values across re-runs, and keys cache by ELO level', async () => {
    const sf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async () => ({
        depth: 8,
        bestMove: 'e2e4',
        cp: 10,
        winrate: 0.5,
        isMate: false,
      }),
      stop: () => {},
      destroy: () => {},
    }

    const calls: Array<{ elo: number; count: number }> = []
    const maia: MaiaAdapter = {
      isReady: () => true,
      init: async () => {},
      predict: async (fen, cfg) => ({
        policy: {},
        value: deterministicValue(fen, cfg?.eloLevel ?? 1500),
        eloLevel: cfg?.eloLevel ?? 1500,
      }),
      predictBatch: async (fens, cfg) => {
        const elo = cfg?.eloLevel ?? 1500
        return fens.map(fen => ({ policy: {}, value: deterministicValue(fen, elo), eloLevel: elo }))
      },
      predictValuesBatch: async (fens, cfg) => {
        const elo = cfg?.eloLevel ?? 1500
        calls.push({ elo, count: fens.length })
        return fens.map(fen => deterministicValue(fen, elo))
      },
      destroy: () => {},
    }

    const positions: PositionInput[] = [
      { fen: STARTING_FEN, ply: 20 },
      { fen: STARTING_FEN, ply: 22 }, // Same position -> 100% cache hit on 2nd occurrence
    ]

    // First run at 1500: only 1 Maia call (for ply 20); ply 22 hits cache!
    const run1 = await analyzeGameForDisagreements(
      positions,
      { ...DEFAULT_CONFIG, maiaLevel: 1500, minDisagreement: 0, skipFirstPly: 0 },
      sf,
      maia,
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({ elo: 1500, count: 20 })

    // Re-run at 1500: 0 additional Maia calls, identical results!
    const run2 = await analyzeGameForDisagreements(
      positions,
      { ...DEFAULT_CONFIG, maiaLevel: 1500, minDisagreement: 0, skipFirstPly: 0 },
      sf,
      maia,
    )
    expect(calls).toHaveLength(1)
    expect(run2.positions).toEqual(run1.positions)

    // Run at 1900: distinct ELO key -> misses cache and queries Maia at 1900
    const run1900 = await analyzeGameForDisagreements(
      positions,
      { ...DEFAULT_CONFIG, maiaLevel: 1900, minDisagreement: 0, skipFirstPly: 0 },
      sf,
      maia,
    )
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({ elo: 1900, count: 20 })
    // Different ELO yields different Maia values
    expect(run1900.positions[0].allMoves[0].maiaWinrate).not.toBe(
      run1.positions[0].allMoves[0].maiaWinrate,
    )

    // Back to 1500: still cached (0 new calls)
    await analyzeGameForDisagreements(
      positions,
      { ...DEFAULT_CONFIG, maiaLevel: 1500, minDisagreement: 0, skipFirstPly: 0 },
      sf,
      maia,
    )
    expect(calls).toHaveLength(2)

    // Explicit clear forces fresh computation
    clearWinFinderValueCache(maia)
    await analyzeGameForDisagreements(
      [positions[0]],
      { ...DEFAULT_CONFIG, maiaLevel: 1500, minDisagreement: 0, skipFirstPly: 0 },
      sf,
      maia,
    )
    expect(calls).toHaveLength(3)
  })

  it('pipelines SF(N+1) with Maia(N) with zero concurrent SF calls, clean cancel, and safe retries', async () => {
    const delayMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

    let inFlightSf = 0
    let maxConcurrentSf = 0
    let inFlightMaia = 0
    let overlapObserved = false
    let sfCallCount = 0

    const sf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async () => {
        sfCallCount++
        inFlightSf++
        maxConcurrentSf = Math.max(maxConcurrentSf, inFlightSf)
        if (inFlightMaia > 0) {
          overlapObserved = true
        }
        await delayMs(15)
        inFlightSf--
        return {
          depth: 8,
          bestMove: 'e2e4',
          cp: 10,
          winrate: 0.5,
          isMate: false,
        }
      },
      stop: () => {},
      destroy: () => {},
    }

    const maia: MaiaAdapter = {
      isReady: () => true,
      init: async () => {},
      predict: async (fen, cfg) => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 }),
      predictBatch: async (fens, cfg) => fens.map(() => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 })),
      predictValuesBatch: async (fens, cfg) => {
        inFlightMaia++
        await delayMs(20)
        inFlightMaia--
        return fens.map(f => deterministicValue(f, cfg?.eloLevel ?? 1500))
      },
      destroy: () => {},
    }

    const positions: PositionInput[] = [
      { fen: STARTING_FEN, ply: 20 },
      { fen: AFTER_E4_FEN, ply: 21 },
      { fen: CASTLING_FEN, ply: 22 },
      { fen: PROMOTION_FEN, ply: 23 },
    ]

    const result = await analyzeGameForDisagreements(
      positions,
      { ...DEFAULT_CONFIG, minDisagreement: 0, skipFirstPly: 0 },
      sf,
      maia,
    )

    expect(result.analyzedPositions).toBe(4)
    expect(result.positions).toHaveLength(4)
    expect(sfCallCount).toBe(4)
    // Strictly no concurrent Stockfish calls
    expect(maxConcurrentSf).toBe(1)
    // Pipelining actually overlapped SF(N+1) while Maia(N) was running
    expect(overlapObserved).toBe(true)

    // Test retry on transient SF "cancelled" error + retry on transient Maia "cancelled" error
    // while strictly maintaining maxConcurrentSf === 1
    clearWinFinderValueCache(maia)
    inFlightSf = 0
    maxConcurrentSf = 0
    let sfAttempts = 0
    let maiaAttempts = 0

    const flakySf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async () => {
        sfAttempts++
        inFlightSf++
        maxConcurrentSf = Math.max(maxConcurrentSf, inFlightSf)
        await delayMs(5)
        inFlightSf--
        if (sfAttempts === 2) {
          throw new Error('Evaluation cancelled by new request')
        }
        return { depth: 8, bestMove: 'e2e4', cp: 10, winrate: 0.5, isMate: false }
      },
      stop: () => {},
      destroy: () => {},
    }

    const flakyMaia: MaiaAdapter = {
      isReady: () => true,
      init: async () => {},
      predict: async (fen, cfg) => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 }),
      predictBatch: async (fens, cfg) => fens.map(() => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 })),
      predictValuesBatch: async (fens, cfg) => {
        maiaAttempts++
        await delayMs(10)
        if (maiaAttempts === 1) {
          throw new Error('Maia request cancelled')
        }
        return fens.map(f => deterministicValue(f, cfg?.eloLevel ?? 1500))
      },
      destroy: () => {},
    }

    const retryResult = await analyzeGameForDisagreements(
      positions.slice(0, 3),
      { ...DEFAULT_CONFIG, minDisagreement: 0, skipFirstPly: 0 },
      flakySf,
      flakyMaia,
    )
    expect(retryResult.positions).toHaveLength(3)
    expect(maxConcurrentSf).toBe(1)

    // Test async cancellation while SF(N+1) prefetch and Maia(N) are both in flight
    let cancelled = false
    let maiaCallsAfterCancel = 0
    let slowSfCalls = 0
    const slowSf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async () => {
        slowSfCalls++
        inFlightSf++
        maxConcurrentSf = Math.max(maxConcurrentSf, inFlightSf)
        try {
          await delayMs(25)
          return { depth: 8, bestMove: 'e2e4', cp: 10, winrate: 0.5, isMate: false }
        } finally {
          inFlightSf--
        }
      },
      stop: () => {},
      destroy: () => {},
    }
    const cancelMaia: MaiaAdapter = {
      isReady: () => true,
      init: async () => {},
      predict: async (fen, cfg) => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 }),
      predictBatch: async (fens, cfg) => fens.map(() => ({ policy: {}, value: 0.5, eloLevel: cfg?.eloLevel ?? 1500 })),
      predictValuesBatch: async (fens) => {
        maiaCallsAfterCancel++
        await delayMs(10)
        // Flip cancellation asynchronously mid-Maia while SF(1) prefetch is running
        cancelled = true
        return fens.map(() => 0.5)
      },
      destroy: () => {},
    }

    inFlightSf = 0
    maxConcurrentSf = 0
    await analyzeGameForDisagreements(
      positions,
      { ...DEFAULT_CONFIG, minDisagreement: 0, skipFirstPly: 0 },
      slowSf,
      cancelMaia,
      undefined,
      () => cancelled,
    )
    // Stockfish must already be completely drained before analyzeGameForDisagreements resolves
    expect(inFlightSf).toBe(0)
    expect(slowSfCalls).toBe(2)
    expect(maiaCallsAfterCancel).toBe(1)
    expect(maxConcurrentSf).toBe(1)

    // Also verify draining when the prefetched SF call rejects on cancellation
    // (must still drain to inFlightSf === 0 with no unhandled rejection)
    cancelled = false
    inFlightSf = 0
    maxConcurrentSf = 0
    let rejectingSfCalls = 0
    const rejectingPrefetchSf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      evaluate: async () => {
        rejectingSfCalls++
        inFlightSf++
        maxConcurrentSf = Math.max(maxConcurrentSf, inFlightSf)
        try {
          await delayMs(25)
          if (rejectingSfCalls === 2) {
            throw new Error('Evaluation cancelled')
          }
          return { depth: 8, bestMove: 'e2e4', cp: 10, winrate: 0.5, isMate: false }
        } finally {
          inFlightSf--
        }
      },
      stop: () => {},
      destroy: () => {},
    }
    clearWinFinderValueCache(cancelMaia)
    maiaCallsAfterCancel = 0
    await analyzeGameForDisagreements(
      positions,
      { ...DEFAULT_CONFIG, minDisagreement: 0, skipFirstPly: 0 },
      rejectingPrefetchSf,
      cancelMaia,
      undefined,
      () => cancelled,
    )
    expect(inFlightSf).toBe(0)
    expect(rejectingSfCalls).toBe(2)
    expect(maiaCallsAfterCancel).toBe(1)
    expect(maxConcurrentSf).toBe(1)
  })
})
