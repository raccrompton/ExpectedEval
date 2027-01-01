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
 * 2. Early-exit positions where SF spread provably precludes qualifying
 * 3. Get Maia values for resulting positions (value-only, deduplicated, cached)
 * 4. Pipeline SF evaluation for position N+1 with Maia inference for position N
 * 5. Calculate SF spread, Maia advantage, and disagreement score
 *
 * Dependencies:
 * - StockfishAdapter for position evaluation
 * - MaiaAdapter for human-like predictions
 * - chessops for move generation and application
 */

import { Chess } from 'chessops/chess'
import { makeFen, parseFen } from 'chessops/fen'
import { makeSanAndPlay } from 'chessops/san'
import { makeSquare } from 'chessops/util'
import { SquareSet } from 'chessops/squareSet'
import type { NormalMove } from 'chessops/types'
import type { StockfishAdapter, MaiaAdapter } from '../engine/types'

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
export type WinFinderProgressCallback = (_current: number, _total: number) => void

// ============================================================================
// DEFAULT CONFIG & CONSTANTS
// ============================================================================

export const DEFAULT_WIN_FINDER_CONFIG: WinFinderConfig = {
  sfTopN: 5,
  sfDepth: 8,  // Reduced from 12 for faster analysis
  maiaLevel: 1500,
  minDisagreement: 3,
  maxResults: 20,
  skipFirstPly: 20,  // Skip first 10 moves per side (opening theory)
}

/** Maximum positions sent to Maia in a single batch (iOS Safari memory safety). */
const MAX_MAIA_BATCH_SIZE = 64

/**
 * Maximum scalar value entries cached per Maia adapter (~800 KB worst case).
 * Stores ONLY scalar `value: number` (never policy maps) for iOS Safari safety.
 */
const MAX_VALUE_CACHE_ENTRIES = 4096

/** Promotion suffix → chessops role mapping (preserves exact q/r/b/n order). */
const PROMOTION_ROLES: ReadonlyArray<readonly [string, NormalMove['promotion']]> = [
  ['q', 'queen'],
  ['r', 'rook'],
  ['b', 'bishop'],
  ['n', 'knight'],
]

// ============================================================================
// LIGHTWEIGHT VALUE-ONLY LRU CACHE (PER MAIA ADAPTER)
// ============================================================================

/**
 * Bounded scalar LRU cache keyed by `${eloLevel}::${fen}` -> `number`.
 * Scoped per MaiaAdapter via WeakMap so:
 * - Production sessions reuse cached values across transpositions and re-runs
 * - Distinct test mock instances never pollute each other
 * - Destroyed/GC'd adapters automatically release their cached entries
 */
class MaiaValueLRUCache {
  private readonly entries = new Map<string, number>()
  private readonly maxEntries: number

  constructor(maxEntries: number = MAX_VALUE_CACHE_ENTRIES) {
    this.maxEntries = maxEntries
  }

  get(fen: string, eloLevel: number): number | undefined {
    const key = `${eloLevel}::${fen}`
    const value = this.entries.get(key)
    if (value !== undefined) {
      // Refresh LRU recency
      this.entries.delete(key)
      this.entries.set(key, value)
    }
    return value
  }

  set(fen: string, eloLevel: number, value: number): void {
    const key = `${eloLevel}::${fen}`
    if (this.entries.has(key)) {
      this.entries.delete(key)
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey)
      }
    }
    this.entries.set(key, value)
  }

  clear(): void {
    this.entries.clear()
  }
}

let adapterValueCaches = new WeakMap<MaiaAdapter, MaiaValueLRUCache>()

function getValueCache(maia: MaiaAdapter): MaiaValueLRUCache {
  let cache = adapterValueCaches.get(maia)
  if (!cache) {
    cache = new MaiaValueLRUCache()
    adapterValueCaches.set(maia, cache)
  }
  return cache
}

