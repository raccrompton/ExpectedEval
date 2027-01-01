/**
 * Unit Tests for RealMaia Value-Only Batch Path
 *
 * Uses a deterministic mock Worker to verify that:
 * 1. `predictValuesBatch` sends `valueOnly: true` and works without `logitsMove`
 * 2. `predictValuesBatch` returns bit-identical values to `predictBatch`
 * 3. Batches larger than 64 FENs are chunked to <= 64 for iOS Safari memory safety
 */

import { describe, it, expect, afterEach } from 'vitest'
import { RealMaia } from './maia'

const FEN_START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
const FEN_POST_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
const FEN_RUY = 'r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3'

interface InferenceMsg {
  type: string
  id?: number
  tokens?: ArrayBuffer
  eloSelfs?: ArrayBuffer
  eloOppos?: ArrayBuffer
  batchSize?: number
  valueOnly?: boolean
}

/**
 * Deterministic stub Worker that computes repeatable logits directly from
 * the incoming board tokens + ELO inputs.
 */
class StubMaiaWorker {
  onmessage: ((_e: MessageEvent) => void) | null = null
  onerror: ((_e: ErrorEvent) => void) | null = null
  public readonly receivedMessages: InferenceMsg[] = []

  postMessage(msg: InferenceMsg): void {
    this.receivedMessages.push(msg)

    if (msg.type === 'init') {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'status', status: 'ready' } } as MessageEvent)
      })
      return
    }

    if (msg.type === 'inference') {
      const batchSize = msg.batchSize ?? 0
      const tokens = new Float32Array(msg.tokens!)
      const eloSelfs = new Float32Array(msg.eloSelfs!)
      const logitsValue = new Float32Array(batchSize * 3)

      for (let i = 0; i < batchSize; i++) {
        // Compute a deterministic fingerprint from this position's tokens + ELO
        let hash = 0
        const base = i * 64 * 12
        for (let k = 0; k < 64 * 12; k++) {
          if (tokens[base + k] !== 0) {
            hash += ((k + 1) * 13) % 97
          }
        }
        const eloFactor = eloSelfs[i] / 1000
        logitsValue[i * 3 + 0] = Math.sin(hash + eloFactor)
        logitsValue[i * 3 + 1] = Math.cos(hash * 0.5)
        logitsValue[i * 3 + 2] = Math.sin(hash * 1.7 - eloFactor)
      }

      queueMicrotask(() => {
        if (msg.valueOnly) {
          // Intentionally omit logitsMove to verify value-only path never reads it
          this.onmessage?.({
            data: {
              type: 'inference-result',
              id: msg.id,
              logitsValue: logitsValue.buffer,
            },
          } as MessageEvent)
        } else {
          const logitsMove = new Float32Array(batchSize * 4352).fill(0.1)
          this.onmessage?.({
            data: {
              type: 'inference-result',
              id: msg.id,
              logitsMove: logitsMove.buffer,
              logitsValue: logitsValue.buffer,
            },
          } as MessageEvent)
        }
      })
    }
  }

  terminate(): void {
    // no-op
  }
}

describe('RealMaia.predictValuesBatch', () => {
  const originalWorker = globalThis.Worker

  afterEach(() => {
    globalThis.Worker = originalWorker
  })

  it('returns bit-identical values to predictBatch and sends valueOnly: true', async () => {
    const workers: StubMaiaWorker[] = []
    globalThis.Worker = class extends StubMaiaWorker {
      constructor() {
        super()
        workers.push(this)
      }
    } as unknown as typeof Worker

    const maia = new RealMaia()
    await maia.init()

    const fens = [FEN_START, FEN_POST_E4, FEN_RUY]
    const fullResults = await maia.predictBatch(fens, { eloLevel: 1700 })
    const valueResults = await maia.predictValuesBatch(fens, { eloLevel: 1700 })

    expect(valueResults).toEqual(fullResults.map((r) => r.value))

    const inferenceMsgs = workers[0].receivedMessages.filter((m) => m.type === 'inference')
    expect(inferenceMsgs).toHaveLength(2)
    expect(inferenceMsgs[0].valueOnly).toBe(false)
    expect(inferenceMsgs[1].valueOnly).toBe(true)

    maia.destroy()
  })

  it('chunks batches larger than 64 positions to keep peak memory bounded', async () => {
    const workers: StubMaiaWorker[] = []
    globalThis.Worker = class extends StubMaiaWorker {
      constructor() {
        super()
        workers.push(this)
      }
    } as unknown as typeof Worker

    const maia = new RealMaia()
    await maia.init()

    const pool = [FEN_START, FEN_POST_E4, FEN_RUY]
    const fens = Array.from({ length: 130 }, (_, i) => pool[i % pool.length])

    const values = await maia.predictValuesBatch(fens, { eloLevel: 1500 })
    expect(values).toHaveLength(130)

    const inferenceMsgs = workers[0].receivedMessages.filter((m) => m.type === 'inference')
    expect(inferenceMsgs.map((m) => m.batchSize)).toEqual([64, 64, 2])
    expect(inferenceMsgs.every((m) => m.valueOnly === true)).toBe(true)

    // Verify chunked results match direct single-position predictions
    const expectedThree = await maia.predictBatch(pool, { eloLevel: 1500 })
    for (let i = 0; i < fens.length; i++) {
      expect(values[i]).toBe(expectedThree[i % pool.length].value)
    }

    maia.destroy()
  })

  it('returns empty array for empty input without posting to worker', async () => {
    const workers: StubMaiaWorker[] = []
    globalThis.Worker = class extends StubMaiaWorker {
      constructor() {
        super()
        workers.push(this)
      }
    } as unknown as typeof Worker

    const maia = new RealMaia()
    await maia.init()

    const values = await maia.predictValuesBatch([])
    expect(values).toEqual([])
    expect(workers[0].receivedMessages.filter((m) => m.type === 'inference')).toHaveLength(0)

    maia.destroy()
  })
})
