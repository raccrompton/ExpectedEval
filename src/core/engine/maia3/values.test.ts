import { afterEach, expect, it, vi } from 'vitest'
import { INITIAL_FEN } from 'chessops/fen'
import { RealMaia } from '../maia'

afterEach(() => vi.unstubAllGlobals())

it('sends identical inputs and decodes identical values without policy buffers for either turn', async () => {
  const requests: { valueOnly: boolean; tokens: ArrayBuffer; eloSelfs: ArrayBuffer }[] = []
  class WorkerStub {
    onmessage!: (_event: { data: unknown }) => void

    postMessage(message: typeof requests[number] & { type: string; id: number }) {
      if (message.type === 'init') {
        this.onmessage({ data: { type: 'status', status: 'ready' } })
        return
      }
      requests.push(message)
      this.onmessage({ data: {
        type: 'inference-result',
        id: message.id,
        logitsValue: new Float32Array([-2, 1, 3, -4, 2, 1]).buffer,
        logitsMove: message.valueOnly ? undefined : new Float32Array(2 * 4352).buffer,
      } })
    }

    terminate() {}
  }
  vi.stubGlobal('Worker', WorkerStub)
  const maia = new RealMaia()
  await maia.init()
  const fens = [INITIAL_FEN, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1']
  const options = { eloLevel: 1800 }
  const full = await maia.predictBatch(fens, options)
  expect(await maia.predictValuesBatch(fens, options)).toStrictEqual(full.map(r => r.value))
  expect(await maia.predictValuesBatch([])).toEqual([])
  expect(requests.map(r => r.valueOnly)).toEqual([false, true])
  expect(new Float32Array(requests[1].tokens)).toEqual(new Float32Array(requests[0].tokens))
  expect([...new Float32Array(requests[1].eloSelfs)]).toEqual([1800, 1800])
  maia.destroy()
})
