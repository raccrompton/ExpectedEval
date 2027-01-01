/**
 * Engine Types - Interfaces for Chess Engine Adapters
 *
 * This file defines the interfaces that all engine implementations must follow.
 * By using interfaces, we can:
 * 1. Easily mock engines for testing
 * 2. Swap engine implementations without changing calling code
 * 3. Run unit tests without loading heavy WASM/ONNX files
 *
 * Both Stockfish and Maia implement these interfaces, allowing
 * the Expected Winrate algorithm to work with either or mock versions.
 *
 * ============================================================================
 * PERSPECTIVE CONVENTIONS (IMPORTANT!)
 * ============================================================================
 *
 * Different evaluation fields use different perspectives:
 *
 * | Field              | Perspective      | Example: White winning, Black to move |
 * |--------------------|------------------|---------------------------------------|
 * | cp                 | WHITE's          | +150 (positive = White better)        |
 * | moveEvaluations    | WHITE's          | { "d6": +150, "Nc6": +148 }           |
 * | winrate            | SIDE-TO-MOVE's   | 0.25 (25% = Black's chance of winning)|
 * | wdl                | SIDE-TO-MOVE's   | { win: 5, draw: 40, loss: 55 }        |
 * | moveWinrates       | SIDE-TO-MOVE's   | { "d6": 0.25, "Nc6": 0.26 }           |
 * | Maia value         | SIDE-TO-MOVE's   | 0.25 (25% = Black's chance of winning)|
 *
 * WHY THE DIFFERENCE?
 * - cp in White's perspective matches standard chess UI convention (+0.50 = White better)
 * - winrate/WDL in side-to-move perspective is more useful for "best move for me" logic
 *
 * The perspective.test.ts file empirically verifies these conventions.
 */

// ============================================================================
// STOCKFISH TYPES
// ============================================================================

/**
 * Stockfish evaluation result for a position.
 *
 * Contains the engine's analysis: best moves, centipawn score,
 * and win probability (converted from centipawns).
 */
export interface StockfishEvaluation {
  /**
   * Search depth reached by the engine.
   * Higher depth = more accurate but slower.
   */
  depth: number

  /**
   * The best move according to Stockfish (UCI format, e.g., "e2e4").
   */
  bestMove: string

  /**
   * Centipawn evaluation from WHITE's perspective.
   * Positive = White is better, Negative = Black is better.
   * 100 cp ≈ 1 pawn advantage.
   *
   * PERSPECTIVE: Always from White's view, regardless of whose turn it is.
   * Example: After 1.e4 e5 2.Nf3, cp=+39 means White is slightly better.
   */
  cp: number

  /**
   * Win probability from the SIDE-TO-MOVE's perspective (0.0 to 1.0).
   * Derived from native WDL: (win + draw/2) / 1000.
   *
   * PERSPECTIVE: From the current player's view.
   * Example: After 1.e4 e5 2.Nf3 (Black to move), winrate=0.45 means
   * Black has 45% chance of winning (Black is slightly worse).
   */
  winrate: number

  /**
   * Native Win/Draw/Loss percentages from Stockfish (0-100 scale).
   * More accurate than calculated winrate as it accounts for position complexity.
   *
   * PERSPECTIVE: From the SIDE-TO-MOVE's view.
   * win = side-to-move's winning chances, loss = side-to-move's losing chances.
   */
  wdl?: {
    win: number
    draw: number
    loss: number
  }

  /**
   * Evaluation for each legal move (UCI format → centipawns).
   * Useful for filtering candidate moves.
   *
   * PERSPECTIVE: From WHITE's view (same as `cp`).
   */
  moveEvaluations?: Record<string, number>

  /**
   * Win probability for each legal move (UCI format → probability).
   * Useful for comparing move quality.
   *
   * PERSPECTIVE: From SIDE-TO-MOVE's view (same as `winrate`).
   */
  moveWinrates?: Record<string, number>

  /**
   * Whether this is a mate score (not centipawns).
   * Invariant: if true, `mateIn` is guaranteed to be defined.
   */
  isMate: boolean

  /**
   * Moves until mate (positive = mating, negative = being mated).
   * Only valid when `isMate` is true.
   */
  mateIn?: number
}

/**
 * Configuration options for Stockfish analysis.
 */
export interface StockfishConfig {
  /**
   * Search depth (higher = more accurate but slower).
   * Typical values: 12-20.
   */
  depth: number

  /**
   * Number of best lines to calculate (MultiPV).
   * Set higher to get evaluations for multiple moves.
   */
  multiPv?: number

  /**
   * Time limit in milliseconds.
   * The engine will stop when this time is reached.
   */
  timeLimit?: number

  /**
   * Number of threads to use.
   * More threads = faster, but depends on available cores.
   */
  threads?: number

  /**
   * Hash table size in MB.
   * Larger = better for long analysis.
   */
  hash?: number
}

// ============================================================================
// MAIA TYPES
// ============================================================================

/**
 * Maia prediction result for a position.
 *
 * Contains move probabilities (what humans likely play) and
 * win probability (how likely the current player wins).
 */