/**
 * Clear cached scalar Maia values used by Win Finder.
 * Pass a specific adapter to clear only its cache, or omit to clear all.
 */
export function clearWinFinderValueCache(maia?: MaiaAdapter): void {
  if (maia) {
    adapterValueCaches.delete(maia)
  } else {
    adapterValueCaches = new WeakMap<MaiaAdapter, MaiaValueLRUCache>()
  }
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
 * Exact mathematical upper-bound check for whether a position can possibly
 * reach `minDisagreement` once Maia evaluates its resulting positions.
 *
 * Since each Maia win probability lies in [0, 1], `maiaAdvantage <= 1`, so:
 *   score = maiaAdvantage / (sfSpread + 0.01) <= 1 / (sfSpread + 0.01)
 *
 * When `minDisagreement > 0`:
 * - Positions with <= 1 legal move always have `maiaAdvantage = 0` -> score 0.
 * - Positions where `1.000001 / (sfSpread + 0.01) < minDisagreement` can NEVER
 *   qualify (the 1e-6 margin prevents floating-point false skips at the boundary).
 *
 * When `minDisagreement <= 0`, every position can qualify (never skips).
 */
export function canPositionQualify(
  moveCount: number,
  sfSpread: number,
  minDisagreement: number,
): boolean {
  if (minDisagreement <= 0) return true
  if (moveCount <= 1) return false
  if (sfSpread < 0) return true
  return 1.000001 / (sfSpread + 0.01) >= minDisagreement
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

// ============================================================================
// INTERNAL PHASED POSITION ANALYSIS HELPERS
// ============================================================================

interface PreparedMove {
  uci: string
  move: NormalMove
  sfWinrate: number
}

interface PreparedPosition {
  chess: Chess
  preparedMoves: PreparedMove[]
  sfSpread: number
}

/**
 * Fetch Maia scalar values for `fens`, serving cache hits, deduplicating
 * identical FENs within the batch, chunking to `MAX_MAIA_BATCH_SIZE`, and
 * preferring the value-only adapter path when available.
 */
async function getCachedMaiaValues(
  fens: string[],
  eloLevel: number,
  maia: MaiaAdapter,
  checkCancel: () => void,
): Promise<number[]> {
  if (fens.length === 0) return []

  const cache = getValueCache(maia)
  const values = new Array<number>(fens.length)
  const missingFens: string[] = []
  const missingIndicesByFen = new Map<string, number[]>()

  for (let i = 0; i < fens.length; i++) {
    const fen = fens[i]
    const cached = cache.get(fen, eloLevel)
    if (cached !== undefined) {
      values[i] = cached
      continue
    }

    const existing = missingIndicesByFen.get(fen)
    if (existing) {
      existing.push(i)
    } else {
      missingIndicesByFen.set(fen, [i])
      missingFens.push(fen)
    }
  }

  if (missingFens.length > 0) {
    const maiaConfig = { eloLevel }
    const computed = new Array<number>(missingFens.length)

    for (let offset = 0; offset < missingFens.length; offset += MAX_MAIA_BATCH_SIZE) {
      checkCancel()
      const end = Math.min(offset + MAX_MAIA_BATCH_SIZE, missingFens.length)
      const chunk =
        offset === 0 && end === missingFens.length
          ? missingFens
          : missingFens.slice(offset, end)

      if (maia.predictValuesBatch) {
        const chunkValues = await maia.predictValuesBatch(chunk, maiaConfig)
        for (let j = 0; j < chunkValues.length; j++) {
          computed[offset + j] = chunkValues[j]
        }
      } else {
        const chunkEvals = await maia.predictBatch(chunk, maiaConfig)
        for (let j = 0; j < chunkEvals.length; j++) {
          computed[offset + j] = chunkEvals[j].value
        }
      }
    }

    for (let j = 0; j < missingFens.length; j++) {
      const fen = missingFens[j]
      const val = computed[j]
      cache.set(fen, eloLevel, val)
      const indices = missingIndicesByFen.get(fen)!
      for (let k = 0; k < indices.length; k++) {
        values[indices[k]] = val
      }
    }
  }

  return values
}

/**
 * Phase 1 of position analysis: parse FEN once, evaluate with Stockfish,
 * enumerate legal moves, and compute `sfSpread`.
 *
 * Intentionally defers SAN/FEN materialization and Maia inference to Phase 2
 * so disqualified positions skip both completely.
 */
async function preparePositionForMaia(
  fen: string,
  config: WinFinderConfig,
  stockfish: StockfishAdapter,
  isCancelled?: () => boolean,
): Promise<PreparedPosition> {
  const checkCancel = () => {
    if (isCancelled?.()) throw new WinFinderCancelledError()
  }

  // Parse the position once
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

  // Enumerate legal moves in deterministic chessops order (matching original)
  const preparedMoves: PreparedMove[] = []
  const ctx = chess.ctx()
  const backrank = chess.turn === 'white'
    ? SquareSet.fromRank(7)
    : SquareSet.fromRank(0)

  for (const [from, dests] of chess.allDests(ctx)) {
    const piece = chess.board.get(from)
    const isPawn = piece?.role === 'pawn'

    for (const to of dests) {
      const fromStr = makeSquare(from)
      const toStr = makeSquare(to)
      const isPromotion = isPawn && backrank.has(to)

      if (isPromotion) {
        for (const [suffix, promotion] of PROMOTION_ROLES) {
          const move: NormalMove = { from, to, promotion }
          if (!chess.isLegal(move)) continue
          const uci = `${fromStr}${toStr}${suffix}`
          const sfWinrate = sfEval.moveWinrates?.[uci] ?? sfEval.winrate
          preparedMoves.push({ uci, move, sfWinrate })
        }
      } else {
        const move: NormalMove = { from, to }
        if (!chess.isLegal(move)) continue
        const uci = `${fromStr}${toStr}`
        const sfWinrate = sfEval.moveWinrates?.[uci] ?? sfEval.winrate
        preparedMoves.push({ uci, move, sfWinrate })
      }
    }
  }

  // Compute SF spread (top move vs Nth move) before materializing moves or calling Maia
  let sfSpread = 0
  if (preparedMoves.length > 0) {
    const sfWinrates = preparedMoves.map(m => m.sfWinrate).sort((a, b) => b - a)
    const sfTopWinrate = sfWinrates[0] ?? 0
    const sfNthIndex = Math.min(config.sfTopN - 1, sfWinrates.length - 1)
    const sfNthWinrate = sfNthIndex >= 0 ? (sfWinrates[sfNthIndex] ?? 0) : 0
    sfSpread = sfTopWinrate - sfNthWinrate
  }

  return { chess, preparedMoves, sfSpread }
}

/**
 * Phase 2 of position analysis: materialize SAN & resulting FEN via
 * `chess.clone()` (no FEN re-parsing), run Maia value inference (value-only,
 * deduplicated, cached), and compute exact rankings and disagreement score.
 */
async function completePositionWithMaia(
  fen: string,
  ply: number,
  prepared: PreparedPosition,
  config: WinFinderConfig,
  maia: MaiaAdapter,
  isCancelled?: () => boolean,
): Promise<PositionDisagreement> {
  const checkCancel = () => {
    if (isCancelled?.()) throw new WinFinderCancelledError()
  }

  checkCancel()

  // Handle positions with no legal moves (checkmate/stalemate)
  if (prepared.preparedMoves.length === 0) {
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

  // Materialize SAN and resulting FEN using chess.clone() once per move
  const processableMoves: { uci: string; san: string; resultingFen: string; sfWinrate: number }[] = []
  for (const { uci, move, sfWinrate } of prepared.preparedMoves) {
    try {
      const clone = prepared.chess.clone()
      const san = makeSanAndPlay(clone, move) || uci
      const resultingFen = makeFen(clone.toSetup())
      processableMoves.push({ uci, san, resultingFen, sfWinrate })
    } catch {
      // Defensive: mirror applyMove returning null on any unexpected error
      continue
    }
  }

  if (processableMoves.length === 0) {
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

  // Single batched, deduplicated, cached value-only Maia call
  checkCancel()
  const maiaValues = await getCachedMaiaValues(
    processableMoves.map(m => m.resultingFen),
    config.maiaLevel,
    maia,
    checkCancel,
  )
  checkCancel()

  // Build move rankings from the batch results (lockstep with processableMoves)
  const moveRankings: MoveRanking[] = []
  for (let i = 0; i < processableMoves.length; i++) {
    const { uci, san, sfWinrate } = processableMoves[i]

    // Flip perspective: Maia returns value from side-to-move's perspective
    // After our move, it's opponent's turn, so we flip
    const playerMaiaWinrate = 1 - maiaValues[i]

    moveRankings.push({
      move: san,
      uci,
      sfWinrate,
      sfRank: 0,
      maiaWinrate: playerMaiaWinrate,
      maiaRank: 0,
    })
  }

  // Final cancellation check before ranking/description work.
  checkCancel()

  // Create a Map for O(1) lookups when assigning ranks
  const rankingMap = new Map(moveRankings.map(r => [r.uci, r]))

  // Sort by SF winrate (descending) and assign ranks
  const sfSorted = [...moveRankings].sort((a, b) => b.sfWinrate - a.sfWinrate)
  sfSorted.forEach((m, i) => {
    const original = rankingMap.get(m.uci)
    if (original) original.sfRank = i + 1
  })

  // Sort by Maia winrate (descending) and assign ranks
  const maiaSorted = [...moveRankings].sort((a, b) => b.maiaWinrate - a.maiaWinrate)
  maiaSorted.forEach((m, i) => {
    const original = rankingMap.get(m.uci)
    if (original) original.maiaRank = i + 1
  })

  // Calculate SF spread (top move vs Nth move)
  const sfTopWinrate = sfSorted[0]?.sfWinrate ?? 0
  const sfNthWinrate = sfSorted[Math.min(config.sfTopN - 1, sfSorted.length - 1)]?.sfWinrate ?? 0
  const sfSpread = sfTopWinrate - sfNthWinrate

  // Calculate Maia advantage (top vs 2nd)
  const maiaTopWinrate = maiaSorted[0]?.maiaWinrate ?? 0
  const maiaSecondWinrate = maiaSorted[1]?.maiaWinrate ?? maiaTopWinrate
  const maiaAdvantage = maiaTopWinrate - maiaSecondWinrate

  // Calculate disagreement score
  const disagreementScore = calculateDisagreementScore(sfSpread, maiaAdvantage)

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
 * Analyze a single position for SF/Maia disagreement.
 *
 * @param fen - Position to analyze
 * @param ply - Ply number in the game
 * @param stockfish - Stockfish adapter
 * @param maia - Maia adapter
 * @param config - Configuration options
 * @returns Position disagreement result
 */
export async function analyzePositionForDisagreement(
  fen: string,
  ply: number,
  stockfish: StockfishAdapter,
  maia: MaiaAdapter,
  config: WinFinderConfig,
  isCancelled?: () => boolean,
): Promise<PositionDisagreement> {
  const prepared = await preparePositionForMaia(fen, config, stockfish, isCancelled)
  return completePositionWithMaia(fen, ply, prepared, config, maia, isCancelled)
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

// ============================================================================
// PIPELINED GAME ANALYSIS
// ============================================================================

type SfPrefetchOutcome =
  | { ok: true; prepared: PreparedPosition }
  | { ok: false; error: unknown }

/**
 * Launch Stockfish Phase 1 wrapped in an always-resolving outcome object so
 * an overlapping prefetch can never surface as an unhandled rejection if the
 * caller cancels or the concurrent Maia call rejects.
 */
function startSfPrefetch(
  fen: string,
  config: WinFinderConfig,
  stockfish: StockfishAdapter,
  isCancelled?: () => boolean,
): Promise<SfPrefetchOutcome> {
  return preparePositionForMaia(fen, config, stockfish, isCancelled).then(
    (prepared): SfPrefetchOutcome => ({ ok: true, prepared }),
    (error: unknown): SfPrefetchOutcome => ({ ok: false, error }),
  )
}

/**
 * Maintain a descending list of the top `maxResults` qualifying scores seen
 * so far for exact top-K dynamic threshold tightening.
 */
function insertTopScore(topScores: number[], score: number, maxResults: number): void {
  if (topScores.length >= maxResults && score <= topScores[topScores.length - 1]) {
    return
  }
  let idx = topScores.length
  while (idx > 0 && topScores[idx - 1] < score) {
    idx--
  }
  topScores.splice(idx, 0, score)
  if (topScores.length > maxResults) {
    topScores.pop()
  }
}

/**
 * Analyze multiple positions for disagreements.
 *
 * Optimizations (100% mathematically equivalent to unoptimized analysis):
 * 1. Early-exit positions whose SF spread makes reaching `minDisagreement`
 *    (or the current top-K score once `maxResults` positions qualify) impossible.
 * 2. Value-only Maia inference (skips policy head, legal-move masks, and transfer).
 * 3. Per-adapter scalar LRU value cache + within-batch FEN deduplication.
 * 4. Single-parse move expansion via `chess.clone()` + `makeSanAndPlay`.
 * 5. Safe 1-deep pipelining: overlaps Stockfish(N+1) with Maia(N) while strictly
 *    guaranteeing at most one Stockfish `evaluate()` call is ever in flight.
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
  const topScores: number[] = []

  // At most one prefetched SF call is ever in flight (always for index i+1).
  let prefetchedSf: { index: number; promise: Promise<SfPrefetchOutcome> } | null = null

  const recordDisagreement = (pos: PositionInput, disagreement: PositionDisagreement) => {
    if (pos.playedMove) {
      disagreement.playedMove = pos.playedMove
    }
    if (pos.path) {
      disagreement.path = pos.path
    }
    if (disagreement.disagreementScore >= config.minDisagreement) {
      results.push(disagreement)
      if (config.maxResults > 0) {
        insertTopScore(topScores, disagreement.disagreementScore, config.maxResults)
      }
    }
  }

  try {
    for (let i = 0; i < positionsToAnalyze.length; i++) {
      if (isCancelled?.()) break
      const pos = positionsToAnalyze[i]
      onProgress?.(i + 1, positionsToAnalyze.length)

      // Phase 1: obtain SF preparation for position i (reusing prefetch if present).
      // After awaiting here, ZERO Stockfish calls are in flight.
      let sfOutcome: SfPrefetchOutcome
      if (prefetchedSf !== null && prefetchedSf.index === i) {
        sfOutcome = await prefetchedSf.promise
        prefetchedSf = null
      } else {
        sfOutcome = await startSfPrefetch(pos.fen, config, stockfish, isCancelled)
      }

      if (!sfOutcome.ok) {
        const error = sfOutcome.error
        // Caller-driven cancellation: stop entirely, no retry.
        if (error instanceof WinFinderCancelledError) {
          break
        }
        // Engine "cancelled by new request" comes through as a plain Error
        // from concurrent SF access. Distinguish from user cancellation
        // by re-checking the predicate before retrying.
        const errorMessage = error instanceof Error ? error.message : String(error)
        if (errorMessage.includes('cancelled')) {
          if (isCancelled?.()) break
          console.warn(`[WinFinder] Position ${i} cancelled, retrying...`)
          await yieldToUI()
          if (isCancelled?.()) break
          sfOutcome = await startSfPrefetch(pos.fen, config, stockfish, isCancelled)
          if (!sfOutcome.ok) {
            if (sfOutcome.error instanceof WinFinderCancelledError) break
            console.error(`[WinFinder] Retry failed for position ${i}:`, sfOutcome.error)
            if (i % 3 === 0) await yieldToUI()
            continue
          }
        } else {
          console.error(`[WinFinder] Error analyzing position ${i}:`, error)
          if (i % 3 === 0) await yieldToUI()
          continue
        }
      }

      if (isCancelled?.()) break

      const prepared = sfOutcome.prepared

      // Compute exact effective threshold: max(config.minDisagreement, Kth-best score).
      // Because JS Array.prototype.sort is stable and earlier positions win ties,
      // a later position must strictly exceed the Kth-best score to enter top-K.
      let effectiveMin = config.minDisagreement
      if (config.maxResults > 0 && topScores.length >= config.maxResults) {
        const kthScore = topScores[config.maxResults - 1]
        if (kthScore > effectiveMin) {
          effectiveMin = kthScore
        }
      }

      // Exact SF-spread early exit: skip Maia whenever this position can never qualify.
      if (!canPositionQualify(prepared.preparedMoves.length, prepared.sfSpread, effectiveMin)) {
        if (i % 3 === 0) {
          await yieldToUI()
        }
        continue
      }

      // Phase 2: launch Maia for position i and overlap SF prefetch for position i+1.
      // Safe invariant: SF(i) has already settled above, so SF(i+1) is the ONLY
      // Stockfish call in flight, and iteration i+1 awaits it before any new SF call.
      const maiaPromise = completePositionWithMaia(
        pos.fen,
        pos.ply,
        prepared,
        config,
        maia,
        isCancelled,
      )

      if (i + 1 < positionsToAnalyze.length && !isCancelled?.()) {
        prefetchedSf = {
          index: i + 1,
          promise: startSfPrefetch(
            positionsToAnalyze[i + 1].fen,
            config,
            stockfish,
            isCancelled,
          ),
        }
      }

      try {
        const disagreement = await maiaPromise
        recordDisagreement(pos, disagreement)
      } catch (error) {
        if (error instanceof WinFinderCancelledError) {
          break
        }
        const errorMessage = error instanceof Error ? error.message : String(error)
        if (errorMessage.includes('cancelled')) {
          if (isCancelled?.()) break
          console.warn(`[WinFinder] Position ${i} cancelled, retrying...`)
          await yieldToUI()
          if (isCancelled?.()) break
          try {
            // Retry Phase 2 only — we already hold `prepared`, so Stockfish
            // is not called concurrently with any in-flight `prefetchedSf`.
            const disagreement = await completePositionWithMaia(
              pos.fen,
              pos.ply,
              prepared,
              config,
              maia,
              isCancelled,
            )
            recordDisagreement(pos, disagreement)
          } catch (retryError) {
            if (retryError instanceof WinFinderCancelledError) break
            console.error(`[WinFinder] Retry failed for position ${i}:`, retryError)
          }
        } else {
          console.error(`[WinFinder] Error analyzing position ${i}:`, error)
        }
      }

      // Yield to UI periodically
      if (i % 3 === 0) {
        await yieldToUI()
      }
    }
  } finally {
    // Drain any outstanding prefetched Stockfish evaluation before returning so
    // Stockfish is guaranteed idle on cancellation or early exit (no orphaned
    // in-flight evaluation and no unhandled rejections).
    if (prefetchedSf !== null) {
      const pending = prefetchedSf
      prefetchedSf = null
      await pending.promise.catch(() => undefined)
    }
  }

  // Sort by disagreement descending (stable sort preserves position order on ties)
  results.sort((a, b) => b.disagreementScore - a.disagreementScore)

  // Limit results
  const limited = results.slice(0, config.maxResults)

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
