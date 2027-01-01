/**
 * Win Finder Algorithm
 *
 * Identifies "hidden edge" positions where Stockfish sees roughly equal moves
 * but Maia reveals one move yields significantly better outcomes for humans.
 *
 * The disagreement score measures: Maia's preference strength / SF's indifference
 * High scores indicate moves where humans have a practical advantage that
 * engines don't recognize.
 *
 * Algorithm:
 * 1. Get SF evaluations for all legal moves
 * 2. Calculate SF spread and rule out impossible scores in game analysis
 * 3. Get Maia values for resulting positions (with perspective flip)
 * 4. Calculate Maia advantage (how much Maia prefers one move)
 * 5. Disagreement = Maia advantage / SF spread
 *
 * Dependencies:
 * - StockfishAdapter for position evaluation
 * - MaiaAdapter for human-like predictions
 * - chessops for move generation and application
 */

import { Chess } from 'chessops/chess'
import { makeFen, parseFen } from 'chessops/fen'
import { makeUci } from 'chessops/util'
import { SquareSet } from 'chessops/squareSet'
import type { StockfishAdapter, MaiaAdapter } from '../engine/types'
import { makeSanAndPlay } from 'chessops/san'
import { winFinderValues } from './winFinderValues'

// ============================================================================
// TYPES
// ============================================================================

/**
 * Ranking data for a single move from both engines' perspectives.
 */
export interface MoveRanking {
  /** Move in SAN notation (e.g., "e4") */
  move: string
  /** Move in UCI notation (e.g., "e2e4") */
  uci: string
  /** SF winrate for this move (0-1, from side-to-move perspective) */
  sfWinrate: number
  /** Rank in SF's ordering (1 = best) */
  sfRank: number
  /** Maia's perceived winrate after move (0-1, player's POV after flip) */
  maiaWinrate: number
  /** Rank in Maia's ordering (1 = best) */
  maiaRank: number
}

/**
 * Result of analyzing a single position for disagreement.
 */
export interface PositionDisagreement {
  /** FEN of the analyzed position */
  fen: string
  /** Ply number in the game (0 = starting position) */
  ply: number
  /** Path in the game tree for navigation (if provided) */
  path?: number[]
  /** Move that was played (if any) */
  playedMove?: string
  /** Disagreement score (higher = more disagreement) */
  disagreementScore: number
  /** SF's top ranked move */
  sfTopMove: MoveRanking
  /** Maia's top ranked move */
  maiaTopMove: MoveRanking
  /** All legal moves with rankings from both engines */
  allMoves: MoveRanking[]
  /** Human-readable explanation of the disagreement */
  description: string
}

/**
 * Complete result of Win Finder analysis on a game.
 */
export interface WinFinderResult {
  /** Positions sorted by disagreement score (highest first) */
  positions: PositionDisagreement[]
  /** Total number of positions analyzed */
  analyzedPositions: number
  /** Time taken for calculation in milliseconds */
  calculationTimeMs: number
}

/**
 * Configuration for Win Finder analysis.
 */
export interface WinFinderConfig {
  /** How many SF moves to consider for spread calculation (default: 5) */
  sfTopN: number
  /** SF search depth (default: 12) */
  sfDepth: number
  /** Maia ELO level (default: 1500) */
  maiaLevel: number
  /** Minimum disagreement score to include in results (default: 3) */
  minDisagreement: number
  /** Maximum positions to return (default: 20) */
  maxResults: number
  /** Skip first N half-moves (default: 20 = first 10 moves per side) */
  skipFirstPly: number
}

/**
 * Input position for game analysis.
 */
export interface PositionInput {
  fen: string
  ply: number
  path?: number[]
  playedMove?: string
}

/**
 * Progress callback type for long-running analysis.
 */
export type WinFinderProgressCallback = (current: number, total: number) => void

// ============================================================================
// DEFAULT CONFIG
// ============================================================================

