#!/usr/bin/env node
/**
 * Verify that two Win Finder benchmark outputs (from benchmark-winfinder.mjs)
 * are result-equivalent, and report the speedup of candidate vs baseline.
 *
 * Usage:
 *   node scripts/verify-winfinder-equivalence.mjs --baseline a.json --candidate b.json
 *     [--tolerance 1e-6] [--check-all-moves] [--max-diffs 20]
 *
 * Exits 0 only if every game present in both files is 100% equivalent.
 *
 * Per-move checks on allMoves (uci, sfRank, maiaRank, sfWinrate, maiaWinrate)
 * always run for every reported position. --check-all-moves additionally
 * compares each allMoves entry's SAN (`move`) field.
 */
import { readFileSync } from 'node:fs'

function usage(code = 0) {
  console.log(`Usage: node scripts/verify-winfinder-equivalence.mjs --baseline <path> --candidate <path> [options]

  --baseline <path>   Baseline benchmark JSON
  --candidate <path>  Candidate benchmark JSON
  --tolerance <num>   Absolute tolerance for floating-point fields (default: 1e-6)
  --check-all-moves   Also compare SAN of every allMoves entry
  --max-diffs <n>     Max mismatches printed per game (default: 20)
  -h, --help          Show this help`)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = { baseline: null, candidate: null, tolerance: 1e-6, checkAllMoves: false, maxDiffs: 20 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eq = arg.indexOf('=')
    const flag = eq > 0 ? arg.slice(0, eq) : arg
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined
    const value = () => {
      const v = inline ?? argv[++i]
      if (v === undefined) {
        console.error(`Missing value for ${flag}`)
        usage(2)
      }
      return v
    }
    switch (flag) {
      case '--baseline': opts.baseline = value(); break
      case '--candidate': opts.candidate = value(); break
      case '--tolerance': {
        const t = Number(value())
        if (!Number.isFinite(t) || t < 0) { console.error('--tolerance must be a non-negative number'); usage(2) }
        opts.tolerance = t
        break
      }
      case '--max-diffs': {
        const n = Number(value())
        if (!Number.isInteger(n) || n < 1) { console.error('--max-diffs must be a positive integer'); usage(2) }
        opts.maxDiffs = n
        break
      }
      case '--check-all-moves': opts.checkAllMoves = true; break
      case '-h': case '--help': usage(0); break
      default:
        console.error(`Unknown argument: ${arg}`)
        usage(2)
    }
  }
  if (!opts.baseline || !opts.candidate) {
    console.error('Both --baseline and --candidate are required')
    usage(2)
  }
  return opts
}

function load(file) {
  let data
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`Cannot read ${file}: ${err.message}`)
    process.exit(2)
  }
  if (!data || !Array.isArray(data.games)) {
    console.error(`${file} is not a benchmark-winfinder output (missing games[])`)
    process.exit(2)
  }
  return data
}

/**
 * Compare two results; returns a list of human-readable mismatch strings.
 */
