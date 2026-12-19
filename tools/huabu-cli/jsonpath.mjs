/**
 * 极简 JSONPath 子集 + 断言求值器。
 *
 * 只支持验收真正需要的三件事，故意不做完整 JSONPath：
 *   - `a.b.0.c`  点号取键，纯数字段当下标取数组元素；
 *   - `a.b.#`    `#` 取「当前值的长度」：数组/字符串取 length，对象取键数；
 *   - `a.b.0.c?` 结尾 `?` 表示「存在且非 null」，结果折叠成 true/false。
 * 断言形态：`<路径><运算符><字面量>`，运算符为 `>` `>=` `<` `<=` `==` `!=`；
 * 没有运算符时按「真值」判定（非 null / 非空数组 / 非空字符串 / 非 false / 非 0 之外的值都算过）。
 *
 * 为什么不用库：仓库要求零第三方依赖，而且验收断言必须可解释——`actual` 原样回吐，
 * 失败时人能一眼看出是「数据不对」还是「断言写错了」。
 */

const OPERATORS = ['>=', '<=', '==', '!=', '>', '<'];

/** 把 `$.a.b` / `a.b` 切成段。 */
export function splitPath(path) {
  return String(path)
    .trim()
    .replace(/^\$\.?/, '')
    .split('.')
    .filter((s) => s.length > 0);
}

/**
 * 求一个路径的值。
 * @returns {{found: boolean, value: any}}
 */
export function execPath(doc, path) {
  const segs = splitPath(path);
  let cur = doc;
  for (const seg of segs) {
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (seg === '#') {
      if (Array.isArray(cur) || typeof cur === 'string') cur = cur.length;
      else if (typeof cur === 'object') cur = Object.keys(cur).length;
      else return { found: false, value: undefined };
      continue;
    }
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return { found: false, value: undefined };
      const idx = Number(seg);
      if (idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
      continue;
    }
    if (typeof cur === 'object') {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) {
        return { found: false, value: undefined };
      }
      cur = cur[seg];
      continue;
    }
    return { found: false, value: undefined };
  }
  return { found: cur !== undefined, value: cur };
}

function parseLiteral(raw) {
  const text = String(raw).trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (text === '') return '';
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  // 允许带引号的字符串：`== "ok"`
  const unquoted = text.replace(/^(['"])(.*)\1$/, '$2');
  return unquoted;
}

/** 把 `a.b.#>0` 拆成 {path, op, expected}；无运算符时 op 为 null。 */
export function parseAssertion(expr) {
  const text = String(expr).trim();
  for (const op of OPERATORS) {
    const at = text.indexOf(op);
    if (at > 0) {
      return {
        path: text.slice(0, at).trim(),
        op,
        expected: parseLiteral(text.slice(at + op.length)),
        existsOnly: false,
      };
    }
  }
  if (text.endsWith('?')) {
    return { path: text.slice(0, -1).trim(), op: null, expected: undefined, existsOnly: true };
  }
  return { path: text, op: null, expected: undefined, existsOnly: false };
}

function truthy(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  if (typeof value === 'number') return value !== 0;
  return Boolean(value);
}

function compare(actual, expected) {
  const numeric =
    typeof actual === 'number' && typeof expected === 'number' && Number.isFinite(actual);
  if (numeric) return actual - expected;
  const a = String(actual);
  const b = String(expected);
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 对一份文档求一条断言。
 * @returns {{expr: string, actual: any, pass: boolean, reason?: string}}
 */
export function evalAssertion(doc, expr) {
  const spec = parseAssertion(expr);
  const { found, value } = execPath(doc, spec.path);
  const base = { expr: String(expr) };

  if (spec.existsOnly) {
    const pass = found && value !== null && value !== undefined;
    return { ...base, actual: pass, pass, reason: pass ? undefined : '路径不存在或为 null' };
  }
  if (spec.op === null) {
    const pass = found && truthy(value);
    return {
      ...base,
      actual: found ? value : null,
      pass,
      reason: pass ? undefined : found ? '值为空/假' : '路径不存在',
    };
  }
  if (!found) {
    return { ...base, actual: null, pass: false, reason: '路径不存在' };
  }
  let pass;
  switch (spec.op) {
    case '>':
      pass = compare(value, spec.expected) > 0;
      break;
    case '>=':
      pass = compare(value, spec.expected) >= 0;
      break;
    case '<':
      pass = compare(value, spec.expected) < 0;
      break;
    case '<=':
      pass = compare(value, spec.expected) <= 0;
      break;
    case '==':
      pass = compare(value, spec.expected) === 0;
      break;
    case '!=':
      pass = compare(value, spec.expected) !== 0;
      break;
    default:
      pass = false;
  }
  return {
    ...base,
    actual: value,
    pass,
    reason: pass ? undefined : `期望 ${spec.op} ${JSON.stringify(spec.expected)}`,
  };
}

/** 批量求值，返回统一结构（verify 家族的输出契约）。 */
export function runAssertions(doc, exprs) {
  const checks = exprs.map((expr) => evalAssertion(doc, expr));
  return { ok: checks.every((c) => c.pass), checks };
}