export const DEFAULT_WIN_FINDER_CONFIG: WinFinderConfig = {
  sfTopN: 5,
  sfDepth: 8,  // Reduced from 12 for faster analysis
  maiaLevel: 1500,
  minDisagreement: 3,
  maxResults: 20,
  skipFirstPly: 20,  // Skip first 10 moves per side (opening theory)
}

// ============================================================================
// CORE ALGORITHM
// ============================================================================

/**
 * Calculate disagreement score from SF spread and Maia advantage.
 *
 * High score = SF sees equality, Maia sees clear winner
 * Low score = SF already distinguishes OR Maia also sees equality
 *
 * @param sfSpread - Difference between SF's best and Nth move winrate
 * @param maiaAdvantage - Difference between Maia's top and 2nd move value
 * @param epsilon - Small value to prevent division by zero (default 0.01)
 * @returns Disagreement score
 */
export function calculateDisagreementScore(
  sfSpread: number,
  maiaAdvantage: number,
  epsilon: number = 0.01
): number {
  return maiaAdvantage / (sfSpread + epsilon)
}

/**
 * Sentinel error used to short-circuit position analysis when the caller
 * cancels mid-flight. Distinguishable from genuine analysis failures so
 * the outer loop can break instead of treating it as a per-position
 * error.
 */
export class WinFinderCancelledError extends Error {
  constructor() {
    super('WinFinder analysis cancelled')
    this.name = 'WinFinderCancelledError'
  }
}

export async function analyzePositionForDisagreement(
  fen: string,
  ply: number,
  stockfish: StockfishAdapter,
  maia: MaiaAdapter,
  config: WinFinderConfig,
  isCancelled?: () => boolean,
): Promise<PositionDisagreement> {
  const checkCancel = () => {
    if (isCancelled?.()) throw new WinFinderCancelledError()
  }

  const prepared = await preparePosition(fen, stockfish, config, checkCancel)
  checkCancel()
  const results = await maia.predictBatch(prepared.fens, { eloLevel: config.maiaLevel })
  checkCancel()
  return rankPosition(fen, ply, prepared, results.map(result => result.value))
}

interface PreparedPosition {
  fens: string[]
  moveRankings: MoveRanking[]
  sfSpread: number
}

/** A prepared position plus whether its single transient retry is spent. */
interface RetryablePosition extends PreparedPosition {
  retried: boolean
}

async function preparePosition(
  fen: string,
  stockfish: StockfishAdapter,
  config: WinFinderConfig,
  checkCancel: () => void,
): Promise<PreparedPosition> {
  // Parse the position
  const setup = parseFen(fen)
  if (setup.isErr) {
    throw new Error(`Invalid FEN: ${fen}`)
  }

  const pos = Chess.fromSetup(setup.value)
  if (pos.isErr) {
    throw new Error(`Invalid position: ${fen}`)
  }

  const chess = pos.value

  checkCancel()

  // Get SF evaluation with all move winrates
  const sfEval = await stockfish.evaluate(fen, {
    depth: config.sfDepth,
    multiPv: 64,  // Get evaluations for many moves
  })

  checkCancel()

  const moveRankings: MoveRanking[] = []
  const fens: string[] = []
  const backrank = SquareSet.fromRank(chess.turn === 'white' ? 7 : 0)
  for (const [from, dests] of chess.allDests(chess.ctx())) {
    const pawn = chess.board.get(from)?.role === 'pawn'
    for (const to of dests) {
      const promotions = pawn && backrank.has(to)
        ? ['queen', 'rook', 'bishop', 'knight'] as const
        : [undefined]
      for (const promotion of promotions) {
        const move = { from, to, promotion }
        const uci = makeUci(move)
        const child = chess.clone()
        const san = makeSanAndPlay(child, move)
        fens.push(makeFen(child.toSetup()))
        moveRankings.push({
          move: san || uci,
          uci,
          sfWinrate: sfEval.moveWinrates?.[uci] ?? sfEval.winrate,
          sfRank: 0,
          maiaWinrate: 0,
          maiaRank: 0,
        })
      }
    }
  }

  const sfSorted = [...moveRankings].sort((a, b) => b.sfWinrate - a.sfWinrate)
  sfSorted.forEach((move, i) => { move.sfRank = i + 1 })
  const sfTopWinrate = sfSorted[0]?.sfWinrate ?? 0
  const sfNthWinrate = sfSorted[Math.min(config.sfTopN - 1, sfSorted.length - 1)]?.sfWinrate ?? 0
  return { fens, moveRankings, sfSpread: sfTopWinrate - sfNthWinrate }
}

