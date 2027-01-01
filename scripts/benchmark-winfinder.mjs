#!/usr/bin/env node
/**
 * Real-browser Win Finder benchmark.
 *
 * Drives the production build of the app in headless Chromium, runs
 * "Analyze Game" on each game in benchmarks/winfinder-games.json, and records
 * timing plus the full WinFinderResult (read from window.__lastWinFinderResult,
 * published by src/hooks/useWinFinder.ts).
 *
 * Usage:
 *   npm run build && npm run bench:winfinder -- [--out benchmarks/latest.json]
 *     [--url http://localhost:3000] [--game id[,id...]] [--runs N]
 *     [--timeout-ms 900000] [--deterministic]
 *
 * One browser context is shared across all games so IndexedDB keeps the cached
 * Maia model; the page is reloaded before every run so in-memory JS caches
 * (Maia LRU cache, engine state) start cold.
 *
 * Compare two outputs with scripts/verify-winfinder-equivalence.mjs.
 *
 * --deterministic: Stockfish uses min(cores-1, 4) threads, and multi-threaded
 * search is non-deterministic even at fixed depth, so results can differ
 * between identical runs (ordering, and positions crossing minDisagreement).
 * This flag reports navigator.hardwareConcurrency = 1 on the main thread so
 * Stockfish runs single-threaded. It does NOT force single-threaded Maia: Maia's
 * ONNX runtime runs inside a Web Worker, which this override does not reach.
 * Use it for both baseline and candidate when checking equivalence; timings
 * are then not production-like.
 *
 * The harness always sets window.__expectedEvalBenchmarkMode = true via an init
 * script; useWinFinder only publishes window.__lastWinFinderResult when that
 * opt-in flag is present.
 *
 * A run fails if any "[WinFinder] Error analyzing position" console error is
 * seen, so per-position engine errors can't masquerade as fast successful runs.
 */
import { spawn, execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GAMES_FILE = path.join(ROOT, 'benchmarks', 'winfinder-games.json')

const WINFINDER_POSITION_ERROR = /\[WinFinder\] Error analyzing position/

const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a)

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage(code = 0) {
  console.log(`Usage: node scripts/benchmark-winfinder.mjs [options]

  --out <path>        Output JSON path (default: benchmarks/latest.json)
  --url <url>         Use an already-running app instead of spawning next start
  --game <id>         Only run these game ids (repeatable or comma-separated)
  --runs <n>          Runs per game (default: 1); median is reported
  --timeout-ms <ms>   Per-run analysis timeout (default: 900000)
  --port <n>          First port to try when spawning next start (default: 3137)
  --deterministic     Force single-threaded Stockfish (main-thread
                      hardwareConcurrency=1) so SF results are reproducible;
                      use for equivalence checks (Maia worker is unaffected)
  -h, --help          Show this help`)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = {
    out: 'benchmarks/latest.json',
    url: null,
    games: [],
    runs: 1,
    timeoutMs: 900_000,
    port: 3137,
    deterministic: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    const value = () => {
      const v = inline ?? argv[++i]
      if (v === undefined || (inline === undefined && v.startsWith('--'))) {
        console.error(`Missing value for ${flag}`)
        usage(2)
      }
      return v
    }
    const positiveInt = (v, name) => {
      const n = Number(v)
      if (!Number.isInteger(n) || n < 1) {
        console.error(`${name} must be a positive integer, got "${v}"`)
        usage(2)
      }
      return n
    }
    switch (flag) {
      case '--out': opts.out = value(); break
      case '--url': opts.url = value().replace(/\/+$/, ''); break
      case '--game': opts.games.push(...value().split(',').map((s) => s.trim()).filter(Boolean)); break
      case '--runs': opts.runs = positiveInt(value(), '--runs'); break
      case '--timeout-ms': opts.timeoutMs = positiveInt(value(), '--timeout-ms'); break
      case '--port': opts.port = positiveInt(value(), '--port'); break
      case '--deterministic': opts.deterministic = true; break
      case '-h': case '--help': usage(0); break
      default:
        console.error(`Unknown argument: ${arg}`)
        usage(2)
    }
  }
  return opts
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function median(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (v.length === 0) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

function gitInfo() {
  const run = (cmd) => {
    try {
      return execSync(cmd, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    } catch {
      return null
    }
  }
  const status = run('git status --porcelain')
  return {
    sha: run('git rev-parse HEAD'),
    branch: run('git rev-parse --abbrev-ref HEAD'),
    dirty: status === null ? null : status.length > 0,
  }
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '127.0.0.1')
  })
}

