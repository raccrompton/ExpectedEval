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

  it('does not start Stockfish while Maia view is selected (lazy init)', () => {
    setHookState({
      result: makeResult(false),
      status: 'complete_maia',
      canEnrichSF: true,
    })
    render(<EWSection fen={FEN} isEngineReady />)
    expect(enrichWithSF).not.toHaveBeenCalled()
  })
})