function rankPosition(
  fen: string,
  ply: number,
  { moveRankings, sfSpread }: PreparedPosition,
  values: number[],
): PositionDisagreement {
  // After our move Maia evaluates the opponent's side.
  moveRankings.forEach((move, i) => { move.maiaWinrate = 1 - values[i] })
  const maiaSorted = [...moveRankings].sort((a, b) => b.maiaWinrate - a.maiaWinrate)
  maiaSorted.forEach((move, i) => { move.maiaRank = i + 1 })

  // Calculate Maia advantage (top vs 2nd)
  const maiaTopWinrate = maiaSorted[0]?.maiaWinrate ?? 0
  const maiaSecondWinrate = maiaSorted[1]?.maiaWinrate ?? maiaTopWinrate
  const maiaAdvantage = maiaTopWinrate - maiaSecondWinrate

  // Calculate disagreement score
  const disagreementScore = calculateDisagreementScore(sfSpread, maiaAdvantage)

  // Handle positions with no legal moves (checkmate/stalemate)
  if (moveRankings.length === 0) {
    return {
      fen,
      ply,
      disagreementScore: 0,
      sfTopMove: { move: '-', uci: '-', sfWinrate: 0, sfRank: 0, maiaWinrate: 0, maiaRank: 0 },
      maiaTopMove: { move: '-', uci: '-', sfWinrate: 0, sfRank: 0, maiaWinrate: 0, maiaRank: 0 },
      allMoves: [],
      description: 'Position has no legal moves',
    }
  }

  // Find top moves
  const sfTopMove = moveRankings.find(m => m.sfRank === 1)!
  const maiaTopMove = moveRankings.find(m => m.maiaRank === 1)!

  // Generate description
  const description = generateDescription(
    sfTopMove,
    maiaTopMove,
    sfSpread,
    maiaAdvantage,
    disagreementScore
  )

  return {
    fen,
    ply,
    disagreementScore,
    sfTopMove,
    maiaTopMove,
    allMoves: moveRankings,
    description,
  }
}

/**
 * Generate human-readable description of the disagreement.
 */
function generateDescription(
  sfTopMove: MoveRanking,
  maiaTopMove: MoveRanking,
  sfSpread: number,
  maiaAdvantage: number,
  disagreementScore: number
): string {
  const sfSpreadPct = (sfSpread * 100).toFixed(1)
  const maiaAdvPct = (maiaAdvantage * 100).toFixed(1)

  if (sfTopMove.uci === maiaTopMove.uci) {
    return `Both engines agree: ${sfTopMove.move} is best`
  }

  if (disagreementScore > 5) {
    return `Strong hidden edge: ${maiaTopMove.move} gives humans ${maiaAdvPct}% advantage, ` +
      `but SF sees only ${sfSpreadPct}% spread (score: ${disagreementScore.toFixed(1)})`
  }

  if (disagreementScore > 3) {
    return `Hidden edge: ${maiaTopMove.move} preferred by humans (${maiaAdvPct}% advantage), ` +
      `SF indifferent (${sfSpreadPct}% spread)`
  }

  return `Slight disagreement: Maia prefers ${maiaTopMove.move}, SF prefers ${sfTopMove.move}`
}

// Allow for rounding so pruning keeps positions at the inclusive cutoff.
const MAIA_ADVANTAGE_TOLERANCE = 0.000001

function canQualify({ fens, sfSpread }: PreparedPosition, minimum: number): boolean {
  // Maia advantage is at most one.
  return minimum <= 0 || (fens.length > 1 && calculateDisagreementScore(sfSpread, 1 + MAIA_ADVANTAGE_TOLERANCE) >= minimum)
}