async function findFreePort(start) {
  for (let p = start; p < start + 100; p++) {
    if (await isPortFree(p)) return p
  }
  throw new Error(`No free port found in ${start}-${start + 99}`)
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

let serverProc = null
let browser = null

function stopServer() {
  if (!serverProc || serverProc.exitCode !== null || serverProc.signalCode !== null) return
  try {
    // Detached => own process group; kill npx and the next server it spawned.
    process.kill(-serverProc.pid, 'SIGTERM')
  } catch {
    try { serverProc.kill('SIGTERM') } catch { /* already gone */ }
  }
}

async function cleanup() {
  if (browser) {
    const b = browser
    browser = null
    await b.close().catch(() => {})
  }
  stopServer()
}

process.on('exit', stopServer)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    log(`Received ${sig}, cleaning up...`)
    cleanup().finally(() => process.exit(130))
  })
}

async function startServer(firstPort) {
  if (!existsSync(path.join(ROOT, '.next', 'BUILD_ID'))) {
    throw new Error('No production build found (.next/BUILD_ID missing). Run `npm run build` first, or pass --url.')
  }
  const port = await findFreePort(firstPort)
  const url = `http://127.0.0.1:${port}`
  log(`Starting next start on port ${port}...`)

  const output = []
  serverProc = spawn('npx', ['next', 'start', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
  })
  const collect = (chunk) => {
    output.push(chunk.toString())
    if (output.length > 200) output.shift()
  }
  serverProc.stdout.on('data', collect)
  serverProc.stderr.on('data', collect)

  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (serverProc.exitCode !== null || serverProc.signalCode !== null) {
      throw new Error(`next start exited early (code ${serverProc.exitCode}):\n${output.join('')}`)
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (res.ok) {
        log(`Server ready at ${url}`)
        return url
      }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`next start did not become ready within 90s:\n${output.join('')}`)
}

// ---------------------------------------------------------------------------
// Benchmark
// ---------------------------------------------------------------------------

async function waitForText(page, testId, regex, timeoutMs, label) {
  await page.waitForFunction(
    ([id, src, flags]) => {
      const el = document.querySelector(`[data-testid="${id}"]`)
      return !!el && new RegExp(src, flags).test(el.textContent ?? '')
    },
    [testId, regex.source, regex.flags],
    { timeout: timeoutMs, polling: 250 },
  ).catch((err) => {
    throw new Error(`Timed out waiting for ${label}: ${err.message.split('\n')[0]}`)
  })
}

/**
 * Progress display: live-updating line on a TTY; otherwise one log line per
 * ~10% step so CI logs stay readable.
 */
let lastLoggedDecile = -1
function reportProgress(text) {
  const clean = text.replace(/\s+/g, ' ')
  if (process.stdout.isTTY) {
    process.stdout.write(`\r    progress ${clean}      `)
    return
  }
  const m = clean.match(/(\d+)\s*\/\s*(\d+)/)
  if (!m) return
  const decile = Math.floor((Number(m[1]) / Number(m[2])) * 10)
  if (decile !== lastLoggedDecile) {
    lastLoggedDecile = decile
    log(`    progress ${clean}`)
  }
}

