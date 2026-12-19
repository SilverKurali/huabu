#!/usr/bin/env node
/**
 * huabu CLI —— 让 Agent 不碰 DOM、不截图就能驱动画布（客户端 / 服务端 / 后台）。
 *
 * 输出契约：**紧凑 JSON 到 stdout**（`--pretty` 才缩进）；诊断/警告一律走 stderr。
 * 退出码：0 成功 / 1 断言失败 / 2 用法错误 / 3 环境不可用（服务不通、未登录、无权限）/ 4 冲突。
 *
 * 所有能力都来自 operations.mjs —— 与 MCP 服务端共用同一张表，不许在这里另立分叉。
 */
import { OPERATIONS, EXIT, CliError, UsageError, CLI_VERSION, DEFAULT_BASE_URL, executeOperation, findOperationByCli, operationsWithPrefix, selectOperations } from './operations.mjs';
import { parseArgv, collectFlags, buildParams } from './parse.mjs';
import { pathToFileURL } from 'node:url';

/** 全局选项：不参与能力表参数，单独吃掉。 */
const GLOBAL_OPTIONS = new Set(['base-url', 'token', 'pretty', 'timeout', 'yes', 'help', 'verbose', 'scope']);

function splitGlobal(flags) {
  const global = new Map();
  const rest = [];
  for (const flag of flags) {
    if (GLOBAL_OPTIONS.has(flag.name)) {
      if (!global.has(flag.name)) global.set(flag.name, []);
      global.get(flag.name).push(flag.value);
    } else {
      rest.push(flag);
    }
  }
  return { global, rest };
}

function flagsToList(map) {
  const out = [];
  for (const [name, values] of map) for (const value of values) out.push({ name, value });
  return out;
}

function readGlobal(global, name, fallback) {
  const values = global.get(name);
  if (!values || values.length === 0) return fallback;
  const last = values[values.length - 1];
  if (last === false) return false;
  if (last === undefined) return true;
  return last;
}

