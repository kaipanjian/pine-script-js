const MINTICK = 0.01

export const DEFAULT_PINE_BROKER_PROPS = Object.freeze({
  initial_capital: 1000000,
  default_qty_type: 'percent_of_equity',
  default_qty_value: 20,
  commission_type: 'percent',
  commission_value: 0.03,
  slippage: 1,
  order_execution_delay: true,
  process_orders_on_close: false,
})

export const DEFAULT_PINE_STRATEGY_SOURCE = [
  '//@version=6',
  'strategy("双均线趋势回测", overlay=true, initial_capital=1000000, default_qty_type=strategy.percent_of_equity, default_qty_value=30, commission_type=strategy.commission.percent, commission_value=0.03)',
  '',
  'fastLen = input.int(10, "快线周期", minval=2)',
  'slowLen = input.int(30, "慢线周期", minval=3)',
  'stopLossPct = input.float(6.0, "止损百分比(%)", minval=0.5)',
  'takeProfitPct = input.float(15.0, "止盈百分比(%)", minval=1.0)',
  '',
  'fastMa = ta.sma(close, fastLen)',
  'slowMa = ta.sma(close, slowLen)',
  '',
  'if ta.crossover(fastMa, slowMa)',
  '    strategy.entry("Long", strategy.long)',
  '',
  'if strategy.position_size > 0',
  '    stopPx = strategy.position_avg_price * (1 - stopLossPct / 100)',
  '    limitPx = strategy.position_avg_price * (1 + takeProfitPct / 100)',
  '    strategy.exit("ExitLong", from_entry="Long", stop=stopPx, limit=limitPx)',
  '',
  'if ta.crossunder(fastMa, slowMa)',
  '    strategy.close("Long")',
].join('\n')

export const PINE_AI_PROMPT_TEMPLATE = [
  '请为 A 股日K线编写一段可直接运行的 TradingView Pine Script v6 策略（必须使用 strategy(...)，不要使用纯 indicator(...)）。',
  '',
  '【语法与执行约束】',
  '1. 顶部声明 //@version=6，并使用 strategy("策略名称", overlay=true)。',
  '2. 仅使用单标的日线因果数据（open, high, low, close, volume, hl2, hlc3, ohlc4, bar_index）与内置函数：',
  '   - 参数输入：input.int / input.float / input.bool / input.string',
  '   - 技术指标：ta.sma, ta.ema, ta.rma, ta.wma, ta.vwma, ta.rsi, ta.macd, ta.atr, ta.bb, ta.stdev, ta.cci, ta.stoch, ta.supertrend, ta.highest, ta.lowest, ta.crossover, ta.crossunder, ta.change, ta.roc',
  '   - 数学与空值：math.abs/max/min/round/floor/ceil/sqrt/pow/log, na(), nz()',
  '   - 下单接口：strategy.entry, strategy.close, strategy.close_all, strategy.exit',
  '   - 仓位状态：strategy.position_size, strategy.position_avg_price, strategy.equity',
  '3. 禁止使用未来函数、负历史偏移（如 close[-1]）、request.security、import、matrix/map/array。',
  '4. A 股做多为主（仅使用 strategy.long 开仓，平仓使用 strategy.close 或 strategy.exit）。',
  '',
  '【我的策略需求】',
  '请在此处补充你的买入条件、卖出条件、止盈止损规则：',
].join('\n')

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key)
}

function isPineNa(v) {
  return v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v))
}

function pineTruthy(v) {
  if (isPineNa(v) || v === false || v === 0 || v === '') return false
  return true
}

function toFiniteNumber(v) {
  if (typeof v === 'boolean') return null
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function pineError(line, message) {
  const ln = Number.isInteger(line) && line > 0 ? line : 1
  const err = new Error(`第 ${ln} 行：${message}`)
  err.line = ln
  return err
}

export function extractStrategyTitle(source = '') {
  const m = /\bstrategy\s*\(\s*(?:title\s*=\s*)?(['"])([^'"]+)\1/.exec(String(source || ''))
  return m && m[2] && m[2].trim() ? m[2].trim() : ''
}

/* ---------------- Lexer & Logical Line Preprocessor ---------------- */

const KEYWORDS = new Set([
  'if', 'else', 'for', 'to', 'by', 'var', 'varip', 'and', 'or', 'not', 'true', 'false', 'na',
  'import', 'export', 'type', 'method', 'while', 'switch',
])

const TYPE_KEYWORDS = new Set(['int', 'float', 'bool', 'string', 'color'])

function stripLineComment(line) {
  let inQuote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuote) {
      if (ch === '\\') {
        i += 1
      } else if (ch === inQuote) {
        inQuote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch
      continue
    }
    if (ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i)
    }
  }
  return line
}

function measureIndent(rawLine) {
  let count = 0
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]
    if (ch === ' ') count += 1
    else if (ch === '\t') count += 4
    else break
  }
  return count
}

function buildLogicalLines(source) {
  const rawLines = String(source || '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let accText = ''
  let accLine = 1
  let accIndent = 0
  let depth = 0
  let inQuote = ''

  const scanBalance = (segment, lineNo) => {
    for (let i = 0; i < segment.length; i++) {
      const ch = segment[i]
      if (inQuote) {
        if (ch === '\\') i += 1
        else if (ch === inQuote) inQuote = ''
        continue
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch
      } else if (ch === '(' || ch === '[') {
        depth += 1
      } else if (ch === ')' || ch === ']') {
        depth -= 1
        if (depth < 0) throw pineError(lineNo, '括号或方括号不匹配')
      }
    }
  }

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1
    const cleaned = stripLineComment(rawLines[idx])
    const trimmed = cleaned.trim()
    if (!trimmed) continue

    if (!accText) {
      accLine = lineNo
      accIndent = measureIndent(cleaned)
      accText = trimmed
    } else {
      accText += ' ' + trimmed
    }
    scanBalance(trimmed, lineNo)

    const endsWithContinuation = /(?:[,+\-*/%?:=]|=>|\band|\bor|\bnot)$/.test(trimmed)
    if (depth === 0 && !inQuote && !endsWithContinuation) {
      out.push({ line: accLine, indent: accIndent, text: accText })
      accText = ''
    }
  }

  if (inQuote) throw pineError(accLine, '字符串引号未闭合')
  if (depth !== 0) throw pineError(accLine, '括号或方括号未闭合')
  if (accText) out.push({ line: accLine, indent: accIndent, text: accText })
  return out
}

function tokenizeLine(text, lineNo) {
  const tokens = []
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t') {
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let val = ''
      i += 1
      while (i < n && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < n) {
          const next = text[i + 1]
          val += next === 'n' ? '\n' : next === 't' ? '\t' : next
          i += 2
        } else {
          val += text[i]
          i += 1
        }
      }
      if (i >= n) throw pineError(lineNo, '字符串引号未闭合')
      i += 1
      tokens.push({ type: 'string', value: val, line: lineNo })
      continue
    }
    if (ch === '#') {
      let hex = '#'
      i += 1
      while (i < n && /[0-9a-fA-F]/.test(text[i])) {
        hex += text[i]
        i += 1
      }
      if (hex.length !== 7 && hex.length !== 9) {
        throw pineError(lineNo, `无效的颜色字面量 "${hex}"`)
      }
      tokens.push({ type: 'string', value: hex, line: lineNo })
      continue
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && text[i + 1] >= '0' && text[i + 1] <= '9')) {
      let numStr = ''
      while (i < n && ((text[i] >= '0' && text[i] <= '9') || text[i] === '.')) {
        numStr += text[i]
        i += 1
      }
      if (i < n && (text[i] === 'e' || text[i] === 'E')) {
        numStr += text[i]
        i += 1
        if (i < n && (text[i] === '+' || text[i] === '-')) {
          numStr += text[i]
          i += 1
        }
        while (i < n && text[i] >= '0' && text[i] <= '9') {
          numStr += text[i]
          i += 1
        }
      }
      const num = Number(numStr)
      if (!Number.isFinite(num)) throw pineError(lineNo, `无效的数字 "${numStr}"`)
      tokens.push({ type: 'number', value: num, line: lineNo })
      continue
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let id = ''
      while (i < n && ((text[i] >= 'a' && text[i] <= 'z') || (text[i] >= 'A' && text[i] <= 'Z') || (text[i] >= '0' && text[i] <= '9') || text[i] === '_')) {
        id += text[i]
        i += 1
      }
      if (KEYWORDS.has(id)) {
        tokens.push({ type: 'kw', value: id, line: lineNo })
      } else {
        tokens.push({ type: 'id', value: id, line: lineNo })
      }
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === ':=' || two === '+=' || two === '-=' || two === '*=' || two === '/=' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '=>') {
      tokens.push({ type: 'op', value: two, line: lineNo })
      i += 2
      continue
    }
    if ('+-*/%<>?:=,().[]'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, line: lineNo })
      i += 1
      continue
    }
    throw pineError(lineNo, `无法解析字符 "${ch}"`)
  }
  return tokens
}

/* ---------------- Parser ---------------- */

const UNSUPPORTED_NAMESPACES = new Set([
  'request', 'matrix', 'map', 'array', 'table', 'line', 'box', 'label', 'polyline', 'linefill', 'chart', ' ticker', 'ticker', 'runtime', 'log',
])

function createCompilerIds() {
  let nextCallId = 1
  let nextSubId = 1
  return {
    callId: () => nextCallId++,
    subId: () => nextSubId++,
  }
}