function compareResults(base, cand, opts) {
  const diffs = []
  const tol = opts.tolerance

  const exact = (where, a, b) => {
    if (a !== b) diffs.push(`${where}: baseline=${JSON.stringify(a)} candidate=${JSON.stringify(b)}`)
  }
  const near = (where, a, b) => {
    const bothNums = typeof a === 'number' && typeof b === 'number'
    if (!bothNums || !Number.isFinite(a) || !Number.isFinite(b)) {
      // Non-finite or missing values must match exactly (NaN never does).
      if (!(bothNums && a === b)) diffs.push(`${where}: baseline=${a} candidate=${b} (non-numeric/non-finite)`)
      return
    }
    const d = Math.abs(a - b)
    if (d > tol) diffs.push(`${where}: baseline=${a} candidate=${b} |Δ|=${d.toExponential(3)} > ${tol}`)
  }

  exact('analyzedPositions', base.analyzedPositions, cand.analyzedPositions)

  const bp = base.positions ?? []
  const cp = cand.positions ?? []
  exact('positions.length', bp.length, cp.length)

  const n = Math.min(bp.length, cp.length)
  for (let i = 0; i < n; i++) {
    const a = bp[i]
    const b = cp[i]
    const at = `positions[${i}]`
    exact(`${at}.ply`, a.ply, b.ply)
    exact(`${at}.fen`, a.fen, b.fen)
    exact(`${at}.sfTopMove.uci`, a.sfTopMove?.uci, b.sfTopMove?.uci)
    exact(`${at}.sfTopMove.move`, a.sfTopMove?.move, b.sfTopMove?.move)
    exact(`${at}.maiaTopMove.uci`, a.maiaTopMove?.uci, b.maiaTopMove?.uci)
    exact(`${at}.maiaTopMove.move`, a.maiaTopMove?.move, b.maiaTopMove?.move)
    near(`${at}.disagreementScore`, a.disagreementScore, b.disagreementScore)
    near(`${at}.sfTopMove.sfWinrate`, a.sfTopMove?.sfWinrate, b.sfTopMove?.sfWinrate)
    near(`${at}.maiaTopMove.maiaWinrate`, a.maiaTopMove?.maiaWinrate, b.maiaTopMove?.maiaWinrate)
    exact(`${at}.description`, a.description, b.description)

    const am = a.allMoves ?? []
    const bm = b.allMoves ?? []
    exact(`${at}.allMoves.length`, am.length, bm.length)
    const m = Math.min(am.length, bm.length)
    for (let j = 0; j < m; j++) {
      const mt = `${at}.allMoves[${j}]`
      exact(`${mt}.uci`, am[j].uci, bm[j].uci)
      if (opts.checkAllMoves) exact(`${mt}.move`, am[j].move, bm[j].move)
      exact(`${mt}.sfRank`, am[j].sfRank, bm[j].sfRank)
      exact(`${mt}.maiaRank`, am[j].maiaRank, bm[j].maiaRank)
      near(`${mt}.sfWinrate`, am[j].sfWinrate, bm[j].sfWinrate)
      near(`${mt}.maiaWinrate`, am[j].maiaWinrate, bm[j].maiaWinrate)
    }
  }
  return diffs
}

/** Prefer the median across runs; fall back to the canonical result's timing. */
function timing(game) {
  return game.median?.calculationTimeMs ?? game.result?.calculationTimeMs ?? null
}

function fmtPct(x) {
  if (x === null) return '-'
  return `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`
}

