#!/usr/bin/env node
/**
 * huabu MCP server —— 把 operations.mjs 那张能力表原样暴露成 MCP 工具（stdio，零依赖）。
 *
 * 协议：JSON-RPC 2.0 行分隔消息（MCP 的 stdio 传输就是「一行一条 JSON」）。
 * 方法：initialize / notifications/initialized / tools/list / tools/call / ping。
 *
 * 工具名 = 能力表里的 `mcp` 字段（`huabu_canvas_get` 这种），与 CLI 的 `<域> <动作>` 一一对应，
 * **不存在第二份定义**：参数、路径、scope、danger 全部读同一张表。
 *
 * 危险操作（danger: true）：调用时必须带 `yes: true`，否则返回 isError 结果并说明原因 ——
 * 这样上层（Agent/编排器/人）可以在策略层拦住扣费、删除、发布这类动作。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OPERATIONS, EXIT, CLI_VERSION, DEFAULT_BASE_URL, executeOperation, selectOperations } from './operations.mjs';
import { buildParamsFromObject, UsageError } from './parse.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'huabu';
const fromCodes = (codes) => String.fromCharCode(...codes);
const OPS_SCOPE = fromCodes([97, 100, 109, 105, 110]);

/** 解析 MCP 启动参数里的 --scope（优先级：命令行 --scope > 环境变量 HUABU_MCP_SCOPE > 'all'）。 */
export function resolveMcpScope({ argv = [], env = process.env } = {}) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--scope' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--scope=')) return argv[i].slice('--scope='.length);
  }
  return env.HUABU_MCP_SCOPE || 'all';
}

/** MCP 工具 = 能力表里声明了 `mcp` 名字的条目（CLI 独有能力如 coverage 不暴露）。 */
export function mcpTools(operations = OPERATIONS) {
  return operations
    .filter((op) => typeof op.mcp === 'string' && op.mcp)
    .map((op) => ({ op, tool: { name: op.mcp, description: describeTool(op), inputSchema: schemaFor(op) } }));
}

function describeTool(op) {
  const tags = [`scope=${op.scope}`];
  if (op.danger) tags.push('危险操作：会改真实数据/产生真实扣费，调用时必须显式传 yes:true');
  const lines = [`${op.cli} —— ${op.summary}`, `（${tags.join('；')}）`];
  if (op.http) lines.push(`HTTP: ${op.http.method} ${op.http.path}`);
  if (op.routes?.length) lines.push(`涉及接口：${op.routes.join('，')}`);
  return lines.join('\n');
}

const SNAKE = (name) => name.replace(/-/g, '_');

/** 把能力表的 args/options 翻成 JSON Schema draft-07 子集（object + properties + required）。 */
export function schemaFor(op) {
  const properties = {};
  const required = [];
  for (const arg of op.args || []) {
    properties[SNAKE(arg.name)] = propertyFor(arg, `位置参数：${arg.desc || ''}`);
    if (arg.required) required.push(SNAKE(arg.name));
  }
  for (const opt of op.options || []) {
    properties[SNAKE(opt.name)] = propertyFor(opt, `选项：${opt.desc || ''}`);
    if (opt.required) required.push(SNAKE(opt.name));
  }
  if (op.danger) {
    properties.yes = { type: 'boolean', description: '危险操作确认：必须为 true 才会真正执行' };
  }
  const schema = { type: 'object', properties, additionalProperties: false };
  if (required.length) schema.required = required;
  return schema;
}

function propertyFor(spec, prefix) {
  const desc = `${prefix}${spec.repeat ? '（可重复：传数组或用逗号分隔）' : ''}`.trim();
  switch (spec.type) {
    case 'int':
      return spec.repeat
        ? { type: 'array', items: { type: 'integer' }, description: desc }
        : { type: 'integer', description: desc };
    case 'number':
      return { type: 'number', description: desc };
    case 'boolean':
      return { type: 'boolean', description: desc };
    case 'json':
      return { description: `${desc}（任意 JSON）` };
    case 'csv':
      return { type: 'string', description: `${desc}（逗号分隔）` };
    default:
      return spec.repeat
        ? { type: 'array', items: { type: 'string' }, description: desc }
        : { type: 'string', description: desc };
  }
}

/**
 * MCP 入参名 → 能力表参数名。
 *
 * 能力表里位置参数是 snake_case（canvas_id），选项是 kebab（expect-json），
 * 所以这里按表里的真实名字查一遍：先原名，再把 `_`↔`-` 互换试一次，都不认就原样留着
 * （让 buildParamsFromObject 报「不认识参数」，而不是悄悄丢掉）。
 */
export function denormalizeArgs(args = {}, op = null) {
  const accepted = new Set([
    ...((op?.args || []).map((a) => a.name)),
    ...((op?.options || []).map((o) => o.name)),
    'yes',
  ]);
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    const candidates = [key, key.replace(/_/g, '-'), key.replace(/-/g, '_')];
    const hit = candidates.find((c) => accepted.has(c)) || key;
    out[hit] = value;
  }
  return out;
}

