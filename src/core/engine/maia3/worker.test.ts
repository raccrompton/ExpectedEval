import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

/**
 * Runs public/maia-worker.js against a stubbed onnxruntime-web to check the
 * value-only request: it asks ONNX for `logits_value` only, returns the same
 * value bytes as a full run, omits policy logits, and always disposes tensors.
 */
const source = readFileSync(resolve(__dirname, '../../../../public/maia-worker.js'), 'utf8')

type Message = Record<string, unknown>

function loadWorker(failRun = false) {
  const disposed: string[] = []
  const runs: (string[] | undefined)[] = []
  const posted: { message: Message; transfers?: unknown[] }[] = []
  let created = 0

  class Tensor {
    data: Float32Array
    name: string
    constructor(_type: string, data: Float32Array, _dims: number[], name = 'feed') {
      this.data = data
      this.name = name
    }
    dispose() { disposed.push(this.name) }
  }
  const valueLogits = new Float32Array([-2, 1, 3])
  const session = {
    async run(feeds: Record<string, Tensor>, outputs?: string[]) {
      runs.push(outputs)
      if (failRun) throw new Error('run failed')
      const result: Record<string, Tensor> = {
        logits_value: new Tensor('float32', valueLogits, [1, 3], 'logits_value'),
      }
      if (!outputs) result.logits_move = new Tensor('float32', new Float32Array(4352).fill(0.5), [1, 4352], 'logits_move')
      expect(Object.keys(feeds).sort()).toEqual(['elo_oppo', 'elo_self', 'tokens'])
      return result
    },
  }
  const ort = {
    env: { wasm: {} },
    Tensor,
    InferenceSession: { create: async () => { created++; return session } },
  }
  // Minimal IndexedDB so 'init' finds a cached model.
  const request = <T>(result: T) => {
    const req: { result: T; onsuccess?: () => void } = { result }
    setTimeout(() => req.onsuccess?.())
    return req
  }
  const indexedDB = {
    open: () => request({
      transaction: () => ({
        objectStore: () => ({
          get: () => request({ url: 'u', version: 'v', data: { arrayBuffer: async () => new ArrayBuffer(1) } }),
        }),
      }),
    }),
  }
  const self: { onmessage?: (_e: { data: Message }) => Promise<void> } = {}
  const postMessage = (message: Message, transfers?: unknown[]) => posted.push({ message, transfers })
  new Function('self', 'importScripts', 'postMessage', 'ort', 'indexedDB', source)(
    self, () => {}, postMessage, ort, indexedDB,
  )
  const send = (data: Message) => self.onmessage!({ data })
  return { send, posted, runs, disposed, sessions: () => created }
}

const inference = (id: number, valueOnly?: boolean) => ({
  type: 'inference', id, valueOnly, batchSize: 1,
  tokens: new Float32Array(64 * 12).buffer,
  eloSelfs: new Float32Array([1500]).buffer,
  eloOppos: new Float32Array([1500]).buffer,
})

it('requests only logits_value, returns identical value bytes, and disposes every tensor', async () => {
  const worker = loadWorker()
  await worker.send({ type: 'init', modelUrl: 'u', modelVersion: 'v' })
  await worker.send(inference(1))
  await worker.send(inference(2, true))
  expect(worker.sessions()).toBe(1)
  expect(worker.runs).toEqual([undefined, ['logits_value']])

  const [full, value] = worker.posted.filter(p => p.message.type === 'inference-result')
  expect(full.message.logitsMove).toBeInstanceOf(ArrayBuffer)
  expect(value.message).not.toHaveProperty('logitsMove')
  expect(value.transfers).toEqual([value.message.logitsValue])
  expect([...new Float32Array(value.message.logitsValue as ArrayBuffer)])
    .toEqual([...new Float32Array(full.message.logitsValue as ArrayBuffer)])
  expect(worker.disposed.sort()).toEqual([
    'feed', 'feed', 'feed', 'feed', 'feed', 'feed', 'logits_move', 'logits_value', 'logits_value',
  ])
})

it('disposes input tensors in finally when the session run fails', async () => {
  const worker = loadWorker(true)
  await worker.send({ type: 'init', modelUrl: 'u', modelVersion: 'v' })
  await worker.send(inference(3, true))
  expect(worker.disposed).toEqual(['feed', 'feed', 'feed'])
  expect(worker.posted.at(-1)?.message).toEqual({ type: 'error', message: 'run failed', id: 3 })
})
