/**
 * TEST-ONLY reference: main's Win Finder algorithm (commit 142dd20), copied
 * verbatim apart from imports and `Main`-prefixed names. It deliberately
 * shares no ranking, move generation, pruning or retry code with
 * winFinder.ts, so equivalence tests compare the optimized implementation
 * against main's behaviour instead of against itself. Do not refactor it to
 * reuse winFinder.ts helpers. Only calculateDisagreementScore (a one-line
 * formula unchanged since main), the shared types, and main's treeBuilder
 * helpers are imported.
 */

import { Chess } from 'chessops/chess'
import { parseFen } from 'chessops/fen'
import { makeSquare } from 'chessops/util'
import { SquareSet } from 'chessops/squareSet'
import type { StockfishAdapter, MaiaAdapter } from '../engine/types'
import { applyMove, uciToSan } from './treeBuilder'
import { calculateDisagreementScore, WinFinderCancelledError } from './winFinder'
import type {
  MoveRanking,
  PositionDisagreement,
  PositionInput,
  WinFinderConfig,
  WinFinderProgressCallback,
  WinFinderResult,
} from './winFinder'

export async function mainAnalyzePositionForDisagreement(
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

  // Build move rankings
  const moveRankings: MoveRanking[] = []

  // Collect all moves first to count them
  const allMoves: { uci: string; san: string }[] = []
  const ctx = chess.ctx()
  for (const [from, dests] of chess.allDests(ctx)) {
    const piece = chess.board.get(from)
    const isPawn = piece?.role === 'pawn'
    const backrank = chess.turn === 'white'
      ? SquareSet.fromRank(7)
      : SquareSet.fromRank(0)

    for (const to of dests) {
      const fromStr = makeSquare(from)
      const toStr = makeSquare(to)
      const isPromotion = isPawn && backrank.has(to)
      const movesToProcess = isPromotion
        ? [`${fromStr}${toStr}q`, `${fromStr}${toStr}r`, `${fromStr}${toStr}b`, `${fromStr}${toStr}n`]
        : [`${fromStr}${toStr}`]

      for (const uci of movesToProcess) {
        const san = uciToSan(fen, uci) || uci
        allMoves.push({ uci, san })
      }
    }
  }

  // First pass: build a list of processable moves with their resulting FENs.
  // Moves where applyMove returns null/undefined are skipped entirely.
  const processableMoves: { uci: string; san: string; resultingFen: string; sfWinrate: number }[] = []
  for (const { uci, san } of allMoves) {
    const resultingFen = applyMove(fen, uci)
    if (!resultingFen) continue
    const sfWinrate = sfEval.moveWinrates?.[uci] ?? sfEval.winrate
    processableMoves.push({ uci, san, resultingFen, sfWinrate })
  }

  // Single batched Maia call for all resulting positions.
  checkCancel()
  const maiaResults = await maia.predictBatch(
    processableMoves.map(m => m.resultingFen),
    { eloLevel: config.maiaLevel }
  )
  checkCancel()

  // Build move rankings from the batch results (lockstep with processableMoves).
  for (let i = 0; i < processableMoves.length; i++) {
    const { uci, san, sfWinrate } = processableMoves[i]

    // Flip perspective: Maia returns value from side-to-move's perspective
    // After our move, it's opponent's turn, so we flip
    const playerMaiaWinrate = 1 - maiaResults[i].value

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
export async function mainAnalyzeGameForDisagreements(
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

  for (let i = 0; i < positionsToAnalyze.length; i++) {
    if (isCancelled?.()) break
    const pos = positionsToAnalyze[i]
    onProgress?.(i + 1, positionsToAnalyze.length)

    try {
      const disagreement = await mainAnalyzePositionForDisagreement(
        pos.fen,
        pos.ply,
        stockfish,
        maia,
        config,
        isCancelled,
      )

      if (pos.playedMove) {
        disagreement.playedMove = pos.playedMove
      }
      if (pos.path) {
        disagreement.path = pos.path
      }

      results.push(disagreement)
    } catch (error) {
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
        // Retry once after a brief delay
        await yieldToUI()
        if (isCancelled?.()) break
        try {
          const disagreement = await mainAnalyzePositionForDisagreement(
            pos.fen,
            pos.ply,
            stockfish,
            maia,
            config,
            isCancelled,
          )
          if (pos.playedMove) disagreement.playedMove = pos.playedMove
          if (pos.path) disagreement.path = pos.path
          results.push(disagreement)
        } catch (retryError) {
          if (retryError instanceof WinFinderCancelledError) break
          console.error(`[WinFinder] Retry failed for position ${i}:`, retryError)
        }
      } else {
        console.error(`[WinFinder] Error analyzing position ${i}:`, error)
      }
      // Continue with other positions
    }

    // Yield to UI periodically
    if (i % 3 === 0) {
      await yieldToUI()
    }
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
