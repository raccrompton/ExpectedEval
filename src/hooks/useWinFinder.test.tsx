/**
 * Regression tests for useWinFinder hook.
 *
 * Covers:
 * - Re-running analysis after reset()/Clear (stale shouldCancelRef bug)
 * - Cancelling an in-flight analysis during ensureStockfish() or analysis
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { PositionInput, WinFinderResult } from '@/core/analysis'

const mockEnsureStockfish = vi.fn<() => Promise<void>>()
const mockStockfish = { isReady: () => true }
const mockMaia = { isReady: () => true }

vi.mock('@/contexts', () => ({
  useEngines: () => ({
    stockfish: mockStockfish,
    maia: mockMaia,
    isInitialized: true,
    ensureStockfish: mockEnsureStockfish,
  }),
}))

vi.mock('@/core/engine', async () => {
  const actual = await vi.importActual<typeof import('@/core/engine')>(
    '@/core/engine',
  )
  return {
    ...actual,
    logEngineMemory: vi.fn(),
  }
})

const mockAnalyzeGameForDisagreements = vi.fn()

vi.mock('@/core/analysis', async () => {
  const actual = await vi.importActual<typeof import('@/core/analysis')>(
    '@/core/analysis',
  )
  return {
    ...actual,
    analyzeGameForDisagreements: (...args: unknown[]) =>
      mockAnalyzeGameForDisagreements(...args),
  }
})

import { useWinFinder } from './useWinFinder'

const SAMPLE_POSITIONS: PositionInput[] = [
  {
    fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
    ply: 21,
    path: [0],
    playedMove: 'e4',
  },
]

function makeResult(analyzedPositions = 1, calculationTimeMs = 42): WinFinderResult {
  return {
    positions: [],
    analyzedPositions,
    calculationTimeMs,
  }
}

describe('useWinFinder', () => {
  beforeEach(() => {
    mockEnsureStockfish.mockReset()
    mockEnsureStockfish.mockResolvedValue(undefined)
    mockAnalyzeGameForDisagreements.mockReset()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('runs and completes a second analysis after reset() / Clear', async () => {
    const firstResult = makeResult(1, 10)
    const secondResult = makeResult(1, 25)

    mockAnalyzeGameForDisagreements
      .mockResolvedValueOnce(firstResult)
      .mockResolvedValueOnce(secondResult)

    const { result } = renderHook(() => useWinFinder())

    // 1. First analysis completes
    await act(async () => {
      await result.current.analyze(SAMPLE_POSITIONS)
    })

    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('complete')
    expect(result.current.result).toEqual(firstResult)

    // 2. User clicks Clear (calls reset)
    act(() => {
      result.current.reset()
    })

    expect(result.current.status).toBe('idle')
    expect(result.current.result).toBeNull()
    expect(result.current.progress).toBeNull()
    expect(result.current.error).toBeNull()

    // 3. User clicks Analyze again — must actually run and complete
    await act(async () => {
      await result.current.analyze(SAMPLE_POSITIONS)
    })

    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe('complete')
    expect(result.current.result).toEqual(secondResult)
  })

  it('cancels an in-flight analysis when reset() is called during ensureStockfish(), then allows a new analysis', async () => {
    let resolveStockfish: (() => void) | null = null
    mockEnsureStockfish.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStockfish = resolve
        }),
    )

    const secondResult = makeResult(1, 30)
    mockAnalyzeGameForDisagreements.mockResolvedValueOnce(secondResult)

    const { result } = renderHook(() => useWinFinder())

    // Start analysis while Stockfish init is pending
    let firstRun: Promise<void> | undefined
    act(() => {
      firstRun = result.current.analyze(SAMPLE_POSITIONS)
    })

    // User resets before Stockfish finishes initialising
    act(() => {
      result.current.reset()
    })

    // Resolve Stockfish init for the cancelled run
    await act(async () => {
      resolveStockfish?.()
      await firstRun
    })

    expect(mockAnalyzeGameForDisagreements).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
    expect(result.current.result).toBeNull()

    // A subsequent analysis must run and complete normally
    await act(async () => {
      await result.current.analyze(SAMPLE_POSITIONS)
    })

    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('complete')
    expect(result.current.result).toEqual(secondResult)
  })

  it('cancels an in-flight analysis when reset() is called mid-analysis, then allows a new analysis', async () => {
    let resolveFirstAnalysis: ((_value: WinFinderResult) => void) | null = null
    let capturedIsCancelled: (() => boolean) | undefined

    mockAnalyzeGameForDisagreements.mockImplementationOnce(
      (
        _positions: PositionInput[],
        _config: unknown,
        _sf: unknown,
        _maia: unknown,
        _onProgress: unknown,
        isCancelled?: () => boolean,
      ) => {
        capturedIsCancelled = isCancelled
        return new Promise<WinFinderResult>((resolve) => {
          resolveFirstAnalysis = resolve
        })
      },
    )

    const secondResult = makeResult(1, 55)
    mockAnalyzeGameForDisagreements.mockResolvedValueOnce(secondResult)

    const { result } = renderHook(() => useWinFinder())

    // Start first analysis and wait until it enters analyzeGameForDisagreements
    let firstRun: Promise<void> | undefined
    await act(async () => {
      firstRun = result.current.analyze(SAMPLE_POSITIONS)
      await Promise.resolve()
    })

    expect(result.current.status).toBe('analyzing')
    expect(capturedIsCancelled?.()).toBe(false)

    // Cancel mid-flight via reset()
    act(() => {
      result.current.reset()
    })

    expect(capturedIsCancelled?.()).toBe(true)
    expect(result.current.status).toBe('idle')
    expect(result.current.result).toBeNull()

    // Finish the cancelled promise — stale result must be discarded
    await act(async () => {
      resolveFirstAnalysis?.(makeResult(1, 999))
      await firstRun
    })

    expect(result.current.status).toBe('idle')
    expect(result.current.result).toBeNull()

    // Subsequent analysis must run and complete normally
    await act(async () => {
      await result.current.analyze(SAMPLE_POSITIONS)
    })

    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe('complete')
    expect(result.current.result).toEqual(secondResult)
  })
})
