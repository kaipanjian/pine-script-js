<div align="center">

<br/>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/logo-horizontal-white.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/logo-horizontal-black.png">
  <img alt="开盘见 · KaiPanJian" src="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/logo-horizontal-black.png" width="220">
</picture>

# `pine-script-js` · 免费开源 TradingView Pine Script v6 策略回测引擎 & 在线演练场

**纯 JavaScript 零依赖 · 浏览器免登录直接运行 · 支持 A 股 / 美股 / 加密货币 K 线本地因果回测、买卖点标注、净值曲线与 AI 生成策略代码**

*Free open-source TradingView Pine Script v6 strategy compiler, causal backtesting engine, and interactive online playground in pure zero-dependency JavaScript (Browser & Node.js).*

<br/>

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-16A34A?style=flat-square)](./package.json)
[![Pine Script v6](https://img.shields.io/badge/Pine_Script-v6_Subset-2563EB?style=flat-square)](#-支持的-pine-script-v6-语法与指标)
[![Live Playground](https://img.shields.io/badge/Live_Demo-GitHub_Pages-EA580C?style=flat-square)](https://kaipanjian.github.io/pine-script-js/)
[![Built by KaiPanJian](https://img.shields.io/badge/Built_by-%E5%BC%80%E7%9B%98%E8%A7%81-111827?style=flat-square)](https://kaipanjian.cn)
[![微信交流群](https://img.shields.io/badge/%E5%BE%AE%E4%BF%A1%E4%BA%A4%E6%B5%81%E7%BE%A4-%E5%BC%80%E7%9B%98%E8%A7%81%E9%87%8F%E5%8C%96-07C160?style=flat-square&logo=wechat&logoColor=white)](#交流群与赞助支持)
[![赞赏支持](https://img.shields.io/badge/%E8%B5%9E%E8%B5%8F%E6%94%AF%E6%8C%81-Sponsor-F59E0B?style=flat-square)](#交流群与赞助支持)

<br/>
<br/>

<a href="https://kaipanjian.github.io/pine-script-js/">
  <img src="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/pine-playground-demo.png" alt="pine-script-js 在线交互式回测演练场" width="840" />
</a>

<sub>👆 <b>点击上方截图立即进入免登录在线演练场</b>（支持在线改 Pine v6 代码、3ms 秒级回测、实时查看 K 线买卖点与净值对比曲线）</sub>

</div>

---

## 核心亮点 · Highlights

- **真正零依赖，单文件纯 ESM**：不依赖任何第三方 npm 包、WASM 或云端服务器，在浏览器和 Node.js 18+ 中直接 `import` 运行。
- **完整词法分析 + AST 编译 + 严格因果撮合**：支持先编译后复用（`compilePineStrategy`），逐根 K 线因果推进，支持手续费、滑点、次日开盘成交 / 收盘成交、止盈止损（`strategy.exit`）与资金曲线 / 买入持有对比。
- **开箱即用的可视化 Playground**：仓库自带纯静态 [index.html](./index.html) 交互式回测演练场，开启 GitHub Pages 即可在线写 Pine 策略、看 K 线买卖点与净值曲线。
- **内置 AI 写策略提示词模板**：导出 `PINE_AI_PROMPT_TEMPLATE`，直接喂给任意大模型即可生成可直接运行的 Pine Script v6 策略代码。

---

## 快速开始 · Quick Start

### Node.js / ESM

```js
import {
  DEFAULT_PINE_STRATEGY_SOURCE,
  compilePineStrategy,
  runPineStrategyBacktest,
  buildPineTradeMarkers,
} from './src/index.mjs'

const bars = [
  { date: '2025-01-02', open: 10.0, high: 10.4, low: 9.8, close: 10.2, volume: 120000 },
  // ... 更多日 K 线数据（至少 5 根）
]

// 1. 编译 Pine Script v6 源码为 AST（可缓存复用）
const compiledAst = compilePineStrategy(DEFAULT_PINE_STRATEGY_SOURCE)

// 2. 执行回测
const result = runPineStrategyBacktest({
  bars,
  compiledAst,
  props: {
    initial_capital: 1000000,
    default_qty_type: 'percent_of_equity',
    default_qty_value: 30,
    commission_value: 0.03,
    slippage: 1,
  },
})

console.log(result.summary)
// => { initialCapital, finalEquity, netProfit, totalReturnPct, buyHoldReturnPct,
//      excessVsBuyHoldPct, maxDrawdownPct, winRatePct, trades, profitFactor, openPosition }

// 3. 生成 K 线图买卖点标记
const markers = buildPineTradeMarkers(
  result.trades,
  bars.map((b) => b.date),
  result.summary.openPosition,
)
```

### 本地打开交互式 Playground

直接用任意静态文件服务打开仓库根目录（例如 `npx serve .` 或 `python -m http.server`），访问 `index.html` 即可在线编辑 Pine 代码并实时查看 K 线买卖点与净值曲线。

---

## 支持的 Pine Script v6 语法与指标

- **声明与控制流**：`//@version=6`、`strategy(...)`、`var` 持久状态、自定义函数、`if / else if / else`、`for ... to ... by`、三元表达式、历史回溯下标 `series[n]`
- **参数输入**：`input.int`、`input.float`、`input.bool`、`input.string`
- **内置序列**：`open`、`high`、`low`、`close`、`volume`、`hl2`、`hlc3`、`ohlc4`、`hlcc4`、`bar_index`、`time`
- **技术指标 (`ta.*`)**：
  - 均线：`ta.sma`、`ta.ema`、`ta.rma`、`ta.wma`、`ta.vwma`
  - 动量与震荡：`ta.rsi`、`ta.macd`、`ta.cci`、`ta.stoch`、`ta.change`、`ta.roc`
  - 波动与通道：`ta.atr`、`ta.bb`、`ta.stdev`、`ta.supertrend`
  - 极值与交叉：`ta.highest`、`ta.lowest`、`ta.crossover`、`ta.crossunder`
- **数学与空值**：`math.abs` / `max` / `min` / `round` / `floor` / `ceil` / `sqrt` / `pow` / `log`、`na()`、`nz()`
- **交易指令与状态**：`strategy.entry`、`strategy.close`、`strategy.close_all`、`strategy.exit`（止损 `stop` / 止盈 `limit`）、`strategy.position_size`、`strategy.position_avg_price`、`strategy.equity`

---

## 交流群与赞助支持

欢迎扫码加入 **开盘见量化交流群** 分享你的 Pine Script 策略、反馈缺失函数或交流 A 股量化回测经验。如果本项目对你有帮助，欢迎点个 **Star ⭐** 或扫码请作者喝杯咖啡 ☕，助力我们持续开源更多引擎！

<div align="center">

| 💬 微信交流群 · 开盘见量化交流群 | 💚 微信赞赏支持 | 💙 支付宝赞赏支持 |
| :---: | :---: | :---: |
| <img src="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/wechat-group.png" alt="开盘见量化交流群二维码" width="210" /> | <img src="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/sponsor-wechat.jpg" alt="微信赞赏支持" width="210" /> | <img src="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/sponsor-alipay.jpg" alt="支付宝赞赏支持" width="210" /> |
| 扫码进群交流 Pine 策略与量化回测<br/><sub>若群码过期，请提 Issue 或访问 [kaipanjian.cn](https://kaipanjian.cn)</sub> | 微信扫码请作者喝杯咖啡 ☕<br/><sub>支持持续维护与更多开源发布</sub> | 支付宝扫码请作者喝杯咖啡 ☕<br/><sub>支持持续维护与更多开源发布</sub> |

</div>

---

## Built by 开盘见 · KaiPanJian

`pine-script-js` 提供的是通用、离线的 Pine Script v6 编译与本地回测引擎，**不含**全市场历史复权行情与实时盘中扫描。

如果你想直接在全 A 股真实历史与实时行情上用 AI 生成策略、一键回测并联动主线热力与资金流盯盘，欢迎体验 **[开盘见 (https://kaipanjian.cn)](https://kaipanjian.cn)**：

<div align="center">
  <a href="https://kaipanjian.cn">
    <img src="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/kaipanjian-dashboard.png" alt="开盘见看盘工作台实景" width="430" />
  </a>
  <a href="https://kaipanjian.cn">
    <img src="https://raw.githubusercontent.com/kaipanjian/.github/main/assets/kaipanjian-heatmap.png" alt="开盘见主线雷达实景" width="430" />
  </a>
</div>

- **AI 策略回测 & 策略实验室**：一句话生成 Pine 策略，在全 A 股标的 K 线上秒级回测、直观渲染买卖点
- **看盘工作台 & 主线热力**：指数、资金、情绪、连板梯队与主线扩散同屏对照
- **分时回放舱 & K 线实战营**：历史交易日分钟级重放 + 双盲模拟训练
- **多端协同**：网页端即开即用，支持桌面 / Android 客户端同步

---

## 免责声明 & License

- 本项目基于 **MIT License** 开源，仅用于量化策略回测技术研究与工程交流，不构成任何证券投资建议。
