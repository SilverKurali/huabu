/**
 * 命令行参数解析与参数强制转换（零依赖）。
 *
 * 约定（README 里也写死）：
 *   - 位置参数按能力表 `args` 的顺序取；
 *   - `--name value` 与 `--name=value` 等价；
 *   - 裸 `--flag` 视为 true（布尔型选项还可写 `--flag false`）；
 *   - `--` 之后全是位置参数（给 `verify http POST /api/x -- --weird-flag` 这种留后门）。
 */

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2; // EXIT.USAGE：用法错误
    this.code = 'usage_error';
  }
}

/**
 * @returns {{positionals: string[], flags: Array<{name: string, value: string|boolean, raw: string}>}}
 */
export function parseArgv(argv) {
  const positionals = [];
  const flags = [];
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (typeof token !== 'string') {
      throw new UsageError('内部错误：argv 里出现了非字符串');
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        flags.push({ name: body.slice(0, eq), value: body.slice(eq + 1), raw: token });
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !String(next).startsWith('--')) {
          flags.push({ name: body, value: String(next), raw: token });
          i += 1;
        } else {
          flags.push({ name: body, value: true, raw: token });
        }
      }
      i += 1;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      throw new UsageError(`不认识的短选项 ${token}（本工具只用长选项，如 --pretty）`);
    }
    positionals.push(token);
    i += 1;
  }
  return { positionals, flags };
}

/** 同名选项出现多次时返回数组（重复选项在能力表里用 repeat: true 声明）。 */
export function collectFlags(flags) {
  const map = new Map();
  for (const f of flags) {
    if (!map.has(f.name)) map.set(f.name, []);
    map.get(f.name).push(f.value);
  }
  return map;
}

const BOOL_TRUE = new Set(['true', '1', 'yes', 'y', 'on']);
const BOOL_FALSE = new Set(['false', '0', 'no', 'n', 'off']);

export function coerce(type, raw, name) {
  switch (type) {
    case 'string':
      if (raw === true) throw new UsageError(`选项 --${name} 需要一个值`);
      return String(raw);
    case 'int': {
      if (raw === true) throw new UsageError(`选项 --${name} 需要一个整数`);
      if (!/^-?\d+$/.test(String(raw).trim())) {
        throw new UsageError(`选项 --${name} 需要整数，收到 "${raw}"`);
      }
      return Number(raw);
    }
    case 'number': {
      if (raw === true) throw new UsageError(`选项 --${name} 需要一个数字`);
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new UsageError(`选项 --${name} 需要数字，收到 "${raw}"`);
      return n;
    }
    case 'boolean': {
      if (raw === true) return true;
      const text = String(raw).trim().toLowerCase();
      if (BOOL_TRUE.has(text)) return true;
      if (BOOL_FALSE.has(text)) return false;
      throw new UsageError(`选项 --${name} 是布尔值，只接受 true/false，收到 "${raw}"`);
    }
    case 'json': {
      if (raw === true) throw new UsageError(`选项 --${name} 需要一段 JSON 文本`);
      try {
        return JSON.parse(String(raw));
      } catch {
        throw new UsageError(`选项 --${name} 不是合法 JSON`);
      }
    }
    case 'csv': {
      if (raw === true) throw new UsageError(`选项 --${name} 需要逗号分隔的值`);
      return String(raw)
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }
    default:
      return raw === true ? true : String(raw);
  }
}

/**
 * 按能力表把「位置参数 + 选项」拼成统一参数对象（CLI 与 MCP 共用）。
 *
 * @param {object} op 能力表条目
 * @param {{positionals?: string[], flagMap?: Map<string, any[]>}} input
 */
export function buildParams(op, { positionals = [], flagMap = new Map() } = {}) {
  const params = {};
  const args = op.args || [];
  const options = op.options || [];

  if (positionals.length > args.length) {
    throw new UsageError(
      `参数过多：${op.cli} 最多接受 ${args.length} 个位置参数，收到 ${positionals.length} 个`
    );
  }
  args.forEach((arg, idx) => {
    const value = positionals[idx];
    if (value === undefined) {
      if (arg.required) throw new UsageError(`${op.cli} 缺少必填参数 <${arg.name}>`);
      if (arg.default !== undefined) params[arg.name] = arg.default;
      return;
    }
    params[arg.name] = coerce(arg.type || 'string', value, arg.name);
  });

  const known = new Set(options.map((o) => o.name));
  for (const name of flagMap.keys()) {
    if (!known.has(name)) {
      const hint = options.length ? `（可用：${options.map((o) => '--' + o.name).join(' ')}）` : '';
      throw new UsageError(`${op.cli} 不认识选项 --${name}${hint}`);
    }
  }
  for (const opt of options) {
    const raws = flagMap.get(opt.name);
    if (raws === undefined) {
      if (opt.required) throw new UsageError(`${op.cli} 缺少必填选项 --${opt.name}`);
      if (opt.default !== undefined) params[opt.name] = opt.default;
      continue;
    }
    if (opt.repeat) {
      params[opt.name] = raws.map((raw) => coerce(opt.type || 'string', raw, opt.name));
    } else {
      if (raws.length > 1) throw new UsageError(`${op.cli} 的 --${opt.name} 只能给一次`);
      params[opt.name] = coerce(opt.type || 'string', raws[0], opt.name);
    }
  }
  return params;
}

/** MCP 侧：工具参数是命名对象，只做类型校验与未知键拒绝。 */
export function buildParamsFromObject(op, object = {}) {
  const params = {};
  const argsByName = new Map((op.args || []).map((a) => [a.name, a]));
  const optionsByName = new Map((op.options || []).map((o) => [o.name, o]));

  for (const [key, value] of Object.entries(object || {})) {
    if (!argsByName.has(key) && !optionsByName.has(key)) {
      throw new UsageError(`${op.mcp} 不认识参数 ${key}`);
    }
    const spec = argsByName.get(key) || optionsByName.get(key);
    if (Array.isArray(value) && spec.repeat) {
      // repeat 选项（MCP 里是数组）：逐项按声明类型转换，不要 stringify 成 "[...]"
      params[key] = value.map((v) => coerce(spec.type === 'string' ? 'string' : spec.type, v, key));
      continue;
    }
    if (Array.isArray(value) && spec.type === 'csv') {
      params[key] = value.map((v) => String(v));
      continue;
    }
    if (Array.isArray(value) && spec.type === 'json') {
      params[key] = value;
      continue;
    }
    if (spec.type === 'boolean' && typeof value === 'boolean') {
      params[key] = value;
      continue;
    }
    if ((spec.type === 'int' || spec.type === 'number') && typeof value === 'number') {
      params[key] = value;
      continue;
    }
    if (spec.type === 'json' && typeof value === 'object') {
      params[key] = value;
      continue;
    }
    params[key] = coerce(spec.type || 'string', typeof value === 'object' ? JSON.stringify(value) : value, key);
  }

  for (const spec of [...(op.args || []), ...(op.options || [])]) {
    if (params[spec.name] !== undefined) continue;
    if (spec.required) throw new UsageError(`${op.mcp} 缺少必填参数 ${spec.name}`);
    if (spec.default !== undefined) params[spec.name] = spec.default;
  }
  return params;
}