export interface MaiaEvaluation {
  /**
   * Move probabilities (UCI format → probability 0.0 to 1.0).
   * Represents how likely a human at this ELO would play each move.
   *
   * Example: { "e2e4": 0.35, "d2d4": 0.28, "g1f3": 0.15, ... }
   */
  policy: Record<string, number>

  /**
   * Win probability from the side to move's perspective (0.0 to 1.0).
   * Based on Maia's neural network value head.
   */
  value: number

  /**
   * The ELO level used for this prediction.
   * Different ELO levels predict different move preferences.
   */
  eloLevel: number
}

/**
 * Configuration options for Maia analysis.
 */
export interface MaiaConfig {
  /**
   * ELO level for predictions (1100-1900 in steps of 100).
   * Higher ELO = more accurate play, lower = more human-like mistakes.
   */
  eloLevel: number
}

// ============================================================================
// ENGINE ADAPTER INTERFACES
// ============================================================================

/**
 * Adapter interface for Stockfish engine.
 *
 * Implementations must provide position evaluation and lifecycle management.
 * The actual implementation uses WebAssembly, but mocks can be synchronous.
 */
export interface StockfishAdapter {
  /**
   * Check if the engine is ready to receive commands.
   */
  isReady(): boolean

  /**
   * Initialize the engine. Must be called before use.
   * This may download/load WASM files.
   */
  init(): Promise<void>

  /**
   * Evaluate a position given by FEN string.
   *
   * @param fen - Position in FEN notation
   * @param config - Analysis configuration
   * @returns Evaluation results
   */
  evaluate(_fen: string, _config?: Partial<StockfishConfig>): Promise<StockfishEvaluation>

  /**
   * Stop any ongoing analysis.
   * Useful for cancelling when user navigates away.
   */
  stop(): void

  /**
   * Clean up resources. Call when done with the engine.
   */
  destroy(): void
}

/**
 * Adapter interface for Maia engine.
 *
 * Implementations must provide move probability predictions.
 * The actual implementation uses ONNX Runtime, but mocks can be synchronous.
 */
export interface MaiaAdapter {
  /**
   * Check if the engine is ready to receive commands.
   */
  isReady(): boolean

  /**
   * Initialize the engine. Must be called before use.
   * This may download/load ONNX model files.
   */
  init(): Promise<void>

  /**
   * Predict move probabilities for a position.
   *
   * @param fen - Position in FEN notation
   * @param config - Prediction configuration
   * @returns Move probabilities and value
   */
  predict(_fen: string, _config?: Partial<MaiaConfig>): Promise<MaiaEvaluation>

  /**
   * Predict multiple positions in one batched inference call.
   * Far fewer worker round-trips than calling predict() per position.
   * @returns evaluations in the same order as the input fens
   */
  predictBatch(_fens: string[], _config?: Partial<MaiaConfig>): Promise<MaiaEvaluation[]>

  /**
   * Predict ONLY win probabilities (value head) for multiple positions in a
   * batched inference call, skipping policy head execution, transfer, and
   * decoding. Optional — callers fall back to `predictBatch` when absent.
   *
   * @returns side-to-move win probabilities (0.0 to 1.0) in the same order as input fens
   */
  predictValuesBatch?(_fens: string[], _config?: Partial<MaiaConfig>): Promise<number[]>

  /**
   * Clean up resources. Call when done with the engine.
   */
  destroy(): void
}

// ============================================================================
// UTILITY TYPES
// ============================================================================

/**
 * Engine loading status for UI feedback.
 */
export type EngineStatus =
  | 'not_initialized'  // Engine hasn't been initialized yet
  | 'loading'          // Engine is loading (downloading files, initializing)
  | 'ready'            // Engine is ready to receive commands
  | 'error'            // Engine failed to load
  | 'analyzing'        // Engine is currently analyzing

/**
 * Information about engine loading progress.
 */
export interface EngineLoadingProgress {
  status: EngineStatus
  progress: number     // 0-100
  message: string      // Human-readable status message
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Convert centipawn evaluation to win probability.
 *
 * Uses the standard formula: winrate = 1 / (1 + 10^(-cp/400))
 * This is the same formula used by Lichess and Chess.com.
 *
 * @param cp - Centipawn evaluation
 * @returns Win probability (0.0 to 1.0)
 */
export function cpToWinrate(cp: number): number {
  // Handle mate scores
  if (cp >= 10000) return 1.0
  if (cp <= -10000) return 0.0

  // Standard logistic function
  return 1 / (1 + Math.pow(10, -cp / 400))
}

/**
 * Convert win probability to centipawns.
 *
 * Inverse of cpToWinrate.
 *
 * @param winrate - Win probability (0.0 to 1.0)
 * @returns Centipawn evaluation (clamped to reasonable range)
 */
export function winrateToCp(winrate: number): number {
  // Handle edge cases
  if (winrate >= 0.999) return 10000
  if (winrate <= 0.001) return -10000

  // Inverse logistic function
  return -400 * Math.log10((1 - winrate) / winrate)
}
