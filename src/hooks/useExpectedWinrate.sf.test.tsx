/**
 * Regression tests for Stockfish enrichment in useExpectedWinrate.
 *
 * - EW enrichment and Win Finder share one Stockfish instance, and a new
 *   evaluate() call cancels the previous one. Neither must cancel the
 *   other's work (that lost enrichment results and Win Finder positions).
 * - A failed enrichment must keep the Maia result and allow a retry.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import type { EWResult, TreeNode } from '@/core/analysis'
import type { StockfishAdapter, StockfishEvaluation } from '@/core/engine'

// ---------------------------------------------------------------------------
// Fake Stockfish with the real engine's cancel semantics: a new evaluate()
// rejects the pending one with "Evaluation cancelled by new request".
// ---------------------------------------------------------------------------

class CancellingStockfish implements StockfishAdapter {
  cancelled = 0
  failNext = 0
  private pendingReject: ((_e: Error) => void) | null = null

  isReady() {
    return true
  }
  async init() {}
  stop() {}
  destroy() {}

  evaluate(): Promise<StockfishEvaluation> {
    if (this.pendingReject) {
      this.cancelled++
      const reject = this.pendingReject
      this.pendingReject = null
      reject(new Error('Evaluation cancelled by new request'))
    }
    if (this.failNext > 0) {
      this.failNext--
      return Promise.reject(new Error('Stockfish crashed'))
    }
    return new Promise((resolve, reject) => {
      this.pendingReject = reject
      setTimeout(() => {
        if (this.pendingReject !== reject) return
        this.pendingReject = null
        resolve({
          depth: 10,
          bestMove: 'e2e4',
          cp: 20,
          winrate: 0.3,
          moveEvaluations: {},
          moveWinrates: {},
        } as StockfishEvaluation)
      }, 5)
    })
  }
}

let stockfish: CancellingStockfish

vi.mock('@/contexts', () => ({
  useEngines: () => ({
    stockfish,
    maia: { predict: vi.fn(), isReady: () => true },
    isInitialized: true,
    isMaiaEvaluating: false,
    ensureStockfish: async () => {},
  }),
}))

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
const AFTER_E4_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'

function makeMaiaResult(): EWResult {
  const leaf: TreeNode = {
    move: 'e7e5',
    san: 'e5',
    fen: AFTER_E4_E5,
    probability: 1,
    cumulativeProbability: 1,
    sfWinrate: null,
    sfCp: null,
    maiaWinrate: 0.6,
    isLeaf: true,
    unexploredMass: 0,
    children: [],
  } as unknown as TreeNode
  const root: TreeNode = {
    move: null,
    san: null,
    fen: AFTER_E4,
    probability: 1,
    cumulativeProbability: 1,
    sfWinrate: null,
    sfCp: null,
    maiaWinrate: 0.6,
    isLeaf: false,
    unexploredMass: 0,
    children: [leaf],
  } as unknown as TreeNode
  return {
    fen: START,
    config: {},
    baseSFWinrate: null,
    baseMaiaWinrate: 0.5,
    calculationTimeMs: 1,
    candidates: [
      {
        move: 'e2e4',
        san: 'e4',
        maiaWinrate: 0.6,
        expectedWinrateMaia: 0.6,
        expectedWinrateSF: null,
        tree: root,
      },
    ],
  } as unknown as EWResult
}

// Win Finder stand-in: evaluates several positions one after another and
// records how many of its evaluations were lost to cancellation.
let winFinderLost = 0

vi.mock('@/core/analysis', async () => {
  const actual = await vi.importActual<typeof import('@/core/analysis')>('@/core/analysis')
  return {
    ...actual,
    calculateMaiaOnlyEW: vi.fn(async () => makeMaiaResult()),
    clearPredictionCache: vi.fn(),
    analyzeGameForDisagreements: vi.fn(
      async (positions: { fen: string }[], _config: unknown, sf: StockfishAdapter) => {
        for (const p of positions) {
          try {
            await sf.evaluate(p.fen)
          } catch {
            winFinderLost++
          }
        }
        return { positions: [], analyzedPositions: positions.length, calculationTimeMs: 0 }
      },
    ),
  }
})

import { useExpectedWinrate } from './useExpectedWinrate'
import { useWinFinder } from './useWinFinder'

const WF_POSITIONS = Array.from({ length: 6 }, (_, i) => ({ fen: START, ply: i }))

function renderBoth() {
  return renderHook(() => ({ ew: useExpectedWinrate(START), wf: useWinFinder() }))
}

async function runMaia(result: ReturnType<typeof renderBoth>['result']) {
  await act(async () => {
    await result.current.ew.calculate()
  })
  expect(result.current.ew.status).toBe('complete_maia')
}

describe('useExpectedWinrate — shared Stockfish with Win Finder', () => {
  beforeEach(() => {
    stockfish = new CancellingStockfish()
    winFinderLost = 0
  })

  it('enrichment started during Win Finder does not cancel either side', async () => {
    const { result } = renderBoth()
    await runMaia(result)

    let wfDone!: Promise<void>
    act(() => {
      wfDone = result.current.wf.analyze(WF_POSITIONS as never)
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 7))
    })
    let enrichDone!: Promise<void>
    act(() => {
      enrichDone = result.current.ew.enrichWithSF()
    })
    await act(async () => {
      await Promise.all([wfDone, enrichDone])
    })

    await waitFor(() => expect(result.current.ew.status).toBe('complete'))
    expect(result.current.wf.status).toBe('complete')
    expect(winFinderLost).toBe(0)
    expect(stockfish.cancelled).toBe(0)
    expect(result.current.ew.result?.candidates[0].expectedWinrateSF).not.toBeNull()
  })

  it('Win Finder started during enrichment does not cancel either side', async () => {
    const { result } = renderBoth()
    await runMaia(result)

    let enrichDone!: Promise<void>
    act(() => {
      enrichDone = result.current.ew.enrichWithSF()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2))
    })
    let wfDone!: Promise<void>
    act(() => {
      wfDone = result.current.wf.analyze(WF_POSITIONS as never)
    })
    await act(async () => {
      await Promise.all([wfDone, enrichDone])
    })

    await waitFor(() => expect(result.current.ew.status).toBe('complete'))
    expect(result.current.wf.status).toBe('complete')
    expect(winFinderLost).toBe(0)
    expect(stockfish.cancelled).toBe(0)
  })
})

describe('useExpectedWinrate — enrichment failure', () => {
  beforeEach(() => {
    stockfish = new CancellingStockfish()
  })

  it('keeps the Maia result, reports the SF error, and can retry', async () => {
    const { result } = renderBoth()
    await runMaia(result)
    const maiaResult = result.current.ew.result

    stockfish.failNext = 1
    await act(async () => {
      await result.current.ew.enrichWithSF()
    })

    // Maia result is kept and SF can be retried
    expect(result.current.ew.status).toBe('complete_maia')
    expect(result.current.ew.result).toBe(maiaResult)
    expect(result.current.ew.sfError?.message).toContain('Stockfish crashed')
    expect(result.current.ew.error).toBeNull()
    // The Maia-only result is not partially filled with SF values
    expect(maiaResult?.candidates[0].tree.children[0].sfWinrate).toBeNull()

    await act(async () => {
      await result.current.ew.enrichWithSF()
    })
    expect(result.current.ew.status).toBe('complete')
    expect(result.current.ew.sfError).toBeNull()
    expect(result.current.ew.hasSFResults).toBe(true)
  })
})