/**
 * With a high required advantage, try SF's first two moves before the rest.
 * Their order only affects how often we can stop, never which moves qualify.
 */
async function qualifyingValues(
  { fens, moveRankings, sfSpread }: PreparedPosition,
  maia: MaiaAdapter,
  config: WinFinderConfig,
  minimum: number,
  checkCancel: () => void,
): Promise<number[] | undefined> {
  const predict = (batch: string[]) => winFinderValues(maia, batch, config.maiaLevel, checkCancel)
  const required = minimum * (sfSpread + 0.01)
  // Avoid the extra round trip for small batches or a low cutoff.
  if (fens.length >= 8 && required >= 0.2 && required < 1) {
    const candidates = fens.filter((_, i) => moveRankings[i].sfRank <= 2)
    const [a, b] = await predict(candidates)
    const first = Math.max(1 - a, 1 - b)
    const second = Math.min(1 - a, 1 - b)
    // If first stays ahead its lead can only shrink. If an unseen move
    // wins, it scores at most 1 and the runner-up scores at least first.
    const maxLead = Math.max(first - second, 1 - first)
    if (calculateDisagreementScore(sfSpread, maxLead + MAIA_ADVANTAGE_TOLERANCE) < minimum) return
  }
  // The cache restores the two probes to their original move indices.
  return predict(fens)
}

/**
 * Keep the `limit` best qualifying scores seen so far, descending. Equal
 * scores need no ordering: only the kth value is ever read.
 */
function insertTopScore(topScores: number[], score: number, limit: number): void {
  if (topScores.length >= limit && score <= topScores[topScores.length - 1]) return
  let index = topScores.length
  while (index > 0 && topScores[index - 1] < score) index--
  topScores.splice(index, 0, score)
  if (topScores.length > limit) topScores.pop()
}

/**
 * Lowest score a later position must beat to change the final output.
 *
 * The final list is a stable descending sort truncated to `limit`, so ties
 * keep the earlier position. Once `limit` earlier positions score at least
 * `kth`, a later one scoring `<= kth` can never be returned, and `kth` only
 * grows. Pruning keeps any position whose upper bound reaches this value, so
 * borderline ties are still computed (and then dropped by the sort as before).
 */
function effectiveMinimum(topScores: number[], config: WinFinderConfig, limit: number): number {
  if (!(limit > 0) || topScores.length < limit) return config.minDisagreement
  return Math.max(config.minDisagreement, topScores[limit - 1])
}

/**
 * Analyze multiple positions for disagreements.
 *
 * @param positions - Array of positions to analyze
 * @param config - Configuration options
 * @param stockfish - Stockfish adapter
 * @param maia - Maia adapter
 * @param onProgress - Optional progress callback
 * @returns Win Finder result with sorted positions
 */
