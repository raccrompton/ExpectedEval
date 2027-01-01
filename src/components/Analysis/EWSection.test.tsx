/**
 * Regression tests for EWSection's Stockfish/Maia eval-source toggle.
 *
 * Bug: the UI never called enrichWithSF(), so choosing "SF" could not start
 * Stockfish analysis, and the SF view silently fell back to Maia numbers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import type { EWResult, TreeNode } from '@/core/analysis'
import type { UseExpectedWinrateReturn } from '@/hooks'
import { enrichWithStockfish } from '@/core/analysis'
import type { StockfishAdapter, StockfishEvaluation } from '@/core/engine'

const MAIA_EW = 0.612 // renders as "61.2%"
const SF_EW = 0.437 // renders as "43.7%"

function makeLeaf(sfWinrate: number | null): TreeNode {
  return {
    fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
    move: 'e7e5',
    san: 'e5',
    probability: 1,
    cumulativeProbability: 1,
    depth: 1,
    sfWinrate,
    sfCp: null,
    maiaWinrate: MAIA_EW,
    isLeaf: true,
    unexploredMass: 0,
    exploredProbability: 0,
    children: [],
  } as unknown as TreeNode
}

function makeResult(withSF: boolean): EWResult {
  const root = {
    fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
    move: '',
    san: '',
    probability: 1,
    cumulativeProbability: 1,
    depth: 0,
    sfWinrate: withSF ? SF_EW : null,
    sfCp: null,
    maiaWinrate: MAIA_EW,
    isLeaf: false,
    unexploredMass: 0,
    exploredProbability: 1,
    children: [makeLeaf(withSF ? SF_EW : null)],
  } as unknown as TreeNode

  return {
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    baseSFWinrate: withSF ? 0.5 : null,
    baseMaiaWinrate: 0.5,
    calculationTimeMs: 10,
    candidates: [
      {
        move: 'e2e4',
        san: 'e4',
        maiaWinrate: MAIA_EW,
        expectedWinrateMaia: MAIA_EW,
        expectedWinrateSF: withSF ? SF_EW : null,
        tree: root,
      },
    ],
  } as unknown as EWResult
}

let hookState: UseExpectedWinrateReturn
const enrichWithSF = vi.fn(async () => {})

function setHookState(partial: Partial<UseExpectedWinrateReturn>) {
  hookState = {
    result: null,
    status: 'idle',
    progress: null,
    error: null,
    sfError: null,
    config: {} as UseExpectedWinrateReturn['config'],
    calculate: vi.fn(async () => {}),
    enrichWithSF,
    updateConfig: vi.fn(),
    reset: vi.fn(),
    hasSFResults: false,
    canEnrichSF: false,
    canCalculate: true,
    ...partial,
  }
}

vi.mock('@/hooks', () => ({
  useExpectedWinrate: () => hookState,
}))

vi.mock('@/contexts', () => ({
  useSettingsContext: () => ({
    settings: {
      probabilityThreshold: 0.01,
      winrateLossThreshold: 0.05,
      maiaLevel: 1500,
      stockfishDepth: 12,
    },
    updateSetting: vi.fn(),
  }),
}))

import { EWSection } from './EWSection'

const FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

describe('EWSection — Stockfish eval source', () => {
  beforeEach(() => {
    enrichWithSF.mockClear()
  })

  it('selecting SF triggers Stockfish enrichment and never shows Maia values as SF', () => {
    setHookState({
      result: makeResult(false),
      status: 'complete_maia',
      canEnrichSF: true,
    })
    const { rerender } = render(<EWSection fen={FEN} isEngineReady />)

    // Maia view shows the Maia EW.
    expect(screen.getByTestId('ew-candidate-0')).toHaveTextContent('EW: 61.2%')

    fireEvent.click(screen.getByTestId('eval-source-sf').querySelector('input')!)

    // Stockfish analysis is started on demand.
    expect(enrichWithSF).toHaveBeenCalledTimes(1)

    // While SF runs: progress is shown, and no Maia number sits under the SF view.
    setHookState({
      result: makeResult(false),
      status: 'enriching_sf',
      progress: { phase: 'enriching_sf', progress: 30, message: 'Evaluating 3/10 positions' },
    })
    rerender(<EWSection fen={FEN} isEngineReady />)

    expect(screen.getByTestId('ew-status')).toHaveTextContent('3/10')
    expect(screen.getByTestId('ew-candidate-0')).not.toHaveTextContent('EW: 61.2%')
    expect(screen.getByTestId('ew-table')).not.toHaveTextContent('61.2%')

    // Once SF is done, the SF numbers are shown.
    setHookState({
      result: makeResult(true),
      status: 'complete',
      hasSFResults: true,
    })
    rerender(<EWSection fen={FEN} isEngineReady />)

    expect(screen.getByTestId('ew-candidate-0')).toHaveTextContent('EW: 43.7%')
    expect(screen.getByTestId('ew-table')).toHaveTextContent('43.7%')
    expect(screen.getByTestId('ew-table')).not.toHaveTextContent('61.2%')
    expect(enrichWithSF).toHaveBeenCalledTimes(1)
  })

  it('does not run Stockfish enrichment while the Maia view is selected', () => {
    // Note: this is about EW enrichment only. Stockfish itself is already
    // loaded by the automatic position evaluation on the page.
    setHookState({
      result: makeResult(false),
      status: 'complete_maia',
      canEnrichSF: true,
    })
    render(<EWSection fen={FEN} isEngineReady />)
    expect(enrichWithSF).not.toHaveBeenCalled()
  })

  it('table shows SF values after real enrichment of the same candidate', async () => {
    // Use the real enrichWithStockfish() so the result has the same shape as
    // production (the candidate stays selected across enrichment).
    const maiaResult = makeResult(false)
    setHookState({ result: maiaResult, status: 'complete_maia', canEnrichSF: true })
    const { rerender } = render(<EWSection fen={FEN} isEngineReady />)
    fireEvent.click(screen.getByTestId('eval-source-sf').querySelector('input')!)
    expect(screen.getByTestId('ew-table')).toHaveTextContent('—')

    const sf: StockfishAdapter = {
      isReady: () => true,
      init: async () => {},
      stop: () => {},
      destroy: () => {},
      evaluate: async () =>
        ({ depth: 10, bestMove: '', cp: 0, winrate: 0.3 }) as StockfishEvaluation,
    }
    const enriched = await enrichWithStockfish(maiaResult, sf)
    setHookState({ result: enriched, status: 'complete', hasSFResults: true })
    rerender(<EWSection fen={FEN} isEngineReady />)

    const lineEW = screen.getByTestId('ew-table').querySelector('[data-testid^="ew-line-ew-"]')!
    expect(lineEW).toHaveTextContent('30.0%')
    expect(lineEW).not.toHaveTextContent('—')
  })

  it('after an SF failure keeps Maia results and the selector, and offers a retry', () => {
    setHookState({
      result: makeResult(false),
      status: 'complete_maia',
      canEnrichSF: true,
      sfError: new Error('Stockfish crashed'),
    })
    render(<EWSection fen={FEN} isEngineReady />)

    // Maia results still visible
    expect(screen.getByTestId('ew-candidate-0')).toHaveTextContent('EW: 61.2%')

    // Selector still usable; switching to SF does not auto-retry in a loop
    fireEvent.click(screen.getByTestId('eval-source-sf').querySelector('input')!)
    expect(enrichWithSF).not.toHaveBeenCalled()
    expect(screen.getByTestId('ew-sf-error')).toHaveTextContent('Stockfish crashed')
    expect(screen.getByTestId('ew-candidate-0')).toHaveTextContent('EW: —')
    expect(screen.getByTestId('ew-candidate-0')).not.toHaveTextContent('EW: 61.2%')
    expect(screen.getByTestId('ew-table')).not.toHaveTextContent('61.2%')

    // Explicit retry
    fireEvent.click(screen.getByTestId('ew-sf-retry'))
    expect(enrichWithSF).toHaveBeenCalledTimes(1)

    // Back to Maia
    fireEvent.click(screen.getByTestId('eval-source-maia').querySelector('input')!)
    expect(screen.getByTestId('ew-candidate-0')).toHaveTextContent('EW: 61.2%')
  })

  it('announces progress to screen readers', () => {
    setHookState({
      result: makeResult(false),
      status: 'enriching_sf',
      progress: { phase: 'enriching_sf', progress: 30, message: 'Evaluating 3/10 positions' },
    })
    render(<EWSection fen={FEN} isEngineReady />)
    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('3/10')
  })
})
