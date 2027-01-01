/**
 * Stockfish job queue.
 *
 * Stockfish can run one evaluation at a time: calling evaluate() cancels the
 * evaluation in progress. Long jobs that make many evaluate() calls (EW
 * Stockfish enrichment, Win Finder) use this queue so they run one after
 * another on the same engine instead of cancelling each other.
 *
 * Jobs run in the order they were queued. A failed job does not block the
 * jobs after it.
 */

import type { StockfishAdapter } from './types'

interface QueueState {
  /** Settles when the last queued job has finished */
  tail: Promise<void>
  /** Jobs queued or running */
  size: number
}

const queues = new WeakMap<StockfishAdapter, QueueState>()

export interface StockfishJobOptions {
  /** Called once, synchronously, if the job has to wait for another job */
  onWait?: () => void
}

/**
 * Run `job` once every earlier job on this Stockfish instance has finished.
 * Resolves or rejects with the job's own result.
 */
export function runStockfishJob<T>(
  stockfish: StockfishAdapter,
  job: () => Promise<T>,
  options: StockfishJobOptions = {},
): Promise<T> {
  let state = queues.get(stockfish)
  if (!state) {
    state = { tail: Promise.resolve(), size: 0 }
    queues.set(stockfish, state)
  }

  if (state.size > 0) {
    options.onWait?.()
  }
  state.size++

  const queue = state
  const run = queue.tail.then(job)
  queue.tail = run.then(
    () => undefined,
    () => undefined,
  )
  const release = () => {
    queue.size--
  }
  run.then(release, release)
  return run
}
