/**
 * useWinFinder Hook
 *
 * React hook for Win Finder analysis - identifying positions where
 * Stockfish sees equality but Maia strongly prefers one move.
 *
 * This hook provides:
 * - Manual trigger for analysis (analyze button)
 * - Progress tracking during calculation
 * - Cancellation support
 * - Result state management
 */

import { useState, useCallback, useRef, useEffect } from 'react'
import { useEngines } from '@/contexts'
import { logEngineMemory } from '@/core/engine'
import {
  analyzeGameForDisagreements,
  type WinFinderResult,
  type WinFinderConfig,
  type PositionInput,
  DEFAULT_WIN_FINDER_CONFIG,
} from '@/core/analysis'

/**
 * Win Finder calculation status states.
 */
export type WinFinderStatus = 'idle' | 'analyzing' | 'complete' | 'error'

/**
 * Window augmentation used by the real-browser benchmark harness
 * (scripts/benchmark-winfinder.mjs) to read the raw result of the most
 * recent completed Win Finder analysis. The harness opts in by setting
 * `__expectedEvalBenchmarkMode = true` via an init script.
 */
type WindowWithWinFinderResult = Window & {
  __expectedEvalBenchmarkMode?: boolean
  __lastWinFinderResult?: WinFinderResult
}

/**
 * Publish (or clear) the last Win Finder result on `window` for benchmarking.
 * Only active when the benchmark harness has explicitly opted in, so normal
 * sessions never retain results on `window`. No-op during SSR.
 */
function publishLastWinFinderResult(value: WinFinderResult | undefined): void {
  if (typeof window === 'undefined') return
  const w = window as WindowWithWinFinderResult
  if (w.__expectedEvalBenchmarkMode !== true) return
  w.__lastWinFinderResult = value
}

/** Remove any published benchmark result from `window`. No-op during SSR. */
function clearLastWinFinderResult(): void {
  if (typeof window === 'undefined') return
  delete (window as WindowWithWinFinderResult).__lastWinFinderResult
}

/**
 * Progress information during analysis.
 */
export interface WinFinderProgress {
  current: number
  total: number
}

/**
 * Return type for useWinFinder hook.
 */
export interface UseWinFinderReturn {
  /** Win Finder result (null if not calculated) */
  result: WinFinderResult | null
  /** Current calculation status */
  status: WinFinderStatus
  /** Progress info during calculation */
  progress: WinFinderProgress | null
  /** Error if calculation failed */
  error: Error | null
  /** Trigger analysis for given positions */
  // eslint-disable-next-line no-unused-vars -- parameter names in a function type
  analyze: (positions: PositionInput[], config?: Partial<WinFinderConfig>) => Promise<void>
  /** Reset to idle state */
  reset: () => void
  /** Whether analysis can be triggered (engines ready, not already analyzing) */
  canAnalyze: boolean
}

/**
 * Hook for Win Finder analysis.
 *
 * Provides manual analysis trigger (not auto-triggered like EW).
 * Tracks progress and supports cancellation.
 *
 * @returns Hook state and actions
 *
 * @example
 * function WinFinderPanel({ positions }: { positions: PositionInput[] }) {
 *   const { result, status, progress, analyze, canAnalyze } = useWinFinder()
 *
 *   return (
 *     <div>
 *       <button onClick={() => analyze(positions)} disabled={!canAnalyze}>
 *         {status === 'analyzing' ? 'Analyzing...' : 'Find Hidden Edges'}
 *       </button>
 *       {progress && (
 *         <div>Progress: {progress.current}/{progress.total}</div>
 *       )}
 *       {result && result.positions.map(pos => (
 *         <div key={pos.fen}>Score: {pos.disagreementScore}</div>
 *       ))}
 *     </div>
 *   )
 * }
 */