function printTable(rows) {
  const cols = Object.keys(rows[0])
  const width = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)))
  const line = (cells) => cells.map((c, i) => (i === 0 ? String(c).padEnd(width[i]) : String(c).padStart(width[i]))).join('  ')
  console.log(line(cols))
  console.log(width.map((w) => '-'.repeat(w)).join('  '))
  for (const r of rows) console.log(line(cols.map((c) => r[c])))
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const baseline = load(opts.baseline)
  const candidate = load(opts.candidate)

  const baseById = new Map(baseline.games.map((g) => [g.id, g]))
  const candById = new Map(candidate.games.map((g) => [g.id, g]))
  const shared = [...baseById.keys()].filter((id) => candById.has(id))
  const onlyBase = [...baseById.keys()].filter((id) => !candById.has(id))
  const onlyCand = [...candById.keys()].filter((id) => !baseById.has(id))

  console.log(`Baseline:  ${opts.baseline} (${baseline.git?.sha?.slice(0, 10) ?? '?'}${baseline.git?.dirty ? '+dirty' : ''}, ${baseline.timestamp ?? '?'})`)
  console.log(`Candidate: ${opts.candidate} (${candidate.git?.sha?.slice(0, 10) ?? '?'}${candidate.git?.dirty ? '+dirty' : ''}, ${candidate.timestamp ?? '?'})`)
  console.log(`Tolerance: ${opts.tolerance}${opts.checkAllMoves ? ', checking all-move SAN' : ''}\n`)
  const nonDet = [['baseline', baseline], ['candidate', candidate]].filter(([, d]) => !d.deterministic).map(([n]) => n)
  if (nonDet.length) {
    console.log(`WARNING: ${nonDet.join(' and ')} not recorded with --deterministic; multi-threaded Stockfish`)
    console.log('         is non-deterministic, so mismatches may be run-to-run noise rather than regressions.\n')
  }
  if (onlyBase.length) console.log(`Skipped (baseline only): ${onlyBase.join(', ')}`)
  if (onlyCand.length) console.log(`Skipped (candidate only): ${onlyCand.join(', ')}`)

  if (shared.length === 0) {
    console.error('No games in common between baseline and candidate — nothing verified.')
    process.exit(1)
  }

  const rows = []
  const failures = []
  let totalBase = 0
  let totalCand = 0
  let timedGames = 0

  for (const id of shared) {
    const b = baseById.get(id)
    const c = candById.get(id)
    let diffs
    if (!b.result || !c.result) {
      diffs = [`missing result (baseline: ${b.result ? 'ok' : 'none'}, candidate: ${c.result ? 'ok' : 'none'}) — a run probably failed`]
    } else {
      diffs = compareResults(b.result, c.result, opts)
      // Top-level analyzedPositions recorded by the benchmark, too.
      if (b.analyzedPositions !== c.analyzedPositions) {
        diffs.unshift(`game.analyzedPositions: baseline=${b.analyzedPositions} candidate=${c.analyzedPositions}`)
      }
    }
    const bMs = timing(b)
    const cMs = timing(c)
    const speedup = bMs && cMs !== null ? ((bMs - cMs) / bMs) * 100 : null
    if (speedup !== null) {
      totalBase += bMs
      totalCand += cMs
      timedGames++
    }
    rows.push({
      game: id,
      positions: `${b.analyzedPositions ?? '-'}/${c.analyzedPositions ?? '-'}`,
      results: `${b.result?.positions?.length ?? '-'}/${c.result?.positions?.length ?? '-'}`,
      'baseline ms': bMs ?? '-',
      'candidate ms': cMs ?? '-',
      speedup: fmtPct(speedup),
      equivalent: diffs.length === 0 ? 'YES' : `NO (${diffs.length})`,
    })
    if (diffs.length) failures.push({ id, diffs })
  }

  if (timedGames > 1) {
    rows.push({
      game: 'TOTAL',
      positions: '',
      results: '',
      'baseline ms': totalBase,
      'candidate ms': totalCand,
      speedup: fmtPct(totalBase ? ((totalBase - totalCand) / totalBase) * 100 : null),
      equivalent: failures.length === 0 ? 'YES' : `NO (${failures.length} game${failures.length > 1 ? 's' : ''})`,
    })
  }

  console.log('')
  printTable(rows)
  console.log('\nSpeedup = (baselineMs - candidateMs) / baselineMs, using median calculationTimeMs.')

  if (failures.length) {
    console.log('\nMISMATCHES:')
    for (const f of failures) {
      console.log(`\n  ${f.id}: ${f.diffs.length} mismatch${f.diffs.length > 1 ? 'es' : ''}`)
      for (const d of f.diffs.slice(0, opts.maxDiffs)) console.log(`    - ${d}`)
      if (f.diffs.length > opts.maxDiffs) console.log(`    ... and ${f.diffs.length - opts.maxDiffs} more`)
    }
    console.log(`\nFAIL: ${failures.length}/${shared.length} game(s) not equivalent.`)
    process.exit(1)
  }
  console.log(`\nPASS: ${shared.length}/${shared.length} game(s) 100% equivalent.`)
  process.exit(0)
}

main()