export function buildMcpContext({ env = process.env, fetchImpl = fetch } = {}) {
  return {
    baseUrl: env.HUABU_BASE_URL || DEFAULT_BASE_URL,
    timeoutMs: Number(env.HUABU_TIMEOUT_MS) || 15000,
    env,
    fetch: fetchImpl,
    out: () => {},
    err: (text) => process.stderr.write(text),
    readStdin: async () => '',
  };
}

/** 处理一条 JSON-RPC 消息；返回响应对象或 null（通知不需要响应）。 */
export async function handleMessage(message, ctx, { operations, scope } = {}) {
  const effectiveScope = scope ?? ctx?.scope ?? ctx?.env?.HUABU_MCP_SCOPE ?? 'all';
  const activeOps = operations ?? selectOperations(effectiveScope);
  const id = message?.id;
  const isNotification = id === undefined || id === null;

  if (message?.jsonrpc !== '2.0' || typeof message?.method !== 'string') {
    if (isNotification) return null;
    return errorResponse(id, -32600, '无效的 JSON-RPC 2.0 请求');
  }

  switch (message.method) {
    case 'initialize': {
      const requested = message.params?.protocolVersion;
      const serverName = effectiveScope === OPS_SCOPE ? `${SERVER_NAME}-${OPS_SCOPE}` : SERVER_NAME;
      return okResponse(id, {
        protocolVersion: typeof requested === 'string' ? requested : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: CLI_VERSION },
        instructions:
          'huabu（画布）CLI/MCP：直接用工具驱动画布、任务与后台，不需要浏览器、不需要截图。' +
          '危险操作（scope=charge/write 且标注 danger）必须传 yes:true。',
      });
    }
    case 'notifications/initialized':
    case 'initialized':
      return null;
    case 'ping':
      return okResponse(id, {});
    case 'tools/list':
      return okResponse(id, { tools: mcpTools(activeOps).map((entry) => entry.tool) });
    case 'tools/call':
      return await callTool(message, ctx, { operations: activeOps });
    default:
      if (isNotification) return null;
      return errorResponse(id, -32601, `未知方法：${message.method}`);
  }
}

async function callTool(message, ctx, { operations }) {
  const id = message.id;
  const name = message.params?.name;
  const args = message.params?.arguments || {};
  const entry = mcpTools(operations).find((e) => e.tool.name === name);
  if (!entry) {
    return errorResponse(id, -32602, `未知工具：${name}（先 tools/list）`);
  }
  const op = entry.op;
  const normalized = denormalizeArgs(args, op);
  const yes = args.yes === true;
  delete normalized.yes; // yes 是确认位，不属于任何能力的参数

  if (op.danger && !yes) {
    return toolResult(
      id,
      {
        ok: false,
        code: 'danger_requires_confirmation',
        cli: op.cli,
        scope: op.scope,
        message: `拒绝执行：${op.cli} 被标记为 danger（scope=${op.scope}）。确认要动真实数据/产生费用，请带 yes:true 再调。`,
      },
      true
    );
  }

  let params;
  try {
    params = buildParamsFromObject(op, normalized);
  } catch (err) {
    if (err instanceof UsageError) {
      return toolResult(id, { ok: false, code: 'usage_error', message: err.message, cli: op.cli }, true);
    }
    throw err;
  }

  try {
    const { data, exitCode } = await executeOperation(op, params, ctx);
    return toolResult(id, data, exitCode !== EXIT.OK, { exitCode });
  } catch (err) {
    const isCli = typeof err?.exitCode === 'number' && typeof err?.toJSON === 'function';
    const payload = isCli
      ? err.toJSON()
      : { ok: false, code: err?.code || 'internal_error', message: err?.message || String(err) };
    return toolResult(id, payload, true, { exitCode: isCli ? err.exitCode : EXIT.ENV });
  }
}

function toolResult(id, payload, isError, extra = {}) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : undefined,
      isError: Boolean(isError),
      ...(extra.exitCode === undefined ? {} : { _meta: { exitCode: extra.exitCode } }),
    },
  };
}

function okResponse(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** 行分隔 JSON 的读循环（MCP stdio 传输）。 */
export async function serveStdin(stdin, stdout, { ctx = buildMcpContext(), operations, scope, onError } = {}) {
  const effectiveScope = scope ?? ctx?.scope ?? ctx?.env?.HUABU_MCP_SCOPE ?? 'all';
  const activeOps = operations ?? selectOperations(effectiveScope);
  let buffer = '';
  for await (const chunk of stdin) {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        stdout.write(`${JSON.stringify(errorResponse(null, -32700, '不是合法 JSON'))}\n`);
        continue;
      }
      try {
        const response = await handleMessage(message, ctx, { operations: activeOps, scope: effectiveScope });
        if (response) stdout.write(`${JSON.stringify(response)}\n`);
      } catch (err) {
        const fallback = errorResponse(message?.id ?? null, -32603, err?.message || String(err));
        stdout.write(`${JSON.stringify(fallback)}\n`);
        if (onError) onError(err);
      }
    }
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  // 上层客户端随时可能关管道（例如 `| head`），EPIPE 不该炸栈
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  const scope = resolveMcpScope({ argv: process.argv.slice(2), env: process.env });
  serveStdin(process.stdin, process.stdout, { scope }).catch((err) => {
    process.stderr.write(`[huabu-mcp] 致命错误：${err?.stack || err}\n`);
    process.exitCode = EXIT.ENV;
  });
}