export function useWinFinder(): UseWinFinderReturn {
  const { stockfish, maia, isInitialized, ensureStockfish } = useEngines()

  const [result, setResult] = useState<WinFinderResult | null>(null)
  const [status, setStatus] = useState<WinFinderStatus>('idle')
  const [progress, setProgress] = useState<WinFinderProgress | null>(null)
  const [error, setError] = useState<Error | null>(null)

  // Monotonic run token incremented on every run start, reset, and unmount so
  // stale/cancelled runs can never overwrite state or block a newer run.
  const runIdRef = useRef(0)
  // Run ID of the currently active analysis, or null when idle/reset/unmounted.
  const activeRunIdRef = useRef<number | null>(null)
  // Track mount state to prevent starting or committing work after unmount.
  const isMountedRef = useRef(true)

  // Cancel any in-flight work and clear any published benchmark result on unmount.
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      runIdRef.current += 1
      activeRunIdRef.current = null
      clearLastWinFinderResult()
    }
  }, [])

  // Stockfish is lazily initialised — the button is enabled once Maia is ready
  // and the user has a game loaded. Clicking Analyze Game will trigger
  // ensureStockfish() which loads SF on demand before the analysis begins.
  const canAnalyze = Boolean(isInitialized && maia?.isReady() && status !== 'analyzing')

  /**
   * Run Win Finder analysis on provided positions.
   *
   * @param positions - Array of positions to analyze
   * @param config - Optional configuration override
   */
  const analyze = useCallback(
    async (positions: PositionInput[], config?: Partial<WinFinderConfig>) => {
      // Ignore calls after unmount or while another run is still active
      if (!isMountedRef.current || activeRunIdRef.current !== null) {
        return
      }

      // Clear any previously published result as soon as a new analysis starts
      publishLastWinFinderResult(undefined)

      // Check Maia readiness (Stockfish is lazily loaded below)
      if (!stockfish || !maia || !isInitialized) {
        setError(new Error('Engines not ready'))
        setStatus('error')
        return
      }

      // Handle empty positions
      if (positions.length === 0) {
        const emptyResult: WinFinderResult = {
          positions: [],
          analyzedPositions: 0,
          calculationTimeMs: 0,
        }
        publishLastWinFinderResult(emptyResult)
        setResult(emptyResult)
        setStatus('complete')
        return
      }

      const runId = ++runIdRef.current
      activeRunIdRef.current = runId
      const isCancelled = () => !isMountedRef.current || runIdRef.current !== runId

      try {
        // Lazily initialise Stockfish before analysis begins. This is the first
        // point we know the user actually wants SF data, so we load it here
        // rather than at app mount to save iOS Safari memory.
        try {
          await ensureStockfish()
        } catch (sfError) {
          if (isCancelled()) {
            return
          }
          const initError = sfError instanceof Error ? sfError : new Error(String(sfError))
          setError(initError)
          setStatus('error')
          console.error('Win Finder: Stockfish failed to initialise:', initError)
          return
        }

        if (isCancelled()) {
          return
        }

        logEngineMemory('winfinder-start')
        setStatus('analyzing')
        setError(null)
        setProgress({ current: 0, total: positions.length })
        setResult(null)

        const fullConfig: WinFinderConfig = {
          ...DEFAULT_WIN_FINDER_CONFIG,
          ...config,
        }

        const onProgress = (current: number, total: number) => {
          if (!isCancelled()) {
            setProgress({ current, total })
          }
        }

        const winFinderResult = await analyzeGameForDisagreements(
          positions,
          fullConfig,
          stockfish,
          maia,
          onProgress,
          isCancelled,
        )

        // Ignore stale results if reset, superseded by a newer run, or unmounted
        if (isCancelled()) {
          return
        }

        publishLastWinFinderResult(winFinderResult)
        setResult(winFinderResult)
        setStatus('complete')
        logEngineMemory('winfinder-end')
      } catch (err) {
        if (isCancelled()) {
          return
        }

        const analysisError = err instanceof Error ? err : new Error(String(err))
        setError(analysisError)
        setStatus('error')
        console.error('Win Finder analysis failed:', analysisError)
      } finally {
        if (activeRunIdRef.current === runId) {
          activeRunIdRef.current = null
        }
      }
    },
    [stockfish, maia, isInitialized, ensureStockfish]
  )

  /**
   * Reset hook state to idle.
   */
  const reset = useCallback(() => {
    runIdRef.current += 1
    activeRunIdRef.current = null
    if (!isMountedRef.current) {
      return
    }
    publishLastWinFinderResult(undefined)
    setResult(null)
    setStatus('idle')
    setProgress(null)
    setError(null)
  }, [])

  return {
    result,
    status,
    progress,
    error,
    analyze,
    reset,
    canAnalyze,
  }
}