function parseExpressionTokens(tokens, startPos, lineNo, ids) {
  let pos = startPos

  const peek = (offset = 0) => tokens[pos + offset] || null
  const matchOp = (val) => {
    const t = peek()
    if (t && t.type === 'op' && t.value === val) {
      pos += 1
      return true
    }
    return false
  }
  const matchKw = (val) => {
    const t = peek()
    if (t && t.type === 'kw' && t.value === val) {
      pos += 1
      return true
    }
    return false
  }
  const expectOp = (val, msg) => {
    if (!matchOp(val)) throw pineError(lineNo, msg || `缺少 "${val}"`)
  }

  function parseTernary() {
    const cond = parseOr()
    if (matchOp('?')) {
      const consequent = parseTernary()
      expectOp(':', '三元表达式缺少 ":"')
      const alternate = parseTernary()
      return { type: 'Ternary', cond, consequent, alternate, line: lineNo }
    }
    return cond
  }

  function parseOr() {
    let left = parseAnd()
    while (matchKw('or')) {
      const right = parseAnd()
      left = { type: 'Logical', op: 'or', left, right, line: lineNo }
    }
    return left
  }

  function parseAnd() {
    let left = parseNot()
    while (matchKw('and')) {
      const right = parseNot()
      left = { type: 'Logical', op: 'and', left, right, line: lineNo }
    }
    return left
  }

  function parseNot() {
    if (matchKw('not')) {
      return { type: 'Unary', op: 'not', arg: parseNot(), line: lineNo }
    }
    return parseComparison()
  }

  function parseComparison() {
    let left = parseAdditive()
    for (;;) {
      const t = peek()
      if (t && t.type === 'op' && (t.value === '==' || t.value === '!=' || t.value === '<' || t.value === '<=' || t.value === '>' || t.value === '>=')) {
        pos += 1
        const right = parseAdditive()
        left = { type: 'Binary', op: t.value, left, right, line: lineNo }
      } else {
        break
      }
    }
    return left
  }

  function parseAdditive() {
    let left = parseMultiplicative()
    for (;;) {
      const t = peek()
      if (t && t.type === 'op' && (t.value === '+' || t.value === '-')) {
        pos += 1
        const right = parseMultiplicative()
        left = { type: 'Binary', op: t.value, left, right, line: lineNo }
      } else {
        break
      }
    }
    return left
  }

  function parseMultiplicative() {
    let left = parseUnary()
    for (;;) {
      const t = peek()
      if (t && t.type === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        pos += 1
        const right = parseUnary()
        left = { type: 'Binary', op: t.value, left, right, line: lineNo }
      } else {
        break
      }
    }
    return left
  }

  function parseUnary() {
    const t = peek()
    if (t && t.type === 'op' && (t.value === '+' || t.value === '-')) {
      pos += 1
      return { type: 'Unary', op: t.value, arg: parseUnary(), line: lineNo }
    }
    return parsePostfix()
  }

  function parseQualifiedName(firstId) {
    let parts = [firstId]
    while (peek() && peek().type === 'op' && peek().value === '.') {
      const next = peek(1)
      if (!next || (next.type !== 'id' && next.type !== 'kw')) {
        throw pineError(lineNo, `"${parts.join('.')}" 后属性名无效`)
      }
      pos += 2
      parts.push(next.value)
    }
    const root = parts[0]
    if (UNSUPPORTED_NAMESPACES.has(root)) {
      if (root === 'request') {
        throw pineError(lineNo, `当前内置引擎不支持 ${parts.join('.')} 跨周期/跨标的请求`)
      }
      throw pineError(lineNo, `当前内置引擎不支持 ${root}.* 运行时对象`)
    }
    return parts.join('.')
  }

  function parseCallArgs() {
    const args = []
    const kwargs = {}
    if (matchOp(')')) return { args, kwargs }
    for (;;) {
      const first = peek()
      const second = peek(1)
      if (first && (first.type === 'id' || first.type === 'kw') && second && second.type === 'op' && second.value === '=') {
        pos += 2
        kwargs[first.value] = parseTernary()
      } else {
        if (Object.keys(kwargs).length > 0) {
          throw pineError(lineNo, '函数调用中位置参数不能出现在命名参数之后')
        }
        args.push(parseTernary())
      }
      if (matchOp(',')) continue
      expectOp(')', '函数调用缺少 ")"')
      break
    }
    return { args, kwargs }
  }

  function parsePrimary() {
    const t = peek()
    if (!t) throw pineError(lineNo, '表达式不完整')
    if (t.type === 'number') {
      pos += 1
      return { type: 'Literal', value: t.value, line: lineNo }
    }
    if (t.type === 'string') {
      pos += 1
      return { type: 'Literal', value: t.value, line: lineNo }
    }
    if (t.type === 'kw') {
      if (t.value === 'true') {
        pos += 1
        return { type: 'Literal', value: true, line: lineNo }
      }
      if (t.value === 'false') {
        pos += 1
        return { type: 'Literal', value: false, line: lineNo }
      }
      if (t.value === 'na') {
        pos += 1
        if (matchOp('(')) {
          const { args } = parseCallArgs()
          return { type: 'Call', callee: 'na', args, kwargs: {}, callId: ids.callId(), line: lineNo }
        }
        return { type: 'Literal', value: null, line: lineNo }
      }
      throw pineError(lineNo, `关键字 "${t.value}" 不能直接作为表达式使用`)
    }
    if (t.type === 'op' && t.value === '(') {
      pos += 1
      const inner = parseTernary()
      expectOp(')', '括号未闭合')
      return inner
    }
    if (t.type === 'op' && t.value === '[') {
      pos += 1
      const items = []
      if (!matchOp(']')) {
        for (;;) {
          items.push(parseTernary())
          if (matchOp(',')) continue
          expectOp(']', '数组/元组缺少 "]"')
          break
        }
      }
      return { type: 'Tuple', items, line: lineNo }
    }
    if (t.type === 'id') {
      pos += 1
      if (TYPE_KEYWORDS.has(t.value) && peek() && peek().type === 'op' && peek().value === '(') {
        pos += 1
        const { args } = parseCallArgs()
        return { type: 'Call', callee: t.value, args, kwargs: {}, callId: ids.callId(), line: lineNo }
      }
      const qualified = parseQualifiedName(t.value)
      if (matchOp('(')) {
        const { args, kwargs } = parseCallArgs()
        return { type: 'Call', callee: qualified, args, kwargs, callId: ids.callId(), line: lineNo }
      }
      return { type: 'Identifier', name: qualified, line: lineNo }
    }
    throw pineError(lineNo, `意外的符号 "${t.value}"`)
  }

  function parsePostfix() {
    let expr = parsePrimary()
    while (matchOp('[')) {
      const offsetExpr = parseTernary()
      expectOp(']', '历史偏移缺少 "]"')
      if (offsetExpr.type === 'Unary' && offsetExpr.op === '-' && offsetExpr.arg.type === 'Literal' && offsetExpr.arg.value > 0) {
        throw pineError(lineNo, '禁止使用负历史偏移访问未来K线数据')
      }
      expr = { type: 'Subscript', target: expr, offset: offsetExpr, subId: ids.subId(), line: lineNo }
    }
    return expr
  }

  const expr = parseTernary()
  return { expr, nextPos: pos }
}

function splitCommaStatements(tokens) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'op' && (t.value === '(' || t.value === '[')) depth += 1
    else if (t.type === 'op' && (t.value === ')' || t.value === ']')) depth -= 1
    else if (depth === 0 && t.type === 'op' && t.value === ',') {
      const nextSlice = tokens.slice(i + 1)
      const hasTopAssign = nextSlice.some((nt, idx) => {
        if (nt.type === 'op' && (nt.value === '(' || nt.value === '[')) return false
        return idx === 1 && nt.type === 'op' && (nt.value === '=' || nt.value === ':=' || nt.value === '+=' || nt.value === '-=' || nt.value === '*=' || nt.value === '/=')
      })
      if (hasTopAssign) {
        parts.push(tokens.slice(start, i))
        start = i + 1
      }
    }
  }
  parts.push(tokens.slice(start))
  return parts.filter((p) => p.length > 0)
}

function parseSingleLineStatement(tokens, lineNo, ids) {
  const first = tokens[0]
  if (!first) return null

  if (first.type === 'kw') {
    if (first.value === 'import') throw pineError(lineNo, '当前内置引擎不支持 import 外部库')
    if (first.value === 'export') throw pineError(lineNo, '当前内置引擎不支持 export 库定义')
    if (first.value === 'type' || first.value === 'method') {
      throw pineError(lineNo, `当前内置引擎不支持自定义 ${first.value} 声明`)
    }
    if (first.value === 'while' || first.value === 'switch') {
      throw pineError(lineNo, `当前内置引擎暂不支持 ${first.value} 语句，请改用 if / for`)
    }
  }

  // User helper function: fn(a, b = 1) => expr
  let arrowIdx = -1
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'op' && (t.value === '(' || t.value === '[')) depth += 1
    else if (t.type === 'op' && (t.value === ')' || t.value === ']')) depth -= 1
    else if (depth === 0 && t.type === 'op' && t.value === '=>') {
      arrowIdx = i
      break
    }
  }
  if (arrowIdx > 0) {
    if (tokens[0].type !== 'id' || !tokens[1] || tokens[1].value !== '(' || tokens[arrowIdx - 1].value !== ')') {
      throw pineError(lineNo, '自定义函数声明格式无效，应为 fn(a, b) => 表达式')
    }
    const fnName = tokens[0].value
    const params = []
    let p = 2
    while (p < arrowIdx - 1) {
      let paramTok = tokens[p]
      if (paramTok.type === 'id' && TYPE_KEYWORDS.has(paramTok.value) && tokens[p + 1] && tokens[p + 1].type === 'id') {
        p += 1
        paramTok = tokens[p]
      }
      if (!paramTok || paramTok.type !== 'id') throw pineError(lineNo, `函数 "${fnName}" 参数名无效`)
      p += 1
      let defaultExpr = null
      if (tokens[p] && tokens[p].type === 'op' && tokens[p].value === '=') {
        p += 1
        const parsedDef = parseExpressionTokens(tokens, p, lineNo, ids)
        defaultExpr = parsedDef.expr
        p = parsedDef.nextPos
      }
      params.push({ name: paramTok.value, defaultExpr })
      if (tokens[p] && tokens[p].type === 'op' && tokens[p].value === ',') {
        p += 1
      } else if (p < arrowIdx - 1) {
        throw pineError(lineNo, `函数 "${fnName}" 参数列表语法错误`)
      }
    }
    const bodyTokens = tokens.slice(arrowIdx + 1)
    if (!bodyTokens.length) throw pineError(lineNo, `函数 "${fnName}" 缺少返回表达式（当前仅支持单行表达式函数）`)
    const parsedBody = parseExpressionTokens(bodyTokens, 0, lineNo, ids)
    if (parsedBody.nextPos !== bodyTokens.length) {
      throw pineError(lineNo, `函数 "${fnName}" 返回表达式存在多余内容`)
    }
    return { type: 'FuncDecl', name: fnName, params, body: parsedBody.expr, line: lineNo }
  }

  // Tuple destructuring: [a, b, c] = expr
  if (first.type === 'op' && first.value === '[') {
    let closeBracket = -1
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i].type === 'op' && tokens[i].value === ']') {
        closeBracket = i
        break
      }
    }
    if (closeBracket > 1 && tokens[closeBracket + 1] && tokens[closeBracket + 1].type === 'op' && (tokens[closeBracket + 1].value === '=' || tokens[closeBracket + 1].value === ':=')) {
      const names = []
      for (let i = 1; i < closeBracket; i++) {
        const t = tokens[i]
        if (t.type === 'op' && t.value === ',') continue
        if (t.type !== 'id') throw pineError(lineNo, '元组解构左侧必须是变量名')
        names.push(t.value)
      }
      const assignOp = tokens[closeBracket + 1].value
      const parsedRhs = parseExpressionTokens(tokens, closeBracket + 2, lineNo, ids)
      if (parsedRhs.nextPos !== tokens.length) throw pineError(lineNo, '元组赋值右侧存在多余内容')
      return { type: 'TupleAssign', names, op: assignOp, expr: parsedRhs.expr, line: lineNo }
    }
  }

  // Variable declaration or assignment: [var|varip] [type] id (= | := | += | -= | *= | /=) expr
  let cursor = 0
  let isPersistent = false
  if (tokens[cursor] && tokens[cursor].type === 'kw' && (tokens[cursor].value === 'var' || tokens[cursor].value === 'varip')) {
    isPersistent = true
    cursor += 1
  }
  if (
    tokens[cursor] &&
    tokens[cursor].type === 'id' &&
    TYPE_KEYWORDS.has(tokens[cursor].value) &&
    tokens[cursor + 1] &&
    tokens[cursor + 1].type === 'id'
  ) {
    cursor += 1
  }
  if (
    tokens[cursor] &&
    tokens[cursor].type === 'id' &&
    tokens[cursor + 1] &&
    tokens[cursor + 1].type === 'op' &&
    (tokens[cursor + 1].value === '=' ||
      tokens[cursor + 1].value === ':=' ||
      tokens[cursor + 1].value === '+=' ||
      tokens[cursor + 1].value === '-=' ||
      tokens[cursor + 1].value === '*=' ||
      tokens[cursor + 1].value === '/=')
  ) {
    const varName = tokens[cursor].value
    const op = tokens[cursor + 1].value
    const parsedRhs = parseExpressionTokens(tokens, cursor + 2, lineNo, ids)
    if (parsedRhs.nextPos !== tokens.length) {
      throw pineError(lineNo, `变量 "${varName}" 赋值表达式后存在未识别内容`)
    }
    return {
      type: 'Assign',
      name: varName,
      op,
      persistent: isPersistent,
      expr: parsedRhs.expr,
      line: lineNo,
    }
  }
  if (isPersistent) {
    throw pineError(lineNo, 'var 变量声明格式错误')
  }

  const parsedExpr = parseExpressionTokens(tokens, 0, lineNo, ids)
  if (parsedExpr.nextPos !== tokens.length) {
    const extra = tokens[parsedExpr.nextPos]
    throw pineError(lineNo, `意外的语法符号 "${extra.value}"`)
  }
  return { type: 'ExprStmt', expr: parsedExpr.expr, line: lineNo }
}

