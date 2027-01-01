import { expect, it } from 'vitest'
import nextConfig from '../../next.config.js'

it('sets cross-origin isolation and worker resource policies on all routes', async () => {
  const rules = await nextConfig.headers!()
  const allRoutes = rules.find(rule => rule.source === '/:path*')

  expect(allRoutes?.headers).toEqual(
    expect.arrayContaining([
      { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
      { key: 'Cross-Origin-Embedder-Policy', value: 'require-corp' },
      { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
    ])
  )
})