export async function analyzeGameForDisagreements(
  positions: PositionInput[],
  config: WinFinderConfig,
  stockfish: StockfishAdapter,
  maia: MaiaAdapter,
  onProgress?: WinFinderProgressCallback,
  /**
   * Optional cancellation predicate. Polled between positions; returning
   * true short-circuits further analysis. Without this, the analysis
   * keeps issuing SF/Maia calls after the user resets the panel.
   */
  isCancelled?: () => boolean,
): Promise<WinFinderResult> {
  const startTime = performance.now()

  // Filter out early positions (opening theory)
  const positionsToAnalyze = positions.filter(p => p.ply >= config.skipFirstPly)

  if (positionsToAnalyze.length === 0) {
    return {
      positions: [],
      analyzedPositions: 0,
      calculationTimeMs: 0,
    }
  }

  const results: PositionDisagreement[] = []
  // Same integer conversion Array.prototype.slice applies to maxResults.
  const limit = Math.trunc(config.maxResults)
  const topScores: number[] = []

  const checkCancel = () => {
    if (isCancelled?.()) throw new WinFinderCancelledError()
  }

  // Main retries a position at most ONCE after a plain 'cancelled' error,
  // whichever engine raised it (its retry re-runs the whole position, so a
  // second failure in either engine drops it). The branch splits the work
  // into an SF stage and a Maia stage but shares that single retry between
  // them via `retried`. Caller cancellation is never retried.
  const isTransient = (error: unknown) =>
    !(error instanceof WinFinderCancelledError) && !isCancelled?.() && String(error).includes('cancelled')

  // Handle rejections immediately, even when Maia is still running. An SF
  // retry stays inside this stage so the next SF search can never race it.
  async function prepare(index: number): Promise<RetryablePosition | undefined> {
    const { fen } = positionsToAnalyze[index]
    let retried = false
    for (;;) {
      try {
        return { ...(await preparePosition(fen, stockfish, config, checkCancel)), retried }
      } catch (error) {
        if (!retried && isTransient(error)) {
          retried = true
          console.warn(`[WinFinder] Position ${index} cancelled, retrying...`)
          await yieldToUI()
          continue
        }
        if (!(error instanceof WinFinderCancelledError) && !isCancelled?.()) {
          console.error(`[WinFinder] Error analyzing position ${index}:`, error)
        }
        return
      }
    }
  }

  // The Maia half of the shared retry: only if prepare() did not already
  // spend it. It reuses the finished SF result, so it never starts a second
  // SF search while the next position's prefetch is running. Caller
  // cancellation (checked before and after the yield) is never retried.
  async function maiaValues(prepared: RetryablePosition, minimum: number, index: number) {
    try {
      return await qualifyingValues(prepared, maia, config, minimum, checkCancel)
    } catch (error) {
      if (prepared.retried || !isTransient(error)) throw error
      console.warn(`[WinFinder] Position ${index} cancelled, retrying...`)
      await yieldToUI()
      checkCancel()
      return qualifyingValues(prepared, maia, config, minimum, checkCancel)
    }
  }

  let pending: Promise<RetryablePosition | undefined> | undefined
  try {
    for (const [i, pos] of positionsToAnalyze.entries()) {
      if (isCancelled?.()) break
      onProgress?.(i + 1, positionsToAnalyze.length)
      const prepared = await (pending ?? prepare(i))
      pending = undefined
      if (isCancelled?.()) break
      const minimum = effectiveMinimum(topScores, config, limit)
      if (prepared && canQualify(prepared, minimum)) {
        try {
          const predictions = maiaValues(prepared, minimum, i)
          if (i + 1 < positionsToAnalyze.length && !isCancelled?.()) {
            pending = prepare(i + 1)
          }
          const values = await predictions
          checkCancel()
          if (values) {
            const disagreement = rankPosition(pos.fen, pos.ply, prepared, values)
            if (pos.playedMove) disagreement.playedMove = pos.playedMove
            if (pos.path) disagreement.path = pos.path
            results.push(disagreement)
            if (limit > 0 && disagreement.disagreementScore >= config.minDisagreement) {
              insertTopScore(topScores, disagreement.disagreementScore, limit)
            }
          }
        } catch (error) {
          if (error instanceof WinFinderCancelledError || isCancelled?.()) break
          console.error(`[WinFinder] Error analyzing position ${i}:`, error)
        }
      }
      if (i % 3 === 0) await yieldToUI()
    }
  } finally {
    // Never return (or throw, e.g. from onProgress) with a Stockfish search
    // still running. prepare() always resolves, so this cannot reject.
    if (pending) await pending
  }

  // Filter by minimum disagreement
  const filtered = results.filter(r => r.disagreementScore >= config.minDisagreement)

  // Sort by disagreement descending
  filtered.sort((a, b) => b.disagreementScore - a.disagreementScore)

  // Limit results
  const limited = filtered.slice(0, config.maxResults)

  const endTime = performance.now()

  return {
    positions: limited,
    analyzedPositions: positionsToAnalyze.length,
    calculationTimeMs: Math.round(endTime - startTime),
  }
}

/**
 * Yield to browser event loop to prevent UI freeze.
 */
async function yieldToUI(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}