function parseBlock(lines, startIndex, baseIndent, ids) {
  const body = []
  let idx = startIndex

  while (idx < lines.length) {
    const row = lines[idx]
    if (row.indent < baseIndent) break
    if (row.indent > baseIndent) {
      throw pineError(row.line, '缩进层级不匹配，请检查代码块缩进')
    }

    const tokens = tokenizeLine(row.text, row.line)
    if (!tokens.length) {
      idx += 1
      continue
    }

    const first = tokens[0]

    // if (...)
    if (first.type === 'kw' && first.value === 'if') {
      const parsedCond = parseExpressionTokens(tokens, 1, row.line, ids)
      if (parsedCond.nextPos !== tokens.length) {
        throw pineError(row.line, 'if 条件表达式后存在未识别内容')
      }
      idx += 1
      if (idx >= lines.length || lines[idx].indent <= baseIndent) {
        throw pineError(row.line, 'if 语句缺少缩进代码块')
      }
      const subThen = parseBlock(lines, idx, lines[idx].indent, ids)
      idx = subThen.nextIndex
      const branches = [{ cond: parsedCond.expr, body: subThen.body, line: row.line }]
      let elseBody = null

      while (idx < lines.length && lines[idx].indent === baseIndent) {
        const nextRow = lines[idx]
        const nextTokens = tokenizeLine(nextRow.text, nextRow.line)
        if (!nextTokens.length || nextTokens[0].type !== 'kw' || nextTokens[0].value !== 'else') break
        if (nextTokens[1] && nextTokens[1].type === 'kw' && nextTokens[1].value === 'if') {
          const parsedElif = parseExpressionTokens(nextTokens, 2, nextRow.line, ids)
          if (parsedElif.nextPos !== nextTokens.length) {
            throw pineError(nextRow.line, 'else if 条件表达式后存在未识别内容')
          }
          idx += 1
          if (idx >= lines.length || lines[idx].indent <= baseIndent) {
            throw pineError(nextRow.line, 'else if 语句缺少缩进代码块')
          }
          const subElif = parseBlock(lines, idx, lines[idx].indent, ids)
          idx = subElif.nextIndex
          branches.push({ cond: parsedElif.expr, body: subElif.body, line: nextRow.line })
        } else {
          if (nextTokens.length > 1) {
            throw pineError(nextRow.line, 'else 后不应有其他表达式')
          }
          idx += 1
          if (idx >= lines.length || lines[idx].indent <= baseIndent) {
            throw pineError(nextRow.line, 'else 语句缺少缩进代码块')
          }
          const subElse = parseBlock(lines, idx, lines[idx].indent, ids)
          idx = subElse.nextIndex
          elseBody = subElse.body
          break
        }
      }
      body.push({ type: 'If', branches, elseBody, line: row.line })
      continue
    }

    if (first.type === 'kw' && first.value === 'else') {
      throw pineError(row.line, 'else 缺少配对的 if 语句')
    }

    // for i = start to end [by step]
    if (first.type === 'kw' && first.value === 'for') {
      if (!tokens[1] || tokens[1].type !== 'id' || !tokens[2] || tokens[2].value !== '=') {
        throw pineError(row.line, 'for 循环语法应为 for i = 起始值 to 结束值 [by 步长]')
      }
      const iterVar = tokens[1].value
      let toIdx = -1
      let byIdx = -1
      let d = 0
      for (let k = 3; k < tokens.length; k++) {
        const tk = tokens[k]
        if (tk.type === 'op' && (tk.value === '(' || tk.value === '[')) d += 1
        else if (tk.type === 'op' && (tk.value === ')' || tk.value === ']')) d -= 1
        else if (d === 0 && tk.type === 'kw' && tk.value === 'to' && toIdx < 0) toIdx = k
        else if (d === 0 && tk.type === 'kw' && tk.value === 'by' && toIdx > 0 && byIdx < 0) byIdx = k
      }
      if (toIdx < 0) throw pineError(row.line, 'for 循环缺少 "to" 关键字')
      const startTokens = tokens.slice(3, toIdx)
      const endTokens = byIdx > 0 ? tokens.slice(toIdx + 1, byIdx) : tokens.slice(toIdx + 1)
      const stepTokens = byIdx > 0 ? tokens.slice(byIdx + 1) : null
      if (!startTokens.length || !endTokens.length || (stepTokens && !stepTokens.length)) {
        throw pineError(row.line, 'for 循环区间表达式不完整')
      }
      const parsedStart = parseExpressionTokens(startTokens, 0, row.line, ids)
      const parsedEnd = parseExpressionTokens(endTokens, 0, row.line, ids)
      const parsedStep = stepTokens ? parseExpressionTokens(stepTokens, 0, row.line, ids) : null
      if (
        parsedStart.nextPos !== startTokens.length ||
        parsedEnd.nextPos !== endTokens.length ||
        (parsedStep && parsedStep.nextPos !== stepTokens.length)
      ) {
        throw pineError(row.line, 'for 循环区间表达式语法错误')
      }
      idx += 1
      if (idx >= lines.length || lines[idx].indent <= baseIndent) {
        throw pineError(row.line, 'for 循环缺少缩进代码块')
      }
      const subLoop = parseBlock(lines, idx, lines[idx].indent, ids)
      idx = subLoop.nextIndex
      body.push({
        type: 'For',
        iterVar,
        startExpr: parsedStart.expr,
        endExpr: parsedEnd.expr,
        stepExpr: parsedStep ? parsedStep.expr : null,
        body: subLoop.body,
        line: row.line,
      })
      continue
    }

    const parts = splitCommaStatements(tokens)
    for (let p = 0; p < parts.length; p++) {
      const stmt = parseSingleLineStatement(parts[p], row.line, ids)
      if (stmt) body.push(stmt)
    }
    idx += 1
  }

  return { body, nextIndex: idx }
}

export function compilePineStrategy(source) {
  const text = String(source || '')
  if (!text.trim()) throw pineError(1, 'Pine 策略源码不能为空')

  const versionMatch = /\/\/@version\s*=\s*(\d+)/.exec(text)
  if (versionMatch) {
    const v = Number(versionMatch[1])
    if (v < 4 || v > 6) {
      throw pineError(1, `不支持的 Pine 版本 v${v}，请使用 //@version=6 或 //@version=5`)
    }
  }

  const lines = buildLogicalLines(text)
  if (!lines.length) throw pineError(1, 'Pine 策略源码不包含可执行语句')

  const ids = createCompilerIds()
  const baseIndent = lines[0].indent
  const { body, nextIndex } = parseBlock(lines, 0, baseIndent, ids)
  if (nextIndex < lines.length) {
    throw pineError(lines[nextIndex].line, '顶层缩进不一致')
  }

  let strategyNode = null
  let indicatorLine = 0
  for (let i = 0; i < body.length; i++) {
    const stmt = body[i]
    if (stmt.type === 'ExprStmt' && stmt.expr.type === 'Call') {
      if (stmt.expr.callee === 'strategy') strategyNode = stmt.expr
      if (stmt.expr.callee === 'indicator' || stmt.expr.callee === 'study') indicatorLine = stmt.line
    }
  }
  if (!strategyNode) {
    if (indicatorLine > 0) {
      throw pineError(indicatorLine, '策略回测仅支持 strategy(...) 脚本，不支持纯 indicator(...) 指标脚本')
    }
    throw pineError(lines[0].line, '缺少 strategy(...) 声明，请确认脚本为 Pine 策略')
  }

  return {
    version: versionMatch ? Number(versionMatch[1]) : 6,
    title: extractStrategyTitle(text) || '未命名策略',
    body,
    strategyNode,
  }
}

/* ---------------- Built-in Constants & Technical Indicators ---------------- */

const BUILTIN_CONSTANTS = Object.freeze({
  'math.pi': Math.PI,
  'math.e': Math.E,
  'math.phi': (1 + Math.sqrt(5)) / 2,
  'strategy.long': 'long',
  'strategy.short': 'short',
  'strategy.cash': 'cash',
  'strategy.percent_of_equity': 'percent_of_equity',
  'strategy.fixed': 'fixed',
  'strategy.commission.percent': 'percent',
  'strategy.commission.cash_per_order': 'cash_per_order',
  'strategy.commission.cash_per_contract': 'cash_per_contract',
  'syminfo.mintick': MINTICK,
  'syminfo.pointvalue': 1,
  'syminfo.currency': 'CNY',
  'barstate.isconfirmed': true,
  'barstate.ishistory': true,
  'barstate.isrealtime': false,
  'barstate.isnew': true,
})

const VISUAL_NOOP_FUNCS = new Set([
  'plot', 'plotshape', 'plotchar', 'plotarrow', 'plotbar', 'plotcandle',
  'hline', 'fill', 'bgcolor', 'barcolor', 'alertcondition', 'alert',
])

const BUILTIN_SERIES_NAMES = new Set([
  'open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'bar_index', 'time',
])

function isColorOrEnumConstant(name) {
  return (
    name.startsWith('color.') ||
    name.startsWith('shape.') ||
    name.startsWith('location.') ||
    name.startsWith('size.') ||
    name.startsWith('plot.') ||
    name.startsWith('hline.') ||
    name.startsWith('display.') ||
    name.startsWith('text.') ||
    name.startsWith('dayofweek.') ||
    name.startsWith('oca.') ||
    name.startsWith('scale.') ||
    name.startsWith(' extend.') ||
    name.startsWith('extend.') ||
    name.startsWith('xloc.') ||
    name.startsWith('yloc.') ||
    name.startsWith('format.')
  )
}

function computeRollingMean(arr, endIdx, len) {
  if (len <= 0 || endIdx + 1 < len) return null
  let sum = 0
  for (let i = endIdx - len + 1; i <= endIdx; i++) {
    const v = toFiniteNumber(arr[i])
    if (v === null) return null
    sum += v
  }
  return sum / len
}

function computeRollingWma(arr, endIdx, len) {
  if (len <= 0 || endIdx + 1 < len) return null
  let weighted = 0
  let denom = 0
  for (let k = 0; k < len; k++) {
    const v = toFiniteNumber(arr[endIdx - len + 1 + k])
    if (v === null) return null
    const w = k + 1
    weighted += v * w
    denom += w
  }
  return denom > 0 ? weighted / denom : null
}

function computeRollingStdev(arr, endIdx, len) {
  const mean = computeRollingMean(arr, endIdx, len)
  if (mean === null) return null
  let sq = 0
  for (let i = endIdx - len + 1; i <= endIdx; i++) {
    const diff = Number(arr[i]) - mean
    sq += diff * diff
  }
  return Math.sqrt(sq / len)
}

/* ---------------- Causal Backtester ---------------- */

function normalizeBarDate(bar) {
  const raw = String(bar?.tradeDate || bar?.date || '').trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10)
  const ts = Number(bar?.tradeTime ?? bar?.timestamp)
  if (Number.isFinite(ts) && ts > 0) {
    const ms = ts < 1e12 ? ts * 1000 : ts
    const d = new Date(ms + 8 * 3600000)
    if (Number.isFinite(d.getTime())) return d.toISOString().slice(0, 10)
  }
  return ''
}

function normalizeDailyBars(rawBars) {
  if (!Array.isArray(rawBars)) return []
  const out = []
  for (let i = 0; i < rawBars.length; i++) {
    const b = rawBars[i]
    if (!b || typeof b !== 'object') continue
    const open = Number(b.open)
    const high = Number(b.high)
    const low = Number(b.low)
    const close = Number(b.close)
    const volume = Number.isFinite(Number(b.volume)) ? Number(b.volume) : 0
    const date = normalizeBarDate(b)
    if (!date || ![open, high, low, close].every((v) => Number.isFinite(v) && v > 0) || high < low) continue
    const tsRaw = Number(b.tradeTime ?? b.timestamp)
    const timeMs = Number.isFinite(tsRaw) && tsRaw > 0
      ? (tsRaw < 1e12 ? tsRaw * 1000 : tsRaw)
      : (Date.parse(`${date}T15:00:00+08:00`) || 0)
    out.push({ date, timeMs, open, high, low, close, volume })
  }
  return out
}