async function runOnce(page, url, game, opts) {
  lastLoggedDecile = -1
  const errors = []
  const positionErrors = []
  let crashed = false
  const onPageError = (e) => errors.push(`pageerror: ${e.message}`)
  const onConsole = (m) => {
    if (m.type() !== 'error') return
    const text = m.text()
    errors.push(`console.error: ${text.slice(0, 500)}`)
    if (WINFINDER_POSITION_ERROR.test(text)) positionErrors.push(text.slice(0, 500))
  }
  const assertNoPositionErrors = () => {
    if (positionErrors.length > 0) {
      throw new Error(
        `${positionErrors.length} per-position Win Finder error(s); first: ${positionErrors[0]}`,
      )
    }
  }
  const onCrash = () => { crashed = true }
  page.on('pageerror', onPageError)
  page.on('console', onConsole)
  page.on('crash', onCrash)

  try {
    // Fresh page load => cold in-memory caches; IndexedDB model cache survives.
    const loadStart = Date.now()
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 })
    await waitForText(page, 'maia-status', /ready/i, 600_000, 'Maia ready')
    const maiaReadyMs = Date.now() - loadStart

    // Loading a PGN triggers the lazy Stockfish init + first evaluation.
    await page.getByTestId('pgn-input').fill(game.pgn)
    await page.getByTestId('load-pgn-button').click()
    await page.getByTestId('sf-cp').waitFor({ state: 'visible', timeout: 300_000 })
    const enginesReadyMs = Date.now() - loadStart

    await page.getByTestId('tab-winfinder').click()
    const button = page.getByTestId('wf-analyze-button')
    await button.waitFor({ state: 'visible', timeout: 30_000 })
    await page.waitForFunction(
      () => {
        const b = document.querySelector('[data-testid="wf-analyze-button"]')
        return !!b && !b.disabled
      },
      undefined,
      { timeout: 120_000, polling: 250 },
    )

    // Guard against a stale value surviving somehow (should be undefined after reload).
    await page.evaluate(() => { window.__lastWinFinderResult = undefined })

    const t0 = Date.now()
    await button.click()

    let lastProgress = null
    const deadline = t0 + opts.timeoutMs
    let state
    for (;;) {
      if (crashed) throw new Error('Page crashed during analysis (likely OOM)')
      assertNoPositionErrors()
      state = await page.evaluate(() => {
        const text = (id) => document.querySelector(`[data-testid="${id}"]`)?.textContent?.trim() ?? null
        const visible = (id) => {
          const el = document.querySelector(`[data-testid="${id}"]`)
          return !!el && el.getClientRects().length > 0
        }
        return {
          done: window.__lastWinFinderResult !== undefined,
          resultsVisible: visible('wf-results') || visible('wf-empty'),
          error: text('wf-error'),
          progress: text('wf-progress'),
        }
      })
      if (state.error) throw new Error(`Win Finder error: ${state.error}`)
      if (state.done && state.resultsVisible) break
      if (Date.now() > deadline) {
        throw new Error(`Analysis timed out after ${opts.timeoutMs}ms (progress: ${state.progress ?? 'n/a'})`)
      }
      if (state.progress && state.progress !== lastProgress) {
        lastProgress = state.progress
        reportProgress(state.progress)
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    const wallClockMs = Date.now() - t0
    assertNoPositionErrors()
    if (lastProgress && process.stdout.isTTY) process.stdout.write('\n')

    const { result, heapMB } = await page.evaluate(() => ({
      // Round-trip through JSON so the stored object is exactly what serializes.
      result: JSON.parse(JSON.stringify(window.__lastWinFinderResult)),
      heapMB: performance.memory
        ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10
        : null,
    }))

    return {
      ok: true,
      analyzedPositions: result.analyzedPositions,
      resultCount: result.positions.length,
      calculationTimeMs: result.calculationTimeMs,
      wallClockMs,
      maiaReadyMs,
      enginesReadyMs,
      heapMB,
      errors,
      result,
    }
  } catch (err) {
    return { ok: false, error: err.message, errors }
  } finally {
    page.off('pageerror', onPageError)
    page.off('console', onConsole)
    page.off('crash', onCrash)
  }
}

function sameResult(a, b) {
  return JSON.stringify({ ...a, calculationTimeMs: 0 }) === JSON.stringify({ ...b, calculationTimeMs: 0 })
}

