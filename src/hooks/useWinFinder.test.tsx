/**
 * Regression tests for useWinFinder hook.
 *
 * Covers:
 * - Re-running analysis after reset()/Clear (stale shouldCancelRef bug)
 * - Cancelling an in-flight analysis during ensureStockfish() or analysis
 * - Immediate Analyze after reset()/Clear before the cancelled run settles
 * - Unmount cancellation during ensureStockfish() or mid-analysis
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { PositionInput, WinFinderResult } from '@/core/analysis'

type WindowWithBenchmark = Window & {
  __expectedEvalBenchmarkMode?: boolean
  __lastWinFinderResult?: WinFinderResult
}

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
    const w = window as WindowWithBenchmark
    delete w.__expectedEvalBenchmarkMode
    delete w.__lastWinFinderResult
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

  it('starts a new analysis immediately after reset() before the cancelled mid-analysis run settles', async () => {
    let resolveFirst: ((_value: WinFinderResult) => void) | null = null
    let firstOnProgress: ((_current: number, _total: number) => void) | undefined
    let firstIsCancelled: (() => boolean) | undefined

    let resolveSecond: ((_value: WinFinderResult) => void) | null = null
    let secondOnProgress: ((_current: number, _total: number) => void) | undefined
    let secondIsCancelled: (() => boolean) | undefined

    mockAnalyzeGameForDisagreements
      .mockImplementationOnce(
        (
          _positions: PositionInput[],
          _config: unknown,
          _sf: unknown,
          _maia: unknown,
          onProgress?: (_current: number, _total: number) => void,
          isCancelled?: () => boolean,
        ) => {
          firstOnProgress = onProgress
          firstIsCancelled = isCancelled
          return new Promise<WinFinderResult>((resolve) => {
            resolveFirst = resolve
          })
        },
      )
      .mockImplementationOnce(
        (
          _positions: PositionInput[],
          _config: unknown,
          _sf: unknown,
          _maia: unknown,
          onProgress?: (_current: number, _total: number) => void,
          isCancelled?: () => boolean,
        ) => {
          secondOnProgress = onProgress
          secondIsCancelled = isCancelled
          return new Promise<WinFinderResult>((resolve) => {
            resolveSecond = resolve
          })
        },
      )

    const { result } = renderHook(() => useWinFinder())

    // 1. Start first run and wait until it enters analyzeGameForDisagreements
    let firstRun: Promise<void> | undefined
    await act(async () => {
      firstRun = result.current.analyze(SAMPLE_POSITIONS)
      await Promise.resolve()
    })

    expect(result.current.status).toBe('analyzing')
    expect(firstIsCancelled?.()).toBe(false)

    // 2. Click Clear (reset) while first run is still in-flight
    act(() => {
      result.current.reset()
    })

    expect(result.current.status).toBe('idle')
    expect(result.current.canAnalyze).toBe(true)
    expect(firstIsCancelled?.()).toBe(true)

    // 3. Immediately click Analyze BEFORE the cancelled first run settles
    let secondRun: Promise<void> | undefined
    await act(async () => {
      secondRun = result.current.analyze(SAMPLE_POSITIONS)
      await Promise.resolve()
    })

    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe('analyzing')
    expect(secondIsCancelled?.()).toBe(false)
    // Starting the second run must not un-cancel the first run
    expect(firstIsCancelled?.()).toBe(true)

    // Stale progress from run 1 must not clobber run 2's progress
    act(() => {
      secondOnProgress?.(1, 3)
      firstOnProgress?.(99, 99)
    })
    expect(result.current.progress).toEqual({ current: 1, total: 3 })

    // 4. First run settles while second run is still active — must not overwrite state
    //    or clear the active-run guard for run 2
    await act(async () => {
      resolveFirst?.(makeResult(1, 999))
      await firstRun
    })

    expect(result.current.status).toBe('analyzing')
    expect(result.current.result).toBeNull()

    // Duplicate analyze() while run 2 is still in-flight must still be ignored
    await act(async () => {
      await result.current.analyze(SAMPLE_POSITIONS)
    })
    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(2)

    // 5. Second run finishes and publishes its result
    const secondResult = makeResult(1, 77)
    await act(async () => {
      resolveSecond?.(secondResult)
      await secondRun
    })

    expect(result.current.status).toBe('complete')
    expect(result.current.result).toEqual(secondResult)
  })

  it('starts a new analysis immediately after reset() during pending ensureStockfish() before the first init settles', async () => {
    let resolveFirstStockfish: (() => void) | null = null
    mockEnsureStockfish
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstStockfish = resolve
          }),
      )
      .mockResolvedValueOnce(undefined)

    const secondResult = makeResult(1, 64)
    mockAnalyzeGameForDisagreements.mockResolvedValueOnce(secondResult)

    const { result } = renderHook(() => useWinFinder())

    // 1. Start first run while ensureStockfish() is pending
    let firstRun: Promise<void> | undefined
    act(() => {
      firstRun = result.current.analyze(SAMPLE_POSITIONS)
    })

    // 2. Click Clear (reset) while ensureStockfish() is still pending
    act(() => {
      result.current.reset()
    })
    expect(result.current.status).toBe('idle')
    expect(result.current.canAnalyze).toBe(true)

    // 3. Immediately click Analyze before the first ensureStockfish() settles
    await act(async () => {
      await result.current.analyze(SAMPLE_POSITIONS)
    })

    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('complete')
    expect(result.current.result).toEqual(secondResult)

    // 4. First run's ensureStockfish() finally resolves — must remain cancelled
    //    and must not launch another analysis or overwrite the completed result
    await act(async () => {
      resolveFirstStockfish?.()
      await firstRun
    })

    expect(mockAnalyzeGameForDisagreements).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('complete')
    expect(result.current.result).toEqual(secondResult)
  })

  it('cancels pending ensureStockfish() on unmount so analysis does not start afterward', async () => {
    let resolveStockfish: (() => void) | null = null
    mockEnsureStockfish.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStockfish = resolve
        }),
    )

    const { result, unmount } = renderHook(() => useWinFinder())

    let firstRun: Promise<void> | undefined
    act(() => {
      firstRun = result.current.analyze(SAMPLE_POSITIONS)
    })

    // Unmount while Stockfish init is still pending
    unmount()

    await act(async () => {
      resolveStockfish?.()
      await firstRun
    })

    expect(mockAnalyzeGameForDisagreements).not.toHaveBeenCalled()
  })

  it('cancels mid-analysis run on unmount and prevents overwriting a newer instance benchmark result', async () => {
    const w = window as WindowWithBenchmark
    w.__expectedEvalBenchmarkMode = true

    let resolveFirst: ((_value: WinFinderResult) => void) | null = null
    let firstIsCancelled: (() => boolean) | undefined

    mockAnalyzeGameForDisagreements.mockImplementationOnce(
      (
        _positions: PositionInput[],
        _config: unknown,
        _sf: unknown,
        _maia: unknown,
        _onProgress: unknown,
        isCancelled?: () => boolean,
      ) => {
        firstIsCancelled = isCancelled
        return new Promise<WinFinderResult>((resolve) => {
          resolveFirst = resolve
        })
      },
    )

    const secondResult = makeResult(1, 88)
    mockAnalyzeGameForDisagreements.mockResolvedValueOnce(secondResult)

    // 1. Mount first instance and enter analyzeGameForDisagreements
    const firstInstance = renderHook(() => useWinFinder())
    let firstRun: Promise<void> | undefined
    await act(async () => {
      firstRun = firstInstance.result.current.analyze(SAMPLE_POSITIONS)
      await Promise.resolve()
    })

    expect(firstInstance.result.current.status).toBe('analyzing')
    expect(firstIsCancelled?.()).toBe(false)

    // 2. Unmount first instance mid-analysis — its run must be marked cancelled
    firstInstance.unmount()
    expect(firstIsCancelled?.()).toBe(true)

    // 3. Mount a newer instance and complete an analysis, publishing its benchmark result
    const secondInstance = renderHook(() => useWinFinder())
    await act(async () => {
      await secondInstance.result.current.analyze(SAMPLE_POSITIONS)
    })

    expect(secondInstance.result.current.status).toBe('complete')
    expect(w.__lastWinFinderResult).toEqual(secondResult)

    // 4. First (unmounted) run finally settles — must NOT overwrite the newer instance's benchmark result
    await act(async () => {
      resolveFirst?.(makeResult(1, 999))
      await firstRun
    })

    expect(w.__lastWinFinderResult).toEqual(secondResult)

    secondInstance.unmount()
  })
})