export function runPineStrategyBacktest({ bars: rawBars, pineSource, compiledAst, props = {} } = {}) {
  let ast
  if (compiledAst != null) {
    if (
      typeof compiledAst !== 'object'
      || !Array.isArray(compiledAst.body)
      || !compiledAst.strategyNode
      || typeof compiledAst.strategyNode !== 'object'
    ) {
      throw pineError(1, '无效的预编译 Pine AST')
    }
    ast = compiledAst
  } else {
    ast = compilePineStrategy(pineSource)
  }
  const bars = normalizeDailyBars(rawBars)
  if (bars.length < 5) {
    throw new Error('有效日K线不足 5 根，无法执行策略回测')
  }

  const brokerConfig = {
    initialCapital: Math.max(100, Number(props.initial_capital) || DEFAULT_PINE_BROKER_PROPS.initial_capital),
    qtyType: String(props.default_qty_type || DEFAULT_PINE_BROKER_PROPS.default_qty_type),
    qtyValue: Math.max(0.0001, Number(props.default_qty_value) || DEFAULT_PINE_BROKER_PROPS.default_qty_value),
    commissionPct: Math.max(0, Number.isFinite(Number(props.commission_value)) ? Number(props.commission_value) : DEFAULT_PINE_BROKER_PROPS.commission_value),
    slippageTicks: Math.max(0, Math.trunc(Number.isFinite(Number(props.slippage)) ? Number(props.slippage) : DEFAULT_PINE_BROKER_PROPS.slippage)),
    orderDelay: props.order_execution_delay !== undefined ? Boolean(props.order_execution_delay) : true,
    processOnClose: Boolean(props.process_orders_on_close),
    scriptConfigured: false,
    explicitProps: props || {},
  }

  // Per-bar series buffers
  const nBars = bars.length
  const builtinSeries = {
    open: bars.map((b) => b.open),
    high: bars.map((b) => b.high),
    low: bars.map((b) => b.low),
    close: bars.map((b) => b.close),
    volume: bars.map((b) => b.volume),
    hl2: bars.map((b) => (b.high + b.low) / 2),
    hlc3: bars.map((b) => (b.high + b.low + b.close) / 3),
    ohlc4: bars.map((b) => (b.open + b.high + b.low + b.close) / 4),
    hlcc4: bars.map((b) => (b.high + b.low + b.close + b.close) / 4),
    bar_index: bars.map((_, idx) => idx),
    time: bars.map((b) => b.timeMs),
  }

  const varSeries = Object.create(null)
  const persistentVars = new Set()
  const userFuncs = Object.create(null)
  const callState = Object.create(null)
  const subscriptSeries = Object.create(null)

  const ensureVarBuffer = (name) => {
    if (!hasOwn(varSeries, name)) {
      varSeries[name] = new Array(nBars).fill(null)
    }
    return varSeries[name]
  }

  const getCallState = (callId, initFn) => {
    if (!hasOwn(callState, callId)) {
      callState[callId] = initFn()
    }
    return callState[callId]
  }

  // Broker state
  let cash = brokerConfig.initialCapital
  let posQty = 0 // > 0 long, < 0 short, 0 flat
  let posAvgPrice = 0
  let posEntryBar = -1
  let posEntryDate = ''
  let posEntryId = ''
  let posEntryCommission = 0
  let posPeakPrice = 0
  let posTroughPrice = Infinity
  let pendingOrders = []
  let activeExits = Object.create(null)
  const closedTrades = []
  const equityCurve = []

  const commissionFee = (notional) => notional * (brokerConfig.commissionPct / 100)
  const slipDelta = () => brokerConfig.slippageTicks * MINTICK

  const markEquityAt = (price) => {
    if (posQty === 0) return cash
    if (posQty > 0) return cash + posQty * price
    return cash - Math.abs(posQty) * price
  }

  const computeOrderQty = (explicitQty, fillPrice) => {
    const q = toFiniteNumber(explicitQty)
    if (q !== null && q > 0) return q
    const eq = Math.max(0, markEquityAt(fillPrice))
    if (brokerConfig.qtyType === 'fixed') {
      return brokerConfig.qtyValue
    }
    const budget = brokerConfig.qtyType === 'cash'
      ? Math.min(eq, brokerConfig.qtyValue)
      : eq * (brokerConfig.qtyValue / 100)
    if (!(budget > 0) || !(fillPrice > 0)) return 0
    const rawShares = budget / (fillPrice * (1 + brokerConfig.commissionPct / 100))
    return rawShares > 0 ? Number(rawShares.toFixed(4)) : 0
  }

  const closeCurrentPosition = (barIdx, rawExitPrice, qtyFraction = 1, reason = '') => {
    if (posQty === 0) return
    const frac = Math.min(1, Math.max(0, Number(qtyFraction) || 1))
    if (!(frac > 0)) return
    const dir = posQty > 0 ? 'long' : 'short'
    const closeAbsQty = frac >= 0.999999 ? Math.abs(posQty) : Math.abs(posQty) * frac
    const fillPrice = dir === 'long'
      ? Math.max(MINTICK, rawExitPrice - slipDelta())
      : rawExitPrice + slipDelta()
    const exitNotional = closeAbsQty * fillPrice
    const exitComm = commissionFee(exitNotional)
    const entryNotional = closeAbsQty * posAvgPrice
    const entryCommShare = posEntryCommission * (closeAbsQty / Math.abs(posQty))

    let grossPnl = 0
    if (dir === 'long') {
      cash += exitNotional - exitComm
      grossPnl = exitNotional - entryNotional
    } else {
      cash -= exitNotional + exitComm
      grossPnl = entryNotional - exitNotional
    }
    const netPnl = grossPnl - entryCommShare - exitComm
    const returnPct = entryNotional > 0 ? (netPnl / entryNotional) * 100 : 0

    closedTrades.push({
      tradeNo: closedTrades.length + 1,
      direction: dir,
      entryId: posEntryId || 'Entry',
      exitReason: reason || 'Exit',
      entryBar: posEntryBar,
      exitBar: barIdx,
      entryDate: posEntryDate,
      exitDate: bars[barIdx].date,
      entryPrice: Number(posAvgPrice.toFixed(4)),
      exitPrice: Number(fillPrice.toFixed(4)),
      qty: Number(closeAbsQty.toFixed(4)),
      pnl: Number(netPnl.toFixed(2)),
      returnPct: Number(returnPct.toFixed(2)),
    })

    const remaining = Math.abs(posQty) - closeAbsQty
    posEntryCommission = Math.max(0, posEntryCommission - entryCommShare)
    if (remaining <= 1e-7) {
      posQty = 0
      posAvgPrice = 0
      posEntryBar = -1
      posEntryDate = ''
      posEntryId = ''
      posEntryCommission = 0
      posPeakPrice = 0
      posTroughPrice = Infinity
      activeExits = Object.create(null)
    } else {
      posQty = dir === 'long' ? remaining : -remaining
    }
  }

  const openOrReversePosition = (barIdx, direction, rawPrice, requestedQty, entryId) => {
    const dir = direction === 'short' ? 'short' : 'long'
    if (posQty !== 0) {
      const currentDir = posQty > 0 ? 'long' : 'short'
      if (currentDir === dir) return
      closeCurrentPosition(barIdx, rawPrice, 1, `Reverse:${entryId}`)
    }
    const fillPrice = dir === 'long'
      ? rawPrice + slipDelta()
      : Math.max(MINTICK, rawPrice - slipDelta())
    const qty = computeOrderQty(requestedQty, fillPrice)
    if (!(qty > 0)) return
    const notional = qty * fillPrice
    const comm = commissionFee(notional)
    if (dir === 'long') {
      if (cash < notional + comm) {
        const affordable = cash / (fillPrice * (1 + brokerConfig.commissionPct / 100))
        if (!(affordable > 0)) return
        const adjNotional = affordable * fillPrice
        const adjComm = commissionFee(adjNotional)
        cash -= adjNotional + adjComm
        posQty = affordable
        posEntryCommission = adjComm
      } else {
        cash -= notional + comm
        posQty = qty
        posEntryCommission = comm
      }
    } else {
      cash += notional - comm
      posQty = -qty
      posEntryCommission = comm
    }
    posAvgPrice = fillPrice
    posEntryBar = barIdx
    posEntryDate = bars[barIdx].date
    posEntryId = entryId || (dir === 'long' ? 'Long' : 'Short')
    posPeakPrice = Math.max(fillPrice, bars[barIdx].high)
    posTroughPrice = Math.min(fillPrice, bars[barIdx].low)
  }

  const processPendingOrdersForBar = (barIdx) => {
    const bar = bars[barIdx]
    if (pendingOrders.length > 0) {
      const remainingOrders = []
      for (let i = 0; i < pendingOrders.length; i++) {
        const ord = pendingOrders[i]
        if (ord.kind === 'close_all') {
          closeCurrentPosition(barIdx, bar.open, 1, ord.comment || 'CloseAll')
          continue
        }
        if (ord.kind === 'close') {
          if (posQty !== 0 && (!ord.targetId || ord.targetId === posEntryId)) {
            closeCurrentPosition(barIdx, bar.open, ord.qtyPercent ? ord.qtyPercent / 100 : 1, ord.comment || ord.targetId || 'Close')
          }
          continue
        }
        if (ord.kind === 'entry') {
          const isLong = ord.direction !== 'short'
          let fillPx = null
          if (ord.stop != null && ord.limit == null) {
            if (isLong && bar.high >= ord.stop) fillPx = Math.max(bar.open, ord.stop)
            else if (!isLong && bar.low <= ord.stop) fillPx = Math.min(bar.open, ord.stop)
          } else if (ord.limit != null && ord.stop == null) {
            if (isLong && bar.low <= ord.limit) fillPx = Math.min(bar.open, ord.limit)
            else if (!isLong && bar.high >= ord.limit) fillPx = Math.max(bar.open, ord.limit)
          } else {
            fillPx = bar.open
          }
          if (fillPx != null) {
            openOrReversePosition(barIdx, ord.direction, fillPx, ord.qty, ord.id)
          }
          continue
        }
        remainingOrders.push(ord)
      }
      pendingOrders = remainingOrders
    }

    // Evaluate active strategy.exit stop/limit/trailing rules against bar [open, high, low]
    if (posQty !== 0) {
      posPeakPrice = Math.max(posPeakPrice, bar.high)
      posTroughPrice = Math.min(posTroughPrice, bar.low)
      const isLong = posQty > 0
      const exitKeys = Object.keys(activeExits)
      for (let k = 0; k < exitKeys.length; k++) {
        if (posQty === 0) break
        const rule = activeExits[exitKeys[k]]
        if (rule.fromEntry && rule.fromEntry !== posEntryId) continue
        let stopLevel = rule.stop
        if (rule.lossTicks != null) {
          const lossPx = isLong
            ? posAvgPrice - rule.lossTicks * MINTICK
            : posAvgPrice + rule.lossTicks * MINTICK
          stopLevel = stopLevel == null ? lossPx : (isLong ? Math.max(stopLevel, lossPx) : Math.min(stopLevel, lossPx))
        }
        if (rule.trailPoints != null) {
          const activation = isLong
            ? posAvgPrice + rule.trailPoints * MINTICK
            : posAvgPrice - rule.trailPoints * MINTICK
          const offset = (rule.trailOffset ?? rule.trailPoints) * MINTICK
          if (isLong && posPeakPrice >= activation) {
            const trailStop = posPeakPrice - offset
            stopLevel = stopLevel == null ? trailStop : Math.max(stopLevel, trailStop)
          } else if (!isLong && posTroughPrice <= activation) {
            const trailStop = posTroughPrice + offset
            stopLevel = stopLevel == null ? trailStop : Math.min(stopLevel, trailStop)
          }
        }

        let limitLevel = rule.limit
        if (rule.profitTicks != null) {
          const profPx = isLong
            ? posAvgPrice + rule.profitTicks * MINTICK
            : posAvgPrice - rule.profitTicks * MINTICK
          limitLevel = limitLevel == null ? profPx : (isLong ? Math.min(limitLevel, profPx) : Math.max(limitLevel, profPx))
        }

        const hitStop = stopLevel != null && (isLong ? bar.low <= stopLevel : bar.high >= stopLevel)
        const hitLimit = limitLevel != null && (isLong ? bar.high >= limitLevel : bar.low <= limitLevel)
        if (hitStop) {
          const px = isLong ? Math.min(bar.open, stopLevel) : Math.max(bar.open, stopLevel)
          closeCurrentPosition(barIdx, px, rule.qtyFraction, rule.comment || rule.id || 'Stop')
        } else if (hitLimit) {
          const px = isLong ? Math.max(bar.open, limitLevel) : Math.min(bar.open, limitLevel)
          closeCurrentPosition(barIdx, px, rule.qtyFraction, rule.comment || rule.id || 'Target')
        }
      }
    }
  }

  // Expression evaluator for bar `t`
  const readSeriesAt = (name, idx) => {
    if (idx < 0) return null
    if (hasOwn(builtinSeries, name)) return builtinSeries[name][idx]
    if (hasOwn(varSeries, name)) return varSeries[name][idx]
    return undefined
  }

  function evalNode(node, t, localEnv = null) {
    switch (node.type) {
      case 'Literal':
        return node.value

      case 'Tuple':
        return node.items.map((item) => evalNode(item, t, localEnv))

      case 'Identifier': {
        const name = node.name
        if (localEnv && hasOwn(localEnv, name)) return localEnv[name]
        if (hasOwn(BUILTIN_CONSTANTS, name)) return BUILTIN_CONSTANTS[name]
        if (name === 'barstate.isfirst') return t === 0
        if (name === 'barstate.islast') {
          throw pineError(node.line, '为保证严格因果回测，禁止使用 barstate.islast')
        }
        if (name === 'last_bar_index' || name === 'last_bar_time') {
          throw pineError(node.line, `为保证严格因果回测，禁止使用未来总长度变量 "${name}"`)
        }
        if (name === 'strategy.position_size') return posQty
        if (name === 'strategy.position_avg_price') return posQty !== 0 ? posAvgPrice : null
        if (name === 'strategy.initial_capital') return brokerConfig.initialCapital
        if (name === 'strategy.equity') return markEquityAt(bars[t].close)
        if (name === 'strategy.netprofit') return markEquityAt(bars[t].close) - brokerConfig.initialCapital
        if (name === 'strategy.openprofit') {
          if (posQty === 0) return 0
          return posQty > 0 ? posQty * (bars[t].close - posAvgPrice) : Math.abs(posQty) * (posAvgPrice - bars[t].close)
        }
        if (name === 'strategy.closedtrades') return closedTrades.length
        if (name === 'strategy.opentrades') return posQty !== 0 ? 1 : 0
        if (name === 'strategy.wintrades') return closedTrades.filter((tr) => tr.pnl > 0).length
        if (name === 'strategy.losstrades') return closedTrades.filter((tr) => tr.pnl < 0).length
        if (isColorOrEnumConstant(name)) return name
        const seriesVal = readSeriesAt(name, t)
        if (seriesVal !== undefined) return seriesVal
        throw pineError(node.line, `未识别的标识符 "${name}"`)
      }

      case 'Subscript': {
        const rawOffset = evalNode(node.offset, t, localEnv)
        const offset = toFiniteNumber(rawOffset)
        if (offset === null) return null
        const intOffset = Math.trunc(offset)
        if (intOffset < 0) {
          throw pineError(node.line, '禁止使用负历史偏移访问未来K线数据')
        }
        // Always evaluate target at current bar `t` if not a simple identifier so its history buffer stays populated
        if (node.target.type === 'Identifier' && (!localEnv || !hasOwn(localEnv, node.target.name))) {
          const targetName = node.target.name
          const val = readSeriesAt(targetName, t - intOffset)
          if (val !== undefined) return val
          throw pineError(node.line, `未识别的序列变量 "${targetName}"`)
        }
        const buf = subscriptSeries[node.subId] || (subscriptSeries[node.subId] = new Array(nBars).fill(null))
        if (buf._lastBar !== t) {
          buf[t] = evalNode(node.target, t, localEnv)
          buf._lastBar = t
        }
        return t - intOffset >= 0 ? buf[t - intOffset] : null
      }

      case 'Unary': {
        const v = evalNode(node.arg, t, localEnv)
        if (node.op === 'not') return !pineTruthy(v)
        const num = toFiniteNumber(v)
        if (num === null) return null
        return node.op === '-' ? -num : num
      }

      case 'Logical': {
        const left = evalNode(node.left, t, localEnv)
        if (node.op === 'and') return pineTruthy(left) ? pineTruthy(evalNode(node.right, t, localEnv)) : false
        return pineTruthy(left) ? true : pineTruthy(evalNode(node.right, t, localEnv))
      }

      case 'Ternary': {
        const c = evalNode(node.cond, t, localEnv)
        return pineTruthy(c) ? evalNode(node.consequent, t, localEnv) : evalNode(node.alternate, t, localEnv)
      }

      case 'Binary': {
        const l = evalNode(node.left, t, localEnv)
        const r = evalNode(node.right, t, localEnv)
        if (node.op === '==') {
          if (isPineNa(l) && isPineNa(r)) return true
          if (isPineNa(l) || isPineNa(r)) return false
          return l === r
        }
        if (node.op === '!=') {
          if (isPineNa(l) && isPineNa(r)) return false
          if (isPineNa(l) || isPineNa(r)) return true
          return l !== r
        }
        if (node.op === '+' && (typeof l === 'string' || typeof r === 'string')) {
          return `${l ?? ''}${r ?? ''}`
        }
        const ln = toFiniteNumber(l)
        const rn = toFiniteNumber(r)
        if (ln === null || rn === null) return node.op === '<' || node.op === '<=' || node.op === '>' || node.op === '>=' ? false : null
        switch (node.op) {
          case '+': return ln + rn
          case '-': return ln - rn
          case '*': return ln * rn
          case '/': return rn === 0 ? null : ln / rn
          case '%': return rn === 0 ? null : ln % rn
          case '<': return ln < rn
          case '<=': return ln <= rn
          case '>': return ln > rn
          case '>=': return ln >= rn
          default: return null
        }
      }

      case 'Call':
        return evalCall(node, t, localEnv)

      default:
        throw pineError(node.line || 1, `未知语法节点 "${node.type}"`)
    }
  }

  function evalArg(node, index, kwName, t, localEnv, fallback = null) {
    if (kwName && hasOwn(node.kwargs, kwName)) {
      return evalNode(node.kwargs[kwName], t, localEnv)
    }
    if (index >= 0 && index < node.args.length) {
      return evalNode(node.args[index], t, localEnv)
    }
    return fallback
  }

  function evalAllCallArgs(node, t, localEnv) {
    const posVals = node.args.map((a) => evalNode(a, t, localEnv))
    const kwVals = {}
    const keys = Object.keys(node.kwargs)
    for (let i = 0; i < keys.length; i++) {
      kwVals[keys[i]] = evalNode(node.kwargs[keys[i]], t, localEnv)
    }
    return { posVals, kwVals }
  }

  function evalCall(node, t, localEnv) {
    const fn = node.callee
    const callKey = `${node.callId}`

    if (fn === 'strategy') {
      const { kwVals } = evalAllCallArgs(node, t, localEnv)
      if (!brokerConfig.scriptConfigured) {
        brokerConfig.scriptConfigured = true
        const scriptCap = toFiniteNumber(kwVals.initial_capital)
        if (brokerConfig.explicitProps.initial_capital === undefined && scriptCap !== null && scriptCap > 0) {
          brokerConfig.initialCapital = scriptCap
          cash = brokerConfig.initialCapital
        }
        if (brokerConfig.explicitProps.default_qty_type === undefined && typeof kwVals.default_qty_type === 'string') {
          brokerConfig.qtyType = kwVals.default_qty_type
        }
        const scriptQtyVal = toFiniteNumber(kwVals.default_qty_value)
        if (brokerConfig.explicitProps.default_qty_value === undefined && scriptQtyVal !== null && scriptQtyVal > 0) {
          brokerConfig.qtyValue = scriptQtyVal
        }
        const scriptComm = toFiniteNumber(kwVals.commission_value)
        if (brokerConfig.explicitProps.commission_value === undefined && scriptComm !== null && scriptComm >= 0) {
          brokerConfig.commissionPct = scriptComm
        }
        const scriptSlip = toFiniteNumber(kwVals.slippage)
        if (brokerConfig.explicitProps.slippage === undefined && scriptSlip !== null && scriptSlip >= 0) {
          brokerConfig.slippageTicks = Math.trunc(scriptSlip)
        }
        if (brokerConfig.explicitProps.process_orders_on_close === undefined && typeof kwVals.process_orders_on_close === 'boolean') {
          brokerConfig.processOnClose = kwVals.process_orders_on_close
        }
      }
      return null
    }

    if (VISUAL_NOOP_FUNCS.has(fn) || fn === 'color.new' || fn === 'color.rgb') {
      evalAllCallArgs(node, t, localEnv)
      return null
    }

    if (fn === 'input' || fn.startsWith('input.')) {
      if (fn === 'input.time' || fn === 'input.session' || fn === 'input.symbol' || fn === 'input.timeframe') {
        throw pineError(node.line, `当前内置引擎不支持 ${fn} 输入类型`)
      }
      const defVal = evalArg(node, 0, 'defval', t, localEnv, null)
      const minVal = toFiniteNumber(evalArg(node, -1, 'minval', t, localEnv, null))
      const maxVal = toFiniteNumber(evalArg(node, -1, 'maxval', t, localEnv, null))
      if (fn === 'input.int') {
        const v = toFiniteNumber(defVal)
        if (v === null) throw pineError(node.line, 'input.int 缺少有效的默认整数值')
        let res = Math.trunc(v)
        if (minVal !== null && res < minVal) res = Math.trunc(minVal)
        if (maxVal !== null && res > maxVal) res = Math.trunc(maxVal)
        return res
      }
      if (fn === 'input.float') {
        const v = toFiniteNumber(defVal)
        if (v === null) throw pineError(node.line, 'input.float 缺少有效的默认数值')
        let res = v
        if (minVal !== null && res < minVal) res = minVal
        if (maxVal !== null && res > maxVal) res = maxVal
        return res
      }
      if (fn === 'input.bool') return Boolean(defVal)
      if (fn === 'input.string') return String(defVal ?? '')
      return defVal
    }

    if (fn === 'na') {
      const v = evalArg(node, 0, 'x', t, localEnv, null)
      return isPineNa(v)
    }
    if (fn === 'nz') {
      const v = evalArg(node, 0, 'source', t, localEnv, null)
      const rep = evalArg(node, 1, 'replacement', t, localEnv, 0)
      return isPineNa(v) ? rep : v
    }
    if (fn === 'fixnan') {
      const st = getCallState(callKey, () => ({ last: null }))
      const v = evalArg(node, 0, 'source', t, localEnv, null)
      if (!isPineNa(v)) st.last = v
      return st.last
    }
    if (fn === 'int') {
      const n = toFiniteNumber(evalArg(node, 0, null, t, localEnv, null))
      return n === null ? null : Math.trunc(n)
    }
    if (fn === 'float') {
      return toFiniteNumber(evalArg(node, 0, null, t, localEnv, null))
    }
    if (fn === 'bool') {
      return pineTruthy(evalArg(node, 0, null, t, localEnv, null))
    }
    if (fn === 'string' || fn === 'str.tostring') {
      const v = evalArg(node, 0, 'value', t, localEnv, '')
      return isPineNa(v) ? 'NaN' : String(v)
    }

    if (fn.startsWith('math.')) {
      const { posVals } = evalAllCallArgs(node, t, localEnv)
      const nums = posVals.map(toFiniteNumber)
      if (fn === 'math.sum') {
        const st = getCallState(callKey, () => ({ series: new Array(nBars).fill(null) }))
        st.series[t] = nums[0]
        const len = Math.max(1, Math.trunc(nums[1] ?? 1))
        const m = computeRollingMean(st.series, t, len)
        return m === null ? null : m * len
      }
      if (nums.some((x) => x === null)) return null
      switch (fn) {
        case 'math.abs': return Math.abs(nums[0])
        case 'math.max': return Math.max(...nums)
        case 'math.min': return Math.min(...nums)
        case 'math.avg': return nums.reduce((a, b) => a + b, 0) / nums.length
        case 'math.round': return nums.length > 1 ? Number(nums[0].toFixed(Math.max(0, Math.trunc(nums[1])))) : Math.round(nums[0])
        case 'math.floor': return Math.floor(nums[0])
        case 'math.ceil': return Math.ceil(nums[0])
        case 'math.sqrt': return nums[0] < 0 ? null : Math.sqrt(nums[0])
        case 'math.pow': return Math.pow(nums[0], nums[1])
        case 'math.log': return nums[0] <= 0 ? null : Math.log(nums[0])
        case 'math.log10': return nums[0] <= 0 ? null : Math.log10(nums[0])
        case 'math.exp': return Math.exp(nums[0])
        case 'math.sign': return Math.sign(nums[0])
        default:
          throw pineError(node.line, `不支持的数学函数 "${fn}"`)
      }
    }

    // Technical indicators (ta.*)
    if (fn.startsWith('ta.')) {
      return evalTaCall(fn, node, callKey, t, localEnv)
    }

    // Strategy order commands
    if (fn.startsWith('strategy.')) {
      return evalStrategyOrderCall(fn, node, t, localEnv)
    }

    // Date helpers
    if (fn === 'year' || fn === 'month' || fn === 'dayofmonth' || fn === 'dayofweek') {
      const ts = toFiniteNumber(evalArg(node, 0, 'time', t, localEnv, bars[t].timeMs)) ?? bars[t].timeMs
      const d = new Date(ts + 8 * 3600000)
      if (fn === 'year') return d.getUTCFullYear()
      if (fn === 'month') return d.getUTCMonth() + 1
      if (fn === 'dayofmonth') return d.getUTCDate()
      return d.getUTCDay() + 1
    }
    if (fn === 'timestamp') {
      const { posVals } = evalAllCallArgs(node, t, localEnv)
      if (posVals.length >= 3 && typeof posVals[0] === 'number') {
        const y = Math.trunc(posVals[0])
        const m = String(Math.max(1, Math.min(12, Math.trunc(posVals[1])))).padStart(2, '0')
        const day = String(Math.max(1, Math.min(31, Math.trunc(posVals[2])))).padStart(2, '0')
        return Date.parse(`${y}-${m}-${day}T00:00:00+08:00`) || 0
      }
      if (typeof posVals[0] === 'string') {
        return Date.parse(posVals[0]) || 0
      }
      return 0
    }

    // User-defined helper function
    if (hasOwn(userFuncs, fn)) {
      const decl = userFuncs[fn]
      const childEnv = localEnv ? Object.assign(Object.create(null), localEnv) : Object.create(null)
      for (let i = 0; i < decl.params.length; i++) {
        const param = decl.params[i]
        if (hasOwn(node.kwargs, param.name)) {
          childEnv[param.name] = evalNode(node.kwargs[param.name], t, localEnv)
        } else if (i < node.args.length) {
          childEnv[param.name] = evalNode(node.args[i], t, localEnv)
        } else if (param.defaultExpr) {
          childEnv[param.name] = evalNode(param.defaultExpr, t, childEnv)
        } else {
          throw pineError(node.line, `函数 "${fn}" 缺少参数 "${param.name}"`)
        }
      }
      return evalNode(decl.body, t, childEnv)
    }

    throw pineError(node.line, `未识别或当前不支持的函数 "${fn}"`)
  }

  function trueRangeAt(idx) {
    const b = bars[idx]
    if (idx === 0) return b.high - b.low
    const prevClose = bars[idx - 1].close
    return Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose))
  }

  function evalTaCall(fn, node, callKey, t, localEnv) {
    if (fn === 'ta.tr') {
      evalAllCallArgs(node, t, localEnv)
      return trueRangeAt(t)
    }

    if (fn === 'ta.sma') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 14)) || 14))
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      return computeRollingMean(st.src, t, len)
    }

    if (fn === 'ta.wma') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 14)) || 14))
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      return computeRollingWma(st.src, t, len)
    }

    if (fn === 'ta.vwma') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 20)) || 20))
      const st = getCallState(callKey, () => ({ pv: new Array(nBars).fill(null), v: new Array(nBars).fill(null) }))
      st.pv[t] = src === null ? null : src * bars[t].volume
      st.v[t] = src === null ? null : bars[t].volume
      const mpv = computeRollingMean(st.pv, t, len)
      const mv = computeRollingMean(st.v, t, len)
      return mpv !== null && mv !== null && mv > 0 ? mpv / mv : null
    }

    if (fn === 'ta.ema' || fn === 'ta.rma') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 14)) || 14))
      const alpha = fn === 'ta.ema' ? 2 / (len + 1) : 1 / len
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null), out: new Array(nBars).fill(null) }))
      if (st.lastBar === t) return st.out[t]
      st.lastBar = t
      st.src[t] = src
      if (src === null) {
        st.out[t] = null
        return null
      }
      const prev = t > 0 ? st.out[t - 1] : null
      if (prev === null) {
        const seed = computeRollingMean(st.src, t, len)
        st.out[t] = seed
        return seed
      }
      const val = alpha * src + (1 - alpha) * prev
      st.out[t] = val
      return val
    }

    if (fn === 'ta.atr') {
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 0, 'length', t, localEnv, 14)) || 14))
      const st = getCallState(callKey, () => ({ tr: new Array(nBars).fill(null), out: new Array(nBars).fill(null) }))
      if (st.lastBar === t) return st.out[t]
      st.lastBar = t
      const trVal = trueRangeAt(t)
      st.tr[t] = trVal
      const prev = t > 0 ? st.out[t - 1] : null
      if (prev === null) {
        const seed = computeRollingMean(st.tr, t, len)
        st.out[t] = seed
        return seed
      }
      const val = (prev * (len - 1) + trVal) / len
      st.out[t] = val
      return val
    }

    if (fn === 'ta.rsi') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 14)) || 14))
      const st = getCallState(callKey, () => ({
        src: new Array(nBars).fill(null),
        up: new Array(nBars).fill(null),
        down: new Array(nBars).fill(null),
        avgUp: new Array(nBars).fill(null),
        avgDown: new Array(nBars).fill(null),
        out: new Array(nBars).fill(null),
      }))
      if (st.lastBar === t) return st.out[t]
      st.lastBar = t
      st.src[t] = src
      if (t === 0 || src === null || st.src[t - 1] === null) return null
      const diff = src - st.src[t - 1]
      st.up[t] = diff > 0 ? diff : 0
      st.down[t] = diff < 0 ? -diff : 0
      const prevUp = st.avgUp[t - 1]
      const prevDown = st.avgDown[t - 1]
      if (prevUp === null || prevDown === null) {
        const seedUp = computeRollingMean(st.up, t, len)
        const seedDown = computeRollingMean(st.down, t, len)
        if (seedUp === null || seedDown === null) return null
        st.avgUp[t] = seedUp
        st.avgDown[t] = seedDown
      } else {
        st.avgUp[t] = (prevUp * (len - 1) + st.up[t]) / len
        st.avgDown[t] = (prevDown * (len - 1) + st.down[t]) / len
      }
      const au = st.avgUp[t]
      const ad = st.avgDown[t]
      const rsi = ad === 0 ? 100 : au === 0 ? 0 : 100 - 100 / (1 + au / ad)
      st.out[t] = rsi
      return rsi
    }

    if (fn === 'ta.macd') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const fastLen = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'fastlen', t, localEnv, 12)) || 12))
      const slowLen = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 2, 'slowlen', t, localEnv, 26)) || 26))
      const sigLen = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 3, 'siglen', t, localEnv, 9)) || 9))
      const st = getCallState(callKey, () => ({
        src: new Array(nBars).fill(null),
        fast: new Array(nBars).fill(null),
        slow: new Array(nBars).fill(null),
        macd: new Array(nBars).fill(null),
        sig: new Array(nBars).fill(null),
        out: new Array(nBars).fill(null),
      }))
      if (st.lastBar === t && st.out[t]) return st.out[t]
      st.lastBar = t
      st.src[t] = src
      if (src === null) return [null, null, null]
      const af = 2 / (fastLen + 1)
      const as = 2 / (slowLen + 1)
      const ag = 2 / (sigLen + 1)
      st.fast[t] = (t > 0 && st.fast[t - 1] !== null) ? af * src + (1 - af) * st.fast[t - 1] : computeRollingMean(st.src, t, fastLen)
      st.slow[t] = (t > 0 && st.slow[t - 1] !== null) ? as * src + (1 - as) * st.slow[t - 1] : computeRollingMean(st.src, t, slowLen)
      if (st.fast[t] === null || st.slow[t] === null) {
        st.out[t] = [null, null, null]
        return st.out[t]
      }
      const macdVal = st.fast[t] - st.slow[t]
      st.macd[t] = macdVal
      st.sig[t] = (t > 0 && st.sig[t - 1] !== null) ? ag * macdVal + (1 - ag) * st.sig[t - 1] : computeRollingMean(st.macd, t, sigLen)
      const sigVal = st.sig[t]
      const histVal = sigVal === null ? null : macdVal - sigVal
      st.out[t] = [macdVal, sigVal, histVal]
      return st.out[t]
    }

    if (fn === 'ta.stdev') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 20)) || 20))
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      return computeRollingStdev(st.src, t, len)
    }

    if (fn === 'ta.bb') {
      const src = toFiniteNumber(evalArg(node, 0, 'series', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 20)) || 20))
      const mult = toFiniteNumber(evalArg(node, 2, 'mult', t, localEnv, 2)) ?? 2
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      const mid = computeRollingMean(st.src, t, len)
      const sd = computeRollingStdev(st.src, t, len)
      if (mid === null || sd === null) return [null, null, null]
      return [mid, mid + mult * sd, mid - mult * sd]
    }

    if (fn === 'ta.highest' || fn === 'ta.lowest') {
      let src = null
      let len = 14
      if (node.args.length === 1 && !hasOwn(node.kwargs, 'length')) {
        src = fn === 'ta.highest' ? bars[t].high : bars[t].low
        len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 0, null, t, localEnv, 14)) || 14))
      } else {
        src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
        len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 14)) || 14))
      }
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      if (t + 1 < len) return null
      let best = fn === 'ta.highest' ? -Infinity : Infinity
      for (let i = t - len + 1; i <= t; i++) {
        const v = st.src[i]
        if (v === null) return null
        if (fn === 'ta.highest' ? v > best : v < best) best = v
      }
      return Number.isFinite(best) ? best : null
    }

    if (fn === 'ta.crossover' || fn === 'ta.crossunder') {
      const a = toFiniteNumber(evalArg(node, 0, 'source1', t, localEnv, null))
      const b = toFiniteNumber(evalArg(node, 1, 'source2', t, localEnv, null))
      const st = getCallState(callKey, () => ({ a: new Array(nBars).fill(null), b: new Array(nBars).fill(null) }))
      st.a[t] = a
      st.b[t] = b
      if (t === 0 || a === null || b === null || st.a[t - 1] === null || st.b[t - 1] === null) return false
      return fn === 'ta.crossover'
        ? (a > b && st.a[t - 1] <= st.b[t - 1])
        : (a < b && st.a[t - 1] >= st.b[t - 1])
    }

    if (fn === 'ta.change' || fn === 'ta.mom' || fn === 'ta.roc') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 1)) || 1))
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      if (t < len || src === null || st.src[t - len] === null) return null
      const prev = st.src[t - len]
      if (fn === 'ta.roc') return prev === 0 ? null : ((src - prev) / prev) * 100
      return src - prev
    }

    if (fn === 'ta.rising' || fn === 'ta.falling') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 1)) || 1))
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      if (t < len || src === null) return false
      for (let i = t - len + 1; i <= t; i++) {
        const cur = st.src[i]
        const prv = st.src[i - 1]
        if (cur === null || prv === null) return false
        if (fn === 'ta.rising' ? !(cur > prv) : !(cur < prv)) return false
      }
      return true
    }

    if (fn === 'ta.cci') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'length', t, localEnv, 20)) || 20))
      const st = getCallState(callKey, () => ({ src: new Array(nBars).fill(null) }))
      st.src[t] = src
      const mean = computeRollingMean(st.src, t, len)
      if (mean === null || src === null) return null
      let devSum = 0
      for (let i = t - len + 1; i <= t; i++) devSum += Math.abs(st.src[i] - mean)
      const md = devSum / len
      return md === 0 ? 0 : (src - mean) / (0.015 * md)
    }

    if (fn === 'ta.stoch') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, null))
      const hi = toFiniteNumber(evalArg(node, 1, 'high', t, localEnv, null))
      const lo = toFiniteNumber(evalArg(node, 2, 'low', t, localEnv, null))
      const len = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 3, 'length', t, localEnv, 14)) || 14))
      const st = getCallState(callKey, () => ({ hi: new Array(nBars).fill(null), lo: new Array(nBars).fill(null) }))
      st.hi[t] = hi
      st.lo[t] = lo
      if (t + 1 < len || src === null) return null
      let maxH = -Infinity
      let minL = Infinity
      for (let i = t - len + 1; i <= t; i++) {
        if (st.hi[i] === null || st.lo[i] === null) return null
        if (st.hi[i] > maxH) maxH = st.hi[i]
        if (st.lo[i] < minL) minL = st.lo[i]
      }
      return maxH === minL ? 50 : ((src - minL) / (maxH - minL)) * 100
    }

    if (fn === 'ta.supertrend') {
      const factor = toFiniteNumber(evalArg(node, 0, 'factor', t, localEnv, 3)) ?? 3
      const atrPeriod = Math.max(1, Math.trunc(toFiniteNumber(evalArg(node, 1, 'atrPeriod', t, localEnv, 10)) || 10))
      const st = getCallState(callKey, () => ({
        tr: new Array(nBars).fill(null),
        atr: new Array(nBars).fill(null),
        upper: new Array(nBars).fill(null),
        lower: new Array(nBars).fill(null),
        dir: new Array(nBars).fill(1),
        val: new Array(nBars).fill(null),
      }))
      if (st.lastBar === t && st.val[t] !== null) return [st.val[t], st.dir[t]]
      st.lastBar = t
      const trVal = trueRangeAt(t)
      st.tr[t] = trVal
      const prevAtr = t > 0 ? st.atr[t - 1] : null
      st.atr[t] = prevAtr === null ? computeRollingMean(st.tr, t, atrPeriod) : (prevAtr * (atrPeriod - 1) + trVal) / atrPeriod
      if (st.atr[t] === null) return [null, 1]
      const hl2 = (bars[t].high + bars[t].low) / 2
      let upper = hl2 + factor * st.atr[t]
      let lower = hl2 - factor * st.atr[t]
      if (t > 0 && st.upper[t - 1] !== null && st.lower[t - 1] !== null) {
        const prevClose = bars[t - 1].close
        if (!(lower > st.lower[t - 1] || prevClose < st.lower[t - 1])) lower = st.lower[t - 1]
        if (!(upper < st.upper[t - 1] || prevClose > st.upper[t - 1])) upper = st.upper[t - 1]
      }
      st.upper[t] = upper
      st.lower[t] = lower
      let dir = 1
      if (t > 0 && st.val[t - 1] !== null) {
        const prevDir = st.dir[t - 1]
        if (prevDir === -1 && bars[t].close < lower) dir = 1
        else if (prevDir === 1 && bars[t].close > upper) dir = -1
        else dir = prevDir
      } else {
        dir = bars[t].close > hl2 ? -1 : 1
      }
      st.dir[t] = dir
      st.val[t] = dir === -1 ? lower : upper
      return [st.val[t], dir]
    }

    if (fn === 'ta.cum') {
      const src = toFiniteNumber(evalArg(node, 0, 'source', t, localEnv, 0)) ?? 0
      const st = getCallState(callKey, () => ({ out: new Array(nBars).fill(0) }))
      if (st.lastBar === t) return st.out[t]
      st.lastBar = t
      st.out[t] = (t > 0 ? st.out[t - 1] : 0) + src
      return st.out[t]
    }

    if (fn === 'ta.barssince' || fn === 'ta.barsince') {
      const cond = pineTruthy(evalArg(node, 0, 'condition', t, localEnv, false))
      const st = getCallState(callKey, () => ({ lastTrueBar: -1 }))
      if (cond) st.lastTrueBar = t
      return st.lastTrueBar < 0 ? null : t - st.lastTrueBar
    }

    if (fn === 'ta.valuewhen') {
      const cond = pineTruthy(evalArg(node, 0, 'condition', t, localEnv, false))
      const src = evalArg(node, 1, 'source', t, localEnv, null)
      const occ = Math.max(0, Math.trunc(toFiniteNumber(evalArg(node, 2, 'occurrence', t, localEnv, 0)) || 0))
      const st = getCallState(callKey, () => ({ hits: [] }))
      if (st.lastBar !== t) {
        st.lastBar = t
        if (cond) st.hits.push(src)
      }
      const idx = st.hits.length - 1 - occ
      return idx >= 0 ? st.hits[idx] : null
    }

    throw pineError(node.line, `不支持的技术指标函数 "${fn}"`)
  }

  function evalStrategyOrderCall(fn, node, t, localEnv) {
    const whenVal = evalArg(node, -1, 'when', t, localEnv, true)
    if (!pineTruthy(whenVal)) return null

    const immediateOnBarClose = brokerConfig.processOnClose || !brokerConfig.orderDelay

    if (fn === 'strategy.entry' || fn === 'strategy.order') {
      const id = String(evalArg(node, 0, 'id', t, localEnv, 'Entry') || 'Entry')
      const dirRaw = evalArg(node, 1, 'direction', t, localEnv, 'long')
      const direction = dirRaw === 'short' ? 'short' : 'long'
      const qty = toFiniteNumber(evalArg(node, 2, 'qty', t, localEnv, null))
      const limit = toFiniteNumber(evalArg(node, 3, 'limit', t, localEnv, null))
      const stop = toFiniteNumber(evalArg(node, 4, 'stop', t, localEnv, null))
      const comment = String(evalArg(node, 5, 'comment', t, localEnv, '') || '')

      if (immediateOnBarClose && limit === null && stop === null) {
        openOrReversePosition(t, direction, bars[t].close, qty, id)
      } else {
        pendingOrders = pendingOrders.filter((o) => !(o.kind === 'entry' && o.id === id))
        pendingOrders.push({ kind: 'entry', id, direction, qty, limit, stop, comment })
      }
      return null
    }

    if (fn === 'strategy.close') {
      const targetId = String(evalArg(node, 0, 'id', t, localEnv, '') || '')
      const comment = String(evalArg(node, 1, 'comment', t, localEnv, '') || '')
      const qtyPercent = toFiniteNumber(evalArg(node, -1, 'qty_percent', t, localEnv, 100)) ?? 100
      const immediately = pineTruthy(evalArg(node, -1, 'immediately', t, localEnv, false))
      if (immediateOnBarClose || immediately) {
        if (posQty !== 0 && (!targetId || targetId === posEntryId)) {
          closeCurrentPosition(t, bars[t].close, qtyPercent / 100, comment || targetId || 'Close')
        }
      } else {
        pendingOrders.push({ kind: 'close', targetId, comment, qtyPercent })
      }
      return null
    }

    if (fn === 'strategy.close_all') {
      const comment = String(evalArg(node, 0, 'comment', t, localEnv, '') || '')
      const immediately = pineTruthy(evalArg(node, -1, 'immediately', t, localEnv, false))
      if (immediateOnBarClose || immediately) {
        closeCurrentPosition(t, bars[t].close, 1, comment || 'CloseAll')
      } else {
        pendingOrders.push({ kind: 'close_all', comment })
      }
      return null
    }

    if (fn === 'strategy.exit') {
      const id = String(evalArg(node, 0, 'id', t, localEnv, 'Exit') || 'Exit')
      const fromEntry = String(evalArg(node, 1, 'from_entry', t, localEnv, '') || '')
      const qtyPercent = toFiniteNumber(evalArg(node, -1, 'qty_percent', t, localEnv, 100)) ?? 100
      const profitTicks = toFiniteNumber(evalArg(node, -1, 'profit', t, localEnv, null))
      const limit = toFiniteNumber(evalArg(node, -1, 'limit', t, localEnv, null))
      const lossTicks = toFiniteNumber(evalArg(node, -1, 'loss', t, localEnv, null))
      const stop = toFiniteNumber(evalArg(node, -1, 'stop', t, localEnv, null))
      const trailPoints = toFiniteNumber(evalArg(node, -1, 'trail_points', t, localEnv, null))
      const trailOffset = toFiniteNumber(evalArg(node, -1, 'trail_offset', t, localEnv, null))
      const comment = String(evalArg(node, -1, 'comment', t, localEnv, '') || '')
      activeExits[id] = {
        id,
        fromEntry,
        qtyFraction: Math.min(1, Math.max(0.0001, qtyPercent / 100)),
        profitTicks,
        limit,
        lossTicks,
        stop,
        trailPoints,
        trailOffset,
        comment,
      }
      return null
    }

    if (fn === 'strategy.cancel') {
      const id = String(evalArg(node, 0, 'id', t, localEnv, '') || '')
      pendingOrders = pendingOrders.filter((o) => o.id !== id)
      delete activeExits[id]
      return null
    }

    if (fn === 'strategy.cancel_all') {
      pendingOrders = []
      activeExits = Object.create(null)
      return null
    }

    throw pineError(node.line, `不支持的策略指令 "${fn}"`)
  }

  function warmExprIndicators(expr, t, localEnv) {
    if (!expr || typeof expr !== 'object') return
    if (expr.type === 'Call') {
      if (expr.callee.startsWith('ta.')) {
        try { evalNode(expr, t, localEnv) } catch {}
        return
      }
      for (let i = 0; i < expr.args.length; i++) warmExprIndicators(expr.args[i], t, localEnv)
      const kws = Object.keys(expr.kwargs)
      for (let i = 0; i < kws.length; i++) warmExprIndicators(expr.kwargs[kws[i]], t, localEnv)
      return
    }
    if (expr.type === 'Subscript') {
      try { evalNode(expr, t, localEnv) } catch {}
      return
    }
    if (expr.type === 'Unary') warmExprIndicators(expr.arg, t, localEnv)
    else if (expr.type === 'Binary' || expr.type === 'Logical') {
      warmExprIndicators(expr.left, t, localEnv)
      warmExprIndicators(expr.right, t, localEnv)
    } else if (expr.type === 'Ternary') {
      warmExprIndicators(expr.cond, t, localEnv)
      warmExprIndicators(expr.consequent, t, localEnv)
      warmExprIndicators(expr.alternate, t, localEnv)
    } else if (expr.type === 'Tuple') {
      for (let i = 0; i < expr.items.length; i++) warmExprIndicators(expr.items[i], t, localEnv)
    }
  }

  function warmSkippedStatements(stmts, t, localEnv) {
    if (!Array.isArray(stmts)) return
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i]
      if (s.type === 'Assign' || s.type === 'TupleAssign' || s.type === 'ExprStmt') {
        warmExprIndicators(s.expr, t, localEnv)
      } else if (s.type === 'If') {
        for (let b = 0; b < s.branches.length; b++) {
          warmExprIndicators(s.branches[b].cond, t, localEnv)
          warmSkippedStatements(s.branches[b].body, t, localEnv)
        }
        if (s.elseBody) warmSkippedStatements(s.elseBody, t, localEnv)
      }
    }
  }

  function execBlock(stmts, t, localEnv = null) {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]
      if (stmt.type === 'FuncDecl') {
        if (t === 0) userFuncs[stmt.name] = stmt
        continue
      }
      if (stmt.type === 'Assign') {
        if (localEnv && hasOwn(localEnv, stmt.name)) {
          const rhs = evalNode(stmt.expr, t, localEnv)
          if (stmt.op === '=' || stmt.op === ':=') localEnv[stmt.name] = rhs
          else {
            const prev = toFiniteNumber(localEnv[stmt.name])
            const delta = toFiniteNumber(rhs)
            localEnv[stmt.name] = prev === null || delta === null
              ? null
              : stmt.op === '+=' ? prev + delta
                : stmt.op === '-=' ? prev - delta
                  : stmt.op === '*=' ? prev * delta
                    : delta === 0 ? null : prev / delta
          }
          continue
        }
        if (BUILTIN_SERIES_NAMES.has(stmt.name) || hasOwn(BUILTIN_CONSTANTS, stmt.name)) {
          throw pineError(stmt.line, `不能覆盖内置变量 "${stmt.name}"`)
        }
        const buf = ensureVarBuffer(stmt.name)
        if (stmt.persistent) {
          persistentVars.add(stmt.name)
          if (t === 0) {
            buf[0] = evalNode(stmt.expr, 0, localEnv)
          }
          continue
        }
        if (stmt.op !== '=' && t === 0 && !hasOwn(varSeries, stmt.name)) {
          throw pineError(stmt.line, `变量 "${stmt.name}" 未声明即使用 "${stmt.op}"`)
        }
        const rhs = evalNode(stmt.expr, t, localEnv)
        if (stmt.op === '=' || stmt.op === ':=') {
          buf[t] = rhs
        } else {
          const prev = toFiniteNumber(buf[t])
          const delta = toFiniteNumber(rhs)
          buf[t] = prev === null || delta === null
            ? null
            : stmt.op === '+=' ? prev + delta
              : stmt.op === '-=' ? prev - delta
                : stmt.op === '*=' ? prev * delta
                  : delta === 0 ? null : prev / delta
        }
        continue
      }
      if (stmt.type === 'TupleAssign') {
        const tupleVal = evalNode(stmt.expr, t, localEnv)
        if (!Array.isArray(tupleVal)) {
          throw pineError(stmt.line, '元组解构右侧必须返回多值序列（如 ta.macd / ta.bb / ta.supertrend）')
        }
        for (let k = 0; k < stmt.names.length; k++) {
          const nm = stmt.names[k]
          const buf = ensureVarBuffer(nm)
          buf[t] = k < tupleVal.length ? tupleVal[k] : null
        }
        continue
      }
      if (stmt.type === 'If') {
        let matchedIdx = -1
        for (let b = 0; b < stmt.branches.length; b++) {
          const br = stmt.branches[b]
          if (matchedIdx < 0 && pineTruthy(evalNode(br.cond, t, localEnv))) {
            execBlock(br.body, t, localEnv)
            matchedIdx = b
          } else {
            if (matchedIdx >= 0) warmExprIndicators(br.cond, t, localEnv)
            warmSkippedStatements(br.body, t, localEnv)
          }
        }
        if (stmt.elseBody) {
          if (matchedIdx < 0) execBlock(stmt.elseBody, t, localEnv)
          else warmSkippedStatements(stmt.elseBody, t, localEnv)
        }
        continue
      }
      if (stmt.type === 'For') {
        const startNum = toFiniteNumber(evalNode(stmt.startExpr, t, localEnv))
        const endNum = toFiniteNumber(evalNode(stmt.endExpr, t, localEnv))
        const stepRaw = stmt.stepExpr ? toFiniteNumber(evalNode(stmt.stepExpr, t, localEnv)) : null
        if (startNum === null || endNum === null) continue
        const s = Math.trunc(startNum)
        const e = Math.trunc(endNum)
        const step = stepRaw !== null ? Math.trunc(stepRaw) : (e >= s ? 1 : -1)
        if (step === 0) throw pineError(stmt.line, 'for 循环步长不能为 0')
        const loopEnv = localEnv ? Object.assign(Object.create(null), localEnv) : Object.create(null)
        let guard = 0
        for (let cur = s; step > 0 ? cur <= e : cur >= e; cur += step) {
          guard += 1
          if (guard > 2000) throw pineError(stmt.line, 'for 循环单根K线迭代超过 2000 次上限')
          loopEnv[stmt.iterVar] = cur
          execBlock(stmt.body, t, loopEnv)
        }
        continue
      }
      if (stmt.type === 'ExprStmt') {
        evalNode(stmt.expr, t, localEnv)
      }
    }
  }

  // Causal bar-by-bar simulation
  for (let t = 0; t < nBars; t++) {
    if (t > 0) {
      for (const name of persistentVars) {
        varSeries[name][t] = varSeries[name][t - 1]
      }
    }
    processPendingOrdersForBar(t)
    execBlock(ast.body, t, null)
    const eq = markEquityAt(bars[t].close)
    equityCurve.push({
      barIndex: t,
      date: bars[t].date,
      equity: Number(eq.toFixed(2)),
    })
  }

  // Metrics & Buy-and-Hold benchmark
  const initCap = brokerConfig.initialCapital
  const firstClose = bars[0].close
  const buyHoldCurve = bars.map((b, idx) => ({
    barIndex: idx,
    date: b.date,
    equity: Number((initCap * (b.close / firstClose)).toFixed(2)),
  }))

  let peakEq = initCap
  let maxDdPct = 0
  for (let i = 0; i < equityCurve.length; i++) {
    const eq = equityCurve[i].equity
    if (eq > peakEq) peakEq = eq
    if (peakEq > 0) {
      const dd = ((peakEq - eq) / peakEq) * 100
      if (dd > maxDdPct) maxDdPct = dd
    }
  }

  const finalEq = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : initCap
  const netProfit = finalEq - initCap
  const totalReturnPct = initCap > 0 ? (netProfit / initCap) * 100 : 0
  const bhReturnPct = firstClose > 0 ? ((bars[bars.length - 1].close - firstClose) / firstClose) * 100 : 0

  let grossWins = 0
  let grossLosses = 0
  let winCount = 0
  for (let i = 0; i < closedTrades.length; i++) {
    const p = closedTrades[i].pnl
    if (p > 0) {
      winCount += 1
      grossWins += p
    } else if (p < 0) {
      grossLosses += Math.abs(p)
    }
  }
  const winRatePct = closedTrades.length > 0 ? (winCount / closedTrades.length) * 100 : 0
  const profitFactor = grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(2)) : (grossWins > 0 ? null : 0)

  let openPosition = null
  if (posQty !== 0) {
    const lastClose = bars[bars.length - 1].close
    const dir = posQty > 0 ? 'long' : 'short'
    const absQty = Math.abs(posQty)
    const entryNotional = absQty * posAvgPrice
    const unrealized = dir === 'long'
      ? absQty * (lastClose - posAvgPrice) - posEntryCommission
      : absQty * (posAvgPrice - lastClose) - posEntryCommission
    openPosition = {
      direction: dir,
      entryId: posEntryId || 'Open',
      entryBar: posEntryBar,
      entryDate: posEntryDate,
      entryPrice: Number(posAvgPrice.toFixed(4)),
      currentPrice: Number(lastClose.toFixed(4)),
      qty: Number(absQty.toFixed(4)),
      unrealizedPnl: Number(unrealized.toFixed(2)),
      unrealizedReturnPct: entryNotional > 0 ? Number(((unrealized / entryNotional) * 100).toFixed(2)) : 0,
    }
  }

  return {
    engine: 'local-pine-v6-subset',
    title: String(ast.title || '').trim() || (pineSource ? extractStrategyTitle(pineSource) : '') || '未命名策略',
    range: {
      bars: bars.length,
      start: bars[0].date,
      end: bars[bars.length - 1].date,
    },
    summary: {
      initialCapital: Number(initCap.toFixed(2)),
      finalEquity: Number(finalEq.toFixed(2)),
      netProfit: Number(netProfit.toFixed(2)),
      totalReturnPct: Number(totalReturnPct.toFixed(2)),
      buyHoldReturnPct: Number(bhReturnPct.toFixed(2)),
      excessVsBuyHoldPct: Number((totalReturnPct - bhReturnPct).toFixed(2)),
      maxDrawdownPct: Number(maxDdPct.toFixed(2)),
      winRatePct: Number(winRatePct.toFixed(2)),
      trades: closedTrades.length,
      profitFactor,
      openPosition,
    },
    trades: closedTrades,
    equity: equityCurve,
    buyHold: buyHoldCurve,
  }
}