function printSummary(games) {
  const rows = games.map((g) => ({
    game: g.id,
    runs: `${g.runs.filter((r) => r.ok).length}/${g.runs.length}`,
    positions: g.analyzedPositions ?? '-',
    results: g.result ? g.result.positions.length : '-',
    'calc ms (med)': g.median.calculationTimeMs ?? '-',
    'wall ms (med)': g.median.wallClockMs ?? '-',
    'heap MB': g.median.heapMB ?? '-',
    'det.': g.deterministicAcrossRuns === null ? '-' : g.deterministicAcrossRuns ? 'yes' : 'NO',
  }))
  const cols = Object.keys(rows[0] ?? { game: '' })
  const width = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)))
  const line = (cells) => cells.map((c, i) => (i === 0 ? String(c).padEnd(width[i]) : String(c).padStart(width[i]))).join('  ')
  console.log('\n' + line(cols))
  console.log(width.map((w) => '-'.repeat(w)).join('  '))
  for (const r of rows) console.log(line(cols.map((c) => r[c])))
  console.log('')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const corpus = JSON.parse(readFileSync(GAMES_FILE, 'utf8'))
  let games = corpus.games
  if (opts.games.length > 0) {
    const known = new Set(games.map((g) => g.id))
    const unknown = opts.games.filter((id) => !known.has(id))
    if (unknown.length > 0) {
      throw new Error(`Unknown game id(s): ${unknown.join(', ')}. Known: ${[...known].join(', ')}`)
    }
    games = games.filter((g) => opts.games.includes(g.id))
  }

  const url = opts.url ?? (await startServer(opts.port))
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || '/usr/bin/google-chrome'
  log(`Launching Chromium (${executablePath})...`)
  browser = await chromium.launch({ headless: true, executablePath })
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  // Explicit opt-in so useWinFinder publishes window.__lastWinFinderResult.
  await context.addInitScript(() => {
    window.__expectedEvalBenchmarkMode = true
  })
  if (opts.deterministic) {
    log('Deterministic mode: reporting main-thread navigator.hardwareConcurrency = 1 (single-threaded SF; Maia worker unaffected)')
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => 1, configurable: true })
    })
  }
  const page = await context.newPage()
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  const { userAgent, hardwareConcurrency } = await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
  }))

  const results = []
  for (const game of games) {
    log(`Game ${game.id} (${opts.runs} run${opts.runs > 1 ? 's' : ''})`)
    const runs = []
    for (let i = 0; i < opts.runs; i++) {
      const run = await runOnce(page, url, game, opts)
      runs.push({ run: i + 1, ...run })
      if (run.ok) {
        log(`  run ${i + 1}: ${run.analyzedPositions} positions, ${run.resultCount} results, calc ${run.calculationTimeMs}ms, wall ${run.wallClockMs}ms, heap ${run.heapMB ?? 'n/a'}MB`)
        if (game.expectedAnalyzedPositions !== undefined && run.analyzedPositions !== game.expectedAnalyzedPositions) {
          log(`  WARNING: expected ${game.expectedAnalyzedPositions} analyzed positions, got ${run.analyzedPositions}`)
        }
      } else {
        log(`  run ${i + 1}: FAILED — ${run.error}`)
      }
    }
    const okRuns = runs.filter((r) => r.ok)
    results.push({
      id: game.id,
      expectedAnalyzedPositions: game.expectedAnalyzedPositions ?? null,
      analyzedPositions: okRuns[0]?.analyzedPositions ?? null,
      median: {
        calculationTimeMs: median(okRuns.map((r) => r.calculationTimeMs)),
        wallClockMs: median(okRuns.map((r) => r.wallClockMs)),
        heapMB: median(okRuns.map((r) => r.heapMB)),
      },
      deterministicAcrossRuns: okRuns.length > 1 ? okRuns.every((r) => sameResult(r.result, okRuns[0].result)) : null,
      // Canonical result used by the equivalence checker (first successful run).
      result: okRuns[0]?.result ?? null,
      runs,
    })
  }

  const report = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    git: gitInfo(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    browser: { executablePath, version: browser.version(), userAgent },
    url,
    runsPerGame: opts.runs,
    deterministic: opts.deterministic,
    hardwareConcurrency,
    games: results,
  }

  const outPath = path.resolve(ROOT, opts.out)
  mkdirSync(path.dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n')
  log(`Wrote ${path.relative(ROOT, outPath) || outPath}`)
  printSummary(results)

  const failed = results.some((g) => g.runs.some((r) => !r.ok))
  return failed ? 1 : 0
}

main()
  .then(async (code) => {
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`ERROR: ${err.message}`)
    await cleanup()
    process.exit(1)
  })
