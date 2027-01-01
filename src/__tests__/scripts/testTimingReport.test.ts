// @vitest-environment node
/**
 * Regression tests for scripts/test-timing-report.ts (bug L7):
 * - E2E durations live in specs[].tests[].results[].duration (not tests[].duration)
 * - Specs inside describe blocks are nested in suites[].suites[]
 * - Playwright's outputDir must not be the folder holding unit-tests.json,
 *   since Playwright wipes outputDir at the start of every run.
 */
import fs from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import { collectE2ESpecTimings } from '../../../scripts/test-timing-report'
import playwrightConfig from '../../../playwright.config'

// Shape mirrors real Playwright JSON reporter output.
const fixture = {
  stats: { startTime: '2027-01-01T00:00:00.000Z', duration: 5000 },
  suites: [
    {
      title: 'app.spec.ts',
      file: 'app.spec.ts',
      specs: [
        {
          title: 'top-level spec',
          ok: true,
          tests: [
            { projectName: 'chromium', status: 'expected', results: [{ duration: 1200, status: 'passed' }] },
          ],
        },
      ],
      suites: [
        {
          title: 'Describe block',
          file: 'app.spec.ts',
          specs: [
            {
              title: 'nested spec with retry',
              ok: true,
              tests: [
                {
                  projectName: 'chromium',
                  status: 'flaky',
                  results: [
                    { duration: 300, status: 'failed' },
                    { duration: 700, status: 'passed' },
                  ],
                },
              ],
            },
          ],
          suites: [
            {
              title: 'Inner describe',
              file: 'app.spec.ts',
              specs: [
                {
                  title: 'deeply nested spec',
                  ok: false,
                  tests: [{ projectName: 'chromium', status: 'unexpected', results: [{ duration: 50, status: 'failed' }] }],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      // A describe-only file: no top-level specs key at all
      title: 'other.spec.ts',
      file: 'other.spec.ts',
      suites: [
        {
          title: 'Only describe',
          file: 'other.spec.ts',
          specs: [
            {
              title: 'legacy duration field',
              ok: true,
              tests: [{ projectName: 'chromium', status: 'expected', duration: 42 }],
            },
          ],
        },
      ],
    },
  ],
}

describe('collectE2ESpecTimings', () => {
  const run = () => {
    const timings = collectE2ESpecTimings(fixture as never)
    return { timings, byTitle: Object.fromEntries(timings.map((t) => [t.title, t])) }
  }

  it('includes specs from nested describe suites', () => {
    const { timings, byTitle } = run()
    expect(timings.map((t) => t.title).sort()).toEqual(
      ['deeply nested spec', 'legacy duration field', 'nested spec with retry', 'top-level spec'].sort()
    )
    expect(byTitle['deeply nested spec'].file).toBe('app.spec.ts')
    expect(byTitle['legacy duration field'].file).toBe('other.spec.ts')
  })

  it('reads finite durations from results[] and sums retries', () => {
    const { timings, byTitle } = run()
    for (const t of timings) expect(Number.isFinite(t.duration)).toBe(true)
    expect(byTitle['top-level spec'].duration).toBe(1200)
    expect(byTitle['nested spec with retry'].duration).toBe(1000)
    expect(byTitle['deeply nested spec'].duration).toBe(50)
    expect(byTitle['legacy duration field'].duration).toBe(42)
    expect(byTitle['deeply nested spec'].ok).toBe(false)
  })

  it('sorts slowest first', () => {
    const { timings } = run()
    expect(timings.map((t) => t.duration)).toEqual([1200, 1000, 50, 42])
  })
})

describe('Playwright outputDir', () => {
  it('does not point at the folder holding unit-tests.json', () => {
    const root = path.resolve(__dirname, '../../..')
    // Read Vitest's JSON reporter target from the config source
    const vitestSrc = fs.readFileSync(path.join(root, 'vitest.config.mts'), 'utf-8')
    const unitJson = vitestSrc.match(/outputFile:\s*['"]([^'"]*unit-tests\.json)['"]/)?.[1]
    expect(unitJson).toBeDefined()
    const unitDir = path.resolve(root, path.dirname(unitJson!))
    expect(unitDir).toBe(path.join(root, 'test-results'))

    // Playwright defaults outputDir to test-results/ when unset.
    const outputDir = path.resolve(root, playwrightConfig.outputDir ?? 'test-results')
    // outputDir is wiped each run: it must not equal or contain the unit JSON's directory.
    const rel = path.relative(outputDir, unitDir)
    expect(rel === '' || !rel.startsWith('..')).toBe(false)
  })
})