/* ---------------- Trade Marker Projection & Native Canvas Painter ---------------- */

export function buildPineTradeMarkers(trades = [], klineDates = [], openPosition = null, options = {}) {
  if (!Array.isArray(klineDates) || !klineDates.length) return []
  const maxBarIndex = Number.isInteger(options.maxBarIndex) ? options.maxBarIndex : klineDates.length - 1
  const dateToIdx = new Map()
  for (let i = 0; i < klineDates.length && i <= maxBarIndex; i++) {
    const key = String(klineDates[i] || '').slice(0, 10)
    if (key) dateToIdx.set(key, i)
  }

  const findDateIndex = (dateStr) => {
    const key = String(dateStr || '').slice(0, 10)
    if (!key) return -1
    if (dateToIdx.has(key)) return dateToIdx.get(key)
    for (let i = 0; i < klineDates.length && i <= maxBarIndex; i++) {
      const kd = String(klineDates[i] || '').slice(0, 10)
      if (kd >= key) return i
    }
    return -1
  }

  const fullLastDate = String(klineDates[Math.min(maxBarIndex, klineDates.length - 1)] || '').slice(0, 10)
  const markers = []

  if (Array.isArray(trades)) {
    for (let i = 0; i < trades.length; i++) {
      const tr = trades[i]
      const entryDate = String(tr.entryDate || '').slice(0, 10)
      const exitDate = String(tr.exitDate || '').slice(0, 10)
      if (!entryDate || (fullLastDate && entryDate > fullLastDate)) continue

      const entryIdx = findDateIndex(entryDate)
      if (entryIdx < 0 || entryIdx > maxBarIndex) continue

      const tradeNo = tr.tradeNo || i + 1
      // Strict causality during replay: if exitDate is still in the future relative to maxBarIndex,
      // only show the open entry marker and never leak the future exit/profit!
      if (exitDate && fullLastDate && exitDate > fullLastDate) {
        markers.push({
          type: 'buy',
          idx: entryIdx,
          date: entryDate,
          price: Number(tr.entryPrice),
          tradeNo,
          label: '买点·持仓中',
          holding: true,
        })
        continue
      }

      const exitIdx = findDateIndex(exitDate)
      if (exitIdx >= 0 && exitIdx <= maxBarIndex) {
        markers.push({
          type: 'box',
          entryIdx,
          exitIdx: Math.max(entryIdx, exitIdx),
          entryDate,
          exitDate,
          entryPrice: Number(tr.entryPrice),
          exitPrice: Number(tr.exitPrice),
          pnl: Number(tr.pnl),
          returnPct: Number(tr.returnPct),
          tradeNo,
        })
      }

      markers.push({
        type: 'buy',
        idx: entryIdx,
        date: entryDate,
        price: Number(tr.entryPrice),
        tradeNo,
        label: tr.direction === 'short' ? '开空' : '买点',
      })

      if (exitIdx >= 0 && exitIdx <= maxBarIndex) {
        markers.push({
          type: 'sell',
          idx: exitIdx,
          date: exitDate,
          price: Number(tr.exitPrice),
          pnl: Number(tr.pnl),
          returnPct: Number(tr.returnPct),
          tradeNo,
          label: tr.direction === 'short' ? '平空' : '卖点',
        })
      }
    }
  }

  if (openPosition && openPosition.entryDate) {
    const openDate = String(openPosition.entryDate).slice(0, 10)
    if (!fullLastDate || openDate <= fullLastDate) {
      const openIdx = findDateIndex(openDate)
      if (openIdx >= 0 && openIdx <= maxBarIndex) {
        markers.push({
          type: 'buy',
          idx: openIdx,
          date: openDate,
          price: Number(openPosition.entryPrice),
          tradeNo: (Array.isArray(trades) ? trades.length : 0) + 1,
          label: '买点·持仓中',
          holding: true,
        })
      }
    }
  }

  return markers
}

