import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_PINE_STRATEGY_SOURCE,
  PINE_AI_PROMPT_TEMPLATE,
  compilePineStrategy,
  runPineStrategyBacktest,
  buildPineTradeMarkers,
} from '../src/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function generateSampleBars(regime) {
  const seeds = { trend: 202601, range: 202602, vshape: 202603 }
  const rand = mulberry32(seeds[regime] || 202601)
  const bars = []
  let price = regime === 'vshape' ? 28.0 : 18.5
  const start = new Date('2025-01-02T00:00:00Z')
  let count = 0
  for (let dayOffset = 0; count < 260; dayOffset++) {
    const d = new Date(start.getTime() + dayOffset * 86400000)
    const dow = d.getUTCDay()
    if (dow === 0 || dow === 6) continue
    let drift = 0
    let vol = 0.022
    if (regime === 'trend') {
      drift = (count < 70 ? 0.0005 : count < 180 ? 0.0042 : -0.0012) + Math.sin(count / 11) * 0.0038
    } else if (regime === 'range') {
      drift = Math.sin(count / 9) * 0.0095 - (price - 19.0) * 0.012
      vol = 0.024
    } else {
      drift = (count < 95 ? -0.0052 : count < 125 ? 0.0004 : 0.0068) + Math.sin(count / 10) * 0.003
      vol = 0.026
    }
    const noise = (rand() - 0.5) * 2 * vol
    const open = Math.max(2.0, price * (1 + (rand() - 0.5) * 0.012))
    const close = Math.max(2.0, open * (1 + drift + noise))
    const high = Math.max(open, close) * (1 + rand() * 0.018)
    const low = Math.max(1.5, Math.min(open, close) * (1 - rand() * 0.018))
    bars.push({
      date: d.toISOString().slice(0, 10),
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: Math.round((80000 + rand() * 240000) * (1 + Math.abs(drift + noise) * 18)),
    })
    price = close
    count++
  }
  return bars
}

const PRESETS = {
  ma: DEFAULT_PINE_STRATEGY_SOURCE,
  rsi: [
    '//@version=6',
    'strategy("RSI 超卖均值回归", overlay=true, initial_capital=1000000, default_qty_type=strategy.percent_of_equity, default_qty_value=40, commission_type=strategy.commission.percent, commission_value=0.03)',
    'rsiLen = input.int(14, "RSI周期", minval=2)',
    'oversold = input.float(32.0, "超卖阈值")',
    'overbought = input.float(68.0, "超买阈值")',
    'stopPct = input.float(8.0, "止损百分比")',
    'r = ta.rsi(close, rsiLen)',
    'if ta.crossover(r, oversold) and strategy.position_size == 0',
    '    strategy.entry("RsiLong", strategy.long)',
    'if strategy.position_size > 0',
    '    strategy.exit("RsiStop", from_entry="RsiLong", stop=strategy.position_avg_price * (1 - stopPct / 100))',
    'if ta.crossunder(r, overbought) and strategy.position_size > 0',
    '    strategy.close("RsiLong")',
  ].join('\n'),
  bb: [
    '//@version=6',
    'strategy("布林带中轨顺势突破", overlay=true, initial_capital=1000000, default_qty_type=strategy.percent_of_equity, default_qty_value=35, commission_type=strategy.commission.percent, commission_value=0.03)',
    'bbLen = input.int(20, "布林周期", minval=5)',
    'bbMult = input.float(2.0, "标准差倍数")',
    'mid = ta.sma(close, bbLen)',
    'dev = ta.stdev(close, bbLen)',
    'upper = mid + bbMult * dev',
    'lower = mid - bbMult * dev',
    'if ta.crossover(close, mid) and close < upper and strategy.position_size == 0',
    '    strategy.entry("BB_Long", strategy.long)',
    'if strategy.position_size > 0',
    '    strategy.exit("BB_Exit", from_entry="BB_Long", stop=strategy.position_avg_price * 0.93, limit=strategy.position_avg_price * 1.18)',
    'if ta.crossunder(close, mid) and strategy.position_size > 0',
    '    strategy.close("BB_Long")',
  ].join('\n'),
}

test('all 3 preset Pine v6 strategies compile and backtest across 3 market regimes', () => {
  for (const [name, source] of Object.entries(PRESETS)) {
    const ast = compilePineStrategy(source)
    assert.ok(ast && Array.isArray(ast.body), `${name} AST valid`)
    for (const regime of ['trend', 'range', 'vshape']) {
      const bars = generateSampleBars(regime)
      const res = runPineStrategyBacktest({ bars, compiledAst: ast })
      assert.equal(res.range.bars, 260)
      assert.equal(res.equity.length, 260)
      assert.equal(res.buyHold.length, 260)
      assert.ok(Number.isFinite(res.summary.finalEquity), `${name}/${regime} finalEquity finite`)
      const markers = buildPineTradeMarkers(res.trades, bars.map((b) => b.date), res.summary.openPosition)
      assert.ok(Array.isArray(markers))
      for (const m of markers) {
        if (m.type === 'box') {
          assert.ok(Number.isInteger(m.entryIdx) && Number.isInteger(m.exitIdx))
        } else {
          assert.ok(m.type === 'buy' || m.type === 'sell')
          assert.ok(Number.isInteger(m.idx))
        }
      }
      console.log(`[PASS] ${name}/${regime}: trades=${res.summary.trades}, ret=${res.summary.totalReturnPct}%, bh=${res.summary.buyHoldReturnPct}%, markers=${markers.length}, bh0=${JSON.stringify(res.buyHold[0])}`)
    }
  }
})

test('exports non-empty AI prompt template and valid index.html playground', () => {
  assert.ok(PINE_AI_PROMPT_TEMPLATE.includes('//@version=6'))
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8')
  assert.ok(html.includes('./src/index.mjs'))
})
