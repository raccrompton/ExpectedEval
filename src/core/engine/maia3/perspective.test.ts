// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NodeMaia } from '../maia.node'

const WHITE_UP = '4k3/8/8/8/8/8/8/3QK3'
const BLACK_UP = '3qk3/8/8/8/8/8/8/4K3'

describe.runIf(process.env.RUN_MAIA3_ENGINE_TESTS === '1')('Maia 3 value perspective', () => {
  const maia = new NodeMaia()

  beforeAll(() => maia.init(), 30000)
  afterAll(() => maia.destroy())

  it.each([
    [WHITE_UP, 'w', true],
    [WHITE_UP, 'b', false],
    [BLACK_UP, 'w', false],
    [BLACK_UP, 'b', true],
  ] as const)('%s %s to move, mover ahead: %s', async (board, turn, ahead) => {
    const fen = `${board} ${turn} - - 0 1`
    const { value } = await maia.predict(fen, { eloLevel: 1500 })
    if (ahead) expect(value).toBeGreaterThan(0.6)
    else expect(value).toBeLessThan(0.4)
  })
})