function usageText(operations = OPERATIONS, scope = 'all') {
  const lines = [];
  lines.push(`huabu CLI ${CLI_VERSION} —— 画布（huabu）运维与自动化（scope=${scope}，${operations.length} 条能力）`);
  lines.push('');
  lines.push('用法：huabu <域> <动作> [位置参数] [--选项]');
  lines.push('全局选项：--base-url URL  --token TOKEN  --scope all|admin|user  --pretty  --timeout MS  --yes  --help');
  lines.push('');
  const byDomain = new Map();
  for (const op of operations) {
    if (!byDomain.has(op.domain)) byDomain.set(op.domain, []);
    byDomain.get(op.domain).push(op);
  }
  for (const [domain, ops] of byDomain) {
    lines.push(`[${domain}]（${ops.length}）`);
    for (const op of ops) {
      const args = (op.args || []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ');
      const s = `${op.scope}${op.danger ? '/danger' : ''}`;
      lines.push(`  ${op.cli} ${args}`.trimEnd() + `  · ${s} · ${op.summary}`);
    }
    lines.push('');
  }
  lines.push('退出码：0 成功 / 1 断言失败 / 2 用法错误 / 3 环境不可用 / 4 冲突');
  return lines.join('\n');
}

function opHelp(op) {
  const lines = [ `${op.cli} — ${op.summary}`, '' ];
  lines.push(`作用域：scope=${op.scope}${op.danger ? '，danger（必须 --yes）' : ''}`);
  if (op.http) lines.push(`HTTP：${op.http.method} ${op.http.path}`);
  if (op.args?.length) {
    lines.push('');
    lines.push('位置参数：');
    for (const a of op.args) lines.push(`  ${a.required ? '<' + a.name + '>' : '[' + a.name + ']'}  ${a.desc || ''}`);
  }
  if (op.options?.length) {
    lines.push('');
    lines.push('选项：');
    for (const o of op.options) {
      lines.push(`  --${o.name}${o.required ? '（必填）' : ''}  ${o.desc || ''}`);
    }
  }
  return lines.join('\n');
}

export function buildContext({ global, env, out, err, fetchImpl, readStdin }) {
  return {
    baseUrl: readGlobal(global, 'base-url', env.HUABU_BASE_URL || DEFAULT_BASE_URL),
    token: readGlobal(global, 'token', undefined),
    timeoutMs: Number(readGlobal(global, 'timeout', 15000)) || 15000,
    env,
    out,
    err,
    fetch: fetchImpl,
    readStdin: readStdin || defaultReadStdin,
  };
}

async function defaultReadStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** 找能力：从最长前缀开始试（`admin users adjust-credits` 三级命令）。 */
function resolveCommand(tokens, operations = OPERATIONS) {
  for (let take = Math.min(tokens.length, 4); take >= 1; take -= 1) {
    const head = tokens.slice(0, take);
    const op = findOperationByCli(head, operations);
    if (op) return { op, rest: tokens.slice(take) };
  }
  return { op: null, rest: tokens };
}

export async function main(argv, io = {}) {
  const out = io.out || ((text) => process.stdout.write(text));
  const err = io.err || ((text) => process.stderr.write(text));
  const env = io.env || process.env;

  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (e) {
    err(`${e.message}\n`);
    return EXIT.USAGE;
  }
  const { global, rest } = splitGlobal(parsed.flags);
  const pretty = Boolean(readGlobal(global, 'pretty', false));
  const emit = (data, exitCode = EXIT.OK) => {
    const text = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    out(`${text}\n`);
    return exitCode;
  };

  const scope = String(readGlobal(global, 'scope', env.HUABU_CLI_SCOPE || env.HUABU_MCP_SCOPE || 'all'));
  let activeOps;
  try {
    activeOps = selectOperations(scope);
  } catch (e) {
    err(`${e.message}\n`);
    return EXIT.USAGE;
  }

  const tokens = parsed.positionals;
  if (readGlobal(global, 'help', false) || tokens.length === 0 || tokens[0] === 'help') {
    // 用法/帮助是给人的诊断信息，一律走 stderr —— stdout 只留紧凑 JSON
    err(`${usageText(activeOps, scope)}\n`);
    return tokens.length === 0 && !readGlobal(global, 'help', false) ? EXIT.USAGE : EXIT.OK;
  }
  if (tokens[0] === 'version' || tokens[0] === '--version') {
    return emit({ ok: true, version: CLI_VERSION, scope, node: process.version, operations: activeOps.length });
  }

  const { op, rest: restTokens } = resolveCommand(tokens, activeOps);
  if (!op) {
    err(`未知命令：${tokens.join(' ')}\n`);
    const prefix = operationsWithPrefix(tokens, activeOps);
    const sameDomain = activeOps.filter((o) => o.domain === tokens[0] || (tokens[0] && o.cli.startsWith(`${tokens[0]} `)));
    const hint = (prefix.length ? prefix : sameDomain).map((o) => o.cli);
    if (hint.length) err(`你是不是想用其中之一：${hint.join(' / ')}\n`);
    err('运行 `huabu help` 看全部能力。\n');
    return EXIT.USAGE;
  }
  if (readGlobal(global, 'help', false)) {
    err(`${opHelp(op)}\n`);
    return EXIT.OK;
  }

  const ctx = buildContext({ global, env, out, err, fetchImpl: io.fetchImpl });

  // 参数：位置参数顺序 + 该能力的选项
  let params;
  try {
    params = buildParams(op, { positionals: restTokens, flagMap: collectFlags(rest) });
  } catch (e) {
    err(`${e.message}\n`);
    err(`用法：huabu ${op.cli} ${(op.args || []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ')}${(op.options || []).map((o) => ` [--${o.name} …]`).join('')}\n`);
    return EXIT.USAGE;
  }

  // 危险闸门：danger 的操作必须显式 --yes
  if (op.danger) {
    const yes = readGlobal(global, 'yes', false);
    if (yes !== true && yes !== 'true') {
      err(`拒绝执行：${op.cli} 被标记为 danger（scope=${op.scope}），确认要动真实数据/费用就加 --yes\n`);
      return EXIT.USAGE;
    }
    err(`[huabu] danger 操作已确认：${op.cli}（scope=${op.scope}）\n`);
  }

  try {
    const { data, exitCode } = await executeOperation(op, params, ctx);
    // 少数命令（如 `auth token --raw`）要输出裸文本给 shell 用，其余一律紧凑 JSON
    if (op.rawOutput && typeof data === 'string') {
      out(`${data}\n`);
      return exitCode;
    }
    return emit(data, exitCode);
  } catch (e) {
    if (e instanceof CliError || e instanceof UsageError) {
      const payload = e instanceof CliError ? e.toJSON() : { ok: false, code: 'usage_error', message: e.message };
      emit(payload, e instanceof CliError ? e.exitCode : EXIT.USAGE);
      err(`${payload.message}\n`);
      return e instanceof CliError ? e.exitCode : EXIT.USAGE;
    }
    emit({ ok: false, code: 'internal_error', message: e?.message || String(e) }, EXIT.ENV);
    err(`${e?.stack || e}\n`);
    return EXIT.ENV;
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun || process.env.HUABU_CLI_FORCE_MAIN === '1') {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