export function paintNativePineTradeMarkers(G, markers, activeHighlight, {
  bars,
  start,
  end,
  left,
  right,
  top = 0,
  bottom,
  candleW = 6,
  xAt,
  yAt,
  theme = 'light',
}) {
  if (!G || !Array.isArray(markers) || !markers.length || !Array.isArray(bars) || !bars.length) return
  const dark = theme === 'dark'
  const activeTradeNo = activeHighlight && activeHighlight.tradeNo != null ? Number(activeHighlight.tradeNo) : null

  G.save()
  G.beginPath()
  G.rect(left, top, Math.max(1, right - left), Math.max(1, bottom - top))
  G.clip()

  // 1. Trade range boxes
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i]
    if (m.type !== 'box') continue
    if (m.exitIdx < start || m.entryIdx >= end) continue
    const eIdx = Math.max(start, Math.min(end - 1, m.entryIdx))
    const xIdx = Math.max(start, Math.min(end - 1, m.exitIdx))
    const x1 = xAt(eIdx) - candleW * 0.45
    const x2 = xAt(xIdx) + candleW * 0.45
    const yEntry = yAt(m.entryPrice)
    const yExit = yAt(m.exitPrice)
    if (!Number.isFinite(yEntry) || !Number.isFinite(yExit)) continue

    const boxTop = Math.max(top + 2, Math.min(yEntry, yExit) - 4)
    const boxH = Math.max(10, Math.min(bottom - 2, Math.max(yEntry, yExit) + 4) - boxTop)
    const boxW = Math.max(6, x2 - x1)
    const isWin = Number(m.pnl) >= 0
    const isSelected = activeTradeNo !== null && Number(m.tradeNo) === activeTradeNo

    G.setFillStyle(
      isWin
        ? (isSelected ? 'rgba(229, 57, 53, 0.20)' : 'rgba(229, 57, 53, 0.09)')
        : (isSelected ? 'rgba(30, 158, 98, 0.20)' : 'rgba(30, 158, 98, 0.09)'),
    )
    G.fillRect(x1, boxTop, boxW, boxH)
    G.setStrokeStyle(
      isWin
        ? (isSelected ? 'rgba(229, 57, 53, 0.88)' : 'rgba(229, 57, 53, 0.42)')
        : (isSelected ? 'rgba(30, 158, 98, 0.88)' : 'rgba(30, 158, 98, 0.42)'),
    )
    G.setLineWidth(isSelected ? 1.6 : 1)
    if (typeof G.setLineDash === 'function') G.setLineDash(isSelected ? [] : [3, 2])
    G.strokeRect(x1 + 0.5, boxTop + 0.5, Math.max(1, boxW - 1), Math.max(1, boxH - 1))
    if (typeof G.setLineDash === 'function') G.setLineDash([])

    // Entry-to-exit diagonal connector
    if (m.entryIdx >= start && m.exitIdx < end) {
      G.beginPath()
      G.moveTo(xAt(m.entryIdx), yEntry)
      G.lineTo(xAt(m.exitIdx), yExit)
      G.stroke()
    }

    if (Number.isFinite(m.returnPct) && boxW >= 28) {
      const pctText = `${m.returnPct >= 0 ? '+' : ''}${Number(m.returnPct).toFixed(1)}%`
      G.setFontSize(9)
      G.setTextAlign('center')
      G.setTextBaseline('bottom')
      G.setFillStyle(isWin ? '#e53935' : '#1e9e62')
      G.fillText(pctText, x1 + boxW / 2, Math.max(top + 11, boxTop - 1))
    }
  }

  // 2. Buy / Sell callout pins
  G.setFontSize(9)
  G.setTextBaseline('middle')
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i]
    if (m.type !== 'buy' && m.type !== 'sell') continue
    if (m.idx < start || m.idx >= end) continue
    const bar = bars[m.idx]
    if (!bar) continue
    const cx = xAt(m.idx)
    const isBuy = m.type === 'buy'
    const isSelected = activeTradeNo !== null && Number(m.tradeNo) === activeTradeNo
    const mainColor = isBuy ? '#e53935' : '#2563eb'
    const anchorPrice = isBuy ? Number(bar.low) : Number(bar.high)
    const anchorY = yAt(anchorPrice)
    const fillY = yAt(m.price)
    if (!Number.isFinite(anchorY)) continue

    // Exact execution price dot on candle
    if (Number.isFinite(fillY) && fillY >= top && fillY <= bottom) {
      G.setFillStyle(mainColor)
      G.beginPath()
      G.arc(cx, fillY, isSelected ? 3.5 : 2.5, 0, Math.PI * 2)
      G.fill()
    }

    const badgeText = isSelected ? `#${m.tradeNo} ${m.label}` : m.label
    const badgeW = ((typeof G.measureText === 'function' ? G.measureText(badgeText).width : 0) || badgeText.length * 9.5) + 8
    const badgeH = 14
    const rawBadgeY = isBuy ? anchorY + 6 : anchorY - badgeH - 6
    const badgeY = Math.max(top + 2, Math.min(bottom - badgeH - 2, rawBadgeY))
    const badgeX = Math.max(left + 2, Math.min(right - badgeW - 2, cx - badgeW / 2))

    G.setStrokeStyle(mainColor)
    G.setLineWidth(1)
    G.beginPath()
    G.moveTo(cx, anchorY)
    G.lineTo(cx, isBuy ? badgeY : badgeY + badgeH)
    G.stroke()

    G.setFillStyle(isSelected ? mainColor : (dark ? 'rgba(24, 26, 33, 0.92)' : 'rgba(255, 255, 255, 0.94)'))
    G.fillRect(badgeX, badgeY, badgeW, badgeH)
    G.setStrokeStyle(mainColor)
    G.setLineWidth(isSelected ? 1.5 : 1)
    G.strokeRect(badgeX + 0.5, badgeY + 0.5, Math.max(1, badgeW - 1), badgeH - 1)
    G.setFillStyle(isSelected ? '#ffffff' : mainColor)
    G.setTextAlign('center')
    G.fillText(badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2)
  }

  G.setTextBaseline('alphabetic')
  G.restore()
}
