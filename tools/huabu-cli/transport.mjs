/**
 * 画布（huabu）共享 HTTP 传输层与路由能力构造器（零第三方依赖）。
 *
 * 供 CLI、MCP 与各业务域模块共用：
 *   - 统一 token / Key 读取与注入（显式参数 > 环境变量 > 本地凭据文件）；
 *   - requestJson / buildQuery / encodePath：JSON 请求、查询串构建、路径模板编码；
 *   - uploadFile：基于内置 FormData + Blob + fs.readFileSync 的 multipart/form-data 上传；
 *   - downloadBinary：二进制下载（支持 GET/POST、保存到 --out 或返回 base64 + 元信息）；
 *   - collectSse：读取 text/event-stream 到结束并返回结构化事件与拼接文本（带超时）；
 *   - makeRouteOp：按声明式规范构造带 JSON Schema 参数与 HTTP 元数据的能力条目。
 *
 * 注意：本模块会被创作者单文件插件直接打包，绝不引入任何后台域逻辑或禁用词。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { UsageError } from './parse.mjs';

/** 退出码：CLI 与 MCP 统一沿用这套常量。 */
export const EXIT = {
  OK: 0,
  ASSERT: 1,
  USAGE: 2,
  ENV: 3,
  CONFLICT: 4,
};

export const DEFAULT_BASE_URL = 'http://127.0.0.1:8000';

export const REQUEST_TIMEOUT_MS = 15000;
export const UPLOAD_TIMEOUT_MS = 60000;
export const SSE_TIMEOUT_MS = 120000;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 统一错误：带退出码，CLI 直接拿它当进程退出码。 */
export class CliError extends Error {
  constructor(message, { exitCode = EXIT.USAGE, code = 'usage_error', detail } = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }

  toJSON() {
    const out = { ok: false, code: this.code, message: this.message };
    if (this.detail !== undefined) out.detail = this.detail;
    return out;
  }
}

// --------------------------------------------------------------------------- //
// 凭据存储
// --------------------------------------------------------------------------- //

export function tokenFilePath(env = process.env) {
  if (env.HUABU_TOKEN_FILE) return env.HUABU_TOKEN_FILE;
  return path.join(os.homedir(), '.config', 'huabu', 'token.json');
}

export function readTokenFile(env = process.env) {
  const file = tokenFilePath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed.token !== 'string') return null;
    return { ...parsed, file };
  } catch {
    /* 文件不存在或非合法 JSON 时按未登录处理 */
    return null;
  }
}

export function writeTokenFile(payload, env = process.env) {
  const file = tokenFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

export function clearTokenFile(env = process.env) {
  const file = tokenFilePath(env);
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    /* 删除不存在的文件按幂等返回 false */
    return false;
  }
}

/** 解析本次请求用哪个凭据：显式参数 > 环境变量 > 本地凭据文件。 */
export function resolveToken(ctx) {
  if (ctx.token) return { token: ctx.token, source: 'explicit' };
  if (ctx.env?.HUABU_TOKEN) return { token: ctx.env.HUABU_TOKEN, source: 'env' };
  const saved = readTokenFile(ctx.env ?? process.env);
  if (saved) return { token: saved.token, source: 'file', saved };
  return { token: null, source: 'none' };
}

// --------------------------------------------------------------------------- //
// URL / 路径 / 查询参数
// --------------------------------------------------------------------------- //

/**
 * 构建 URLSearchParams（自动跳过 undefined / null / 空串，数组展开为同名多项）。
 * 保留 0 与 false。
 */
export function buildQuery(query) {
  const params = new URLSearchParams();
  if (!query) return params;
  if (query instanceof URLSearchParams) {
    for (const [k, v] of query.entries()) params.append(k, v);
    return params;
  }
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') params.append(key, String(item));
      }
      continue;
    }
    params.set(key, String(value));
  }
  return params;
}

export function buildUrl(baseUrl, pathname, query) {
  const base = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const url = new URL(base + pathname);
  const qs = buildQuery(query);
  for (const [key, value] of qs.entries()) {
    url.searchParams.append(key, value);
  }
  return url;
}

/** 路径模板参数填充并 URL 编码（同时兼容 snake_case 与 kebab-case 参数名）。 */
export function encodePath(template, params = {}) {
  return template.replace(/\{(\w+)\}/g, (_, key) => {
    let value = params[key];
    if (value === undefined) {
      const kebab = key.replace(/_/g, '-');
      if (kebab !== key) value = params[kebab];
    }
    if (value === undefined || value === null || value === '') {
      throw new UsageError(`缺少路径参数 ${key}`);
    }
    return encodeURIComponent(String(value));
  });
}

export const fillPath = encodePath;

// --------------------------------------------------------------------------- //
// 状态码分类与统一错误
// --------------------------------------------------------------------------- //

/** 服务端错误的退出码映射。 */
export function classifyStatus(status, json) {
  const hasCode = Boolean(json && typeof json.code === 'string');
  if (status === 401 || status === 403) return EXIT.ENV;
  if (status === 409) return EXIT.CONFLICT;
  if (status === 404 && !hasCode) return EXIT.ENV; // FastAPI 默认 404：路由本身不存在
  if (status >= 500) return EXIT.ENV;
  return EXIT.ASSERT;
}

/** 收紧一层：非 2xx 一律抛 CliError（带服务端顶层 code/message）。 */
export function ensureOk(res, { what = '请求' } = {}) {
  if (res.ok) return res;
  const json = res.json;
  const hasCode = Boolean(json && typeof json.code === 'string');
  const code = hasCode ? json.code : res.status === 404 ? 'route_missing' : `http_${res.status}`;
  const message = hasCode
    ? json.message || code
    : res.status === 404
      ? `服务端没有这个接口（${what} 返回 404，响应体无 code）：${res.url}`
      : (res.text || '').slice(0, 300) || `HTTP ${res.status}`;
  const exitCode = classifyStatus(res.status, json);
  throw new CliError(message, {
    exitCode,
    code,
    detail: { status: res.status, url: res.url, body: json ?? res.text?.slice(0, 500) },
  });
}

function tryParseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    /* 非 JSON 响应体留给调用方按文本处理 */
    return null;
  }
}

function networkError(url, method, limit, err) {
  const reason = err?.name === 'AbortError' ? `请求超时（${limit}ms）` : err?.message || String(err);
  return new CliError(`无法连接服务端 ${url.origin}：${reason}`, {
    exitCode: EXIT.ENV,
    code: 'network_error',
    detail: { url: url.toString(), method },
  });
}

// --------------------------------------------------------------------------- //
// JSON 请求
// --------------------------------------------------------------------------- //

/**
 * 一次底层 HTTP 调用。不根据状态码抛错（由调用方决定语义），
 * 只有网络层失败（连不上/超时）才抛 ENV 级错误。
 */
export async function httpRequest(ctx, { method = 'GET', path: pathname, query, body, headers: extraHeaders, timeoutMs } = {}) {
  const url = buildUrl(ctx.baseUrl, pathname, query);
  const headers = { accept: 'application/json', ...(extraHeaders || {}) };
  const { token } = resolveToken(ctx);
  if (token && !headers.authorization) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const controller = new AbortController();
  const limit = timeoutMs ?? ctx.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), limit);
  const fetchImpl = ctx.fetch || globalThis.fetch;
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
    });
    const text = await res.text();
    const json = tryParseJson(text);
    return {
      status: res.status,
      ok: res.ok,
      json,
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      url: url.toString(),
      headers: res.headers,
    };
  } catch (err) {
    throw networkError(url, method, limit, err);
  } finally {
    clearTimeout(timer);
  }
}

/** 高层 JSON 请求：自动校验 2xx（或 allowStatus），返回解析后的 JSON 对象。 */
export async function requestJson(
  ctx,
  { method = 'GET', path: pathname, query, body, headers, timeoutMs, what = '请求', allowStatus } = {}
) {
  const res = await httpRequest(ctx, { method, path: pathname, query, body, headers, timeoutMs });
  if (allowStatus && allowStatus(res)) return res.json ?? { ok: true };
  ensureOk(res, { what });
  return res.json ?? { ok: true };
}

// --------------------------------------------------------------------------- //
// Multipart 文件上传
// --------------------------------------------------------------------------- //

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.srt': 'text/plain',
  '.vtt': 'text/vtt',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.zip': 'application/zip',
};

export function guessMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/**
 * 以 multipart/form-data 上传本地文件（零第三方依赖，使用内置 FormData + Blob）。
 */
export async function uploadFile(
  ctx,
  {
    method = 'POST',
    path: pathname,
    filePath,
    field = 'file',
    fields,
    filename,
    contentType,
    query,
    timeoutMs,
    what = 'upload',
  } = {}
) {
  if (!filePath || typeof filePath !== 'string') {
    throw new UsageError('缺少上传文件路径');
  }
  const resolvedPath = path.resolve(filePath);
  let buf;
  try {
    buf = fs.readFileSync(resolvedPath);
  } catch (err) {
    throw new UsageError(`读不到上传文件 ${filePath}：${err.message}`);
  }

  const form = new FormData();
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined || v === null) continue;
    form.append(k, String(v));
  }
  const mime = contentType || guessMimeType(resolvedPath);
  const uploadName = filename || path.basename(resolvedPath);
  form.append(field, new Blob([buf], { type: mime }), uploadName);

  const url = buildUrl(ctx.baseUrl, pathname, query);
  const headers = { accept: 'application/json' };
  const { token } = resolveToken(ctx);
  if (token) headers.authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const limit = timeoutMs ?? ctx.timeoutMs ?? UPLOAD_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), limit);
  const fetchImpl = ctx.fetch || globalThis.fetch;
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      body: form,
      signal: controller.signal,
    });
    const text = await res.text();
    const wrapped = {
      status: res.status,
      ok: res.ok,
      json: tryParseJson(text),
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      url: url.toString(),
      headers: res.headers,
    };
    ensureOk(wrapped, { what });
    return wrapped.json ?? { ok: true };
  } catch (err) {
    if (err instanceof CliError || err instanceof UsageError) throw err;
    throw networkError(url, method, limit, err);
  } finally {
    clearTimeout(timer);
  }
}

// --------------------------------------------------------------------------- //
// 二进制下载（支持 GET 与 POST JSON -> 二进制响应）
// --------------------------------------------------------------------------- //

function pickBinaryHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return {};
  const picked = {};
  const keys = [
    ['content-disposition', 'content_disposition'],
    ['etag', 'etag'],
    ['x-exported-count', 'exported_count'],
    ['x-skipped-count', 'skipped_count'],
    ['x-plugin-version', 'plugin_version'],
    ['x-plugin-sha256', 'plugin_sha256'],
  ];
  for (const [hdr, outKey] of keys) {
    const val = headers.get(hdr);
    if (val !== null && val !== undefined && val !== '') picked[outKey] = val;
  }
  return picked;
}

/**
 * 下载二进制响应：
 *   - 给 `outPath` 时落盘并返回 `{ ok, saved: true, out, bytes, content_type, ... }`；
 *   - 省略 `outPath` 时返回 `{ ok, saved: false, bytes, content_type, base64, ... }`。
 */
export async function downloadBinary(
  ctx,
  { method = 'GET', path: pathname, query, body, outPath, timeoutMs, what = 'download' } = {}
) {
  const url = buildUrl(ctx.baseUrl, pathname, query);
  const headers = { accept: '*/*' };
  const { token } = resolveToken(ctx);
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const controller = new AbortController();
  const limit = timeoutMs ?? ctx.timeoutMs ?? UPLOAD_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), limit);
  const fetchImpl = ctx.fetch || globalThis.fetch;
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      ensureOk(
        {
          status: res.status,
          ok: false,
          json: tryParseJson(text),
          text,
          bytes: Buffer.byteLength(text, 'utf8'),
          url: url.toString(),
          headers: res.headers,
        },
        { what }
      );
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers?.get?.('content-type') || 'application/octet-stream';
    const meta = pickBinaryHeaders(res.headers);
    if (outPath) {
      const resolvedOut = path.resolve(String(outPath));
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      fs.writeFileSync(resolvedOut, buf);
      return {
        ok: true,
        saved: true,
        out: resolvedOut,
        bytes: buf.length,
        content_type: contentType,
        ...meta,
      };
    }
    return {
      ok: true,
      saved: false,
      bytes: buf.length,
      content_type: contentType,
      base64: buf.toString('base64'),
      ...meta,
    };
  } catch (err) {
    if (err instanceof CliError || err instanceof UsageError) throw err;
    throw networkError(url, method, limit, err);
  } finally {
    clearTimeout(timer);
  }
}

// --------------------------------------------------------------------------- //
// SSE（text/event-stream）消费
// --------------------------------------------------------------------------- //

function parseSseFrame(rawFrame) {
  const lines = rawFrame.split(/\r?\n/);
  let event = 'message';
  let id;
  const dataLines = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value || 'message';
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id') id = value;
  }
  if (dataLines.length === 0 && event === 'message' && id === undefined) return null;
  const raw = dataLines.join('\n');
  const parsed = tryParseJson(raw);
  const entry = { event, data: parsed !== null ? parsed : raw };
  if (id !== undefined) entry.id = id;
  return entry;
}

/**
 * 消费 `text/event-stream` 到流结束，返回结构化事件列表与拼接后的文本（带超时）。
 */
export async function collectSse(
  ctx,
  { method = 'POST', path: pathname, query, body, timeoutMs = SSE_TIMEOUT_MS, what = 'sse' } = {}
) {
  const url = buildUrl(ctx.baseUrl, pathname, query);
  const headers = { accept: 'text/event-stream' };
  const { token } = resolveToken(ctx);
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const controller = new AbortController();
  const limit = timeoutMs ?? ctx.timeoutMs ?? SSE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), limit);
  const fetchImpl = ctx.fetch || globalThis.fetch;
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      ensureOk(
        {
          status: res.status,
          ok: false,
          json: tryParseJson(text),
          text,
          bytes: Buffer.byteLength(text, 'utf8'),
          url: url.toString(),
          headers: res.headers,
        },
        { what }
      );
    }

    const events = [];
    let buffer = '';
    const flushBuffer = (final) => {
      const sep = /\r?\n\r?\n/;
      let match;
      while ((match = sep.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSseFrame(frame);
        if (parsed) events.push(parsed);
      }
      if (final && buffer.trim()) {
        const parsed = parseSseFrame(buffer);
        if (parsed) events.push(parsed);
        buffer = '';
      }
    };

    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      const decoder = new TextDecoder('utf-8');
      for await (const chunk of res.body) {
        buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        flushBuffer(false);
      }
      buffer += decoder.decode();
      flushBuffer(true);
    } else {
      buffer = await res.text();
      flushBuffer(true);
    }

    const textParts = [];
    let donePayload;
    let errorPayload;
    for (const ev of events) {
      if (ev.event === 'error') {
        errorPayload = ev.data;
        continue;
      }
      if (ev.event === 'done') {
        donePayload = ev.data;
        continue;
      }
      if (typeof ev.data === 'string') {
        textParts.push(ev.data);
      } else if (ev.data && typeof ev.data === 'object') {
        const piece = ev.data.delta ?? ev.data.text ?? ev.data.chunk ?? ev.data.content;
        if (typeof piece === 'string') textParts.push(piece);
      }
    }
    let text = textParts.join('');
    if (!text && donePayload && typeof donePayload === 'object') {
      const reply = donePayload.reply ?? donePayload.text ?? donePayload.content;
      if (typeof reply === 'string') text = reply;
    }

    return {
      ok: errorPayload === undefined,
      status: res.status,
      events,
      text,
      ...(donePayload !== undefined ? { done: donePayload } : {}),
      ...(errorPayload !== undefined ? { error: errorPayload } : {}),
    };
  } catch (err) {
    if (err instanceof CliError || err instanceof UsageError) throw err;
    throw networkError(url, method, limit, err);
  } finally {
    clearTimeout(timer);
  }
}

// --------------------------------------------------------------------------- //
// 声明式路由能力构造器 makeRouteOp
// --------------------------------------------------------------------------- //

function toSnake(key) {
  return String(key).replace(/-/g, '_');
}

function resolveMapping(mapper, params, ctx) {
  if (!mapper) return undefined;
  if (typeof mapper === 'function') return mapper(params, ctx);
  if (Array.isArray(mapper)) {
    const out = {};
    let hasAny = false;
    for (const item of mapper) {
      const paramName = typeof item === 'string' ? item : item.from;
      const targetKey = typeof item === 'string' ? toSnake(item) : item.to || toSnake(item.from);
      const val = params[paramName];
      if (val !== undefined) {
        out[targetKey] = val;
        hasAny = true;
      }
    }
    return hasAny ? out : undefined;
  }
  if (typeof mapper === 'object') {
    const out = {};
    let hasAny = false;
    for (const [targetKey, paramName] of Object.entries(mapper)) {
      const val = params[paramName];
      if (val !== undefined) {
        out[targetKey] = val;
        hasAny = true;
      }
    }
    return hasAny ? out : undefined;
  }
  return undefined;
}

/**
 * 声明式构造一条 CLI + MCP 共用的路由能力条目。
 *
 * 支持四种模式（`mode`）：
 *   - `'json'`（默认）：标准 JSON 请求；
 *   - `'multipart'`：文件上传（自动使用 `uploadFile`）；
 *   - `'binary'`：二进制下载（自动追加 `--out` 选项并使用 `downloadBinary`）；
 *   - `'sse'`：服务端推送事件流（自动使用 `collectSse`）。
 *
 * 所有模式都保留 `http: { method, path }` 元数据，便于帮助信息与路由核对工具直接读取。
 */
export function makeRouteOp(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new TypeError('makeRouteOp 需要配置对象');
  }
  const method = String(spec.method || spec.http?.method || 'GET').toUpperCase();
  const routePath = spec.path || spec.http?.path;
  if (!spec.name || !spec.cli || !routePath) {
    throw new TypeError(`makeRouteOp 缺少必填字段 name/cli/path（收到 ${spec.name || spec.cli || '?'}）`);
  }

  const mode = spec.mode || 'json';
  const http = { method, path: routePath };
  const domain = spec.domain || String(spec.cli).split(/\s+/)[0];
  const mcp = spec.mcp === undefined ? `huabu_${String(spec.cli).replace(/[ -]/g, '_')}` : spec.mcp;
  const scope = spec.scope || (method === 'GET' ? 'read' : 'write');
  const danger = Boolean(spec.danger);
  const args = [...(spec.args || [])];
  const options = [...(spec.options || [])];

  if (mode === 'binary' && !options.some((o) => o.name === 'out')) {
    options.push({ name: 'out', type: 'string', desc: '保存二进制响应到本地文件路径（省略则返回 base64 与元信息）' });
  }

  const buildQueryFn = spec.query ? (p, ctx) => resolveMapping(spec.query, p, ctx) : undefined;
  const buildBodyFn =
    spec.body || spec.bodyParam
      ? (p, ctx) => {
          const base = spec.bodyParam && p[spec.bodyParam] !== undefined ? p[spec.bodyParam] : undefined;
          const mapped = spec.body ? resolveMapping(spec.body, p, ctx) : undefined;
          if (base !== undefined && mapped && typeof base === 'object' && !Array.isArray(base)) {
            return { ...base, ...mapped };
          }
          if (mapped !== undefined) return mapped;
          return base;
        }
      : undefined;

  const baseOp = {
    name: spec.name,
    cli: spec.cli,
    mcp,
    domain,
    summary: spec.summary || `${method} ${routePath}`,
    scope,
    danger,
    ...(spec.auth !== undefined ? { auth: spec.auth } : {}),
    ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    ...(spec.routes !== undefined ? { routes: spec.routes } : {}),
    args,
    options,
    http,
  };

  if (mode === 'json') {
    return {
      ...baseOp,
      ...(buildQueryFn ? { query: buildQueryFn } : {}),
      ...(buildBodyFn ? { body: buildBodyFn } : {}),
      ...(spec.allowStatus ? { allowStatus: spec.allowStatus } : {}),
      ...(spec.map ? { map: spec.map } : {}),
    };
  }

  if (mode === 'multipart') {
    const uploadCfg = spec.upload || {};
    const fileParam = uploadCfg.fileParam || 'file';
    const field = uploadCfg.field || 'file';
    return {
      ...baseOp,
      local: async (p, ctx) => {
        const pathname = encodePath(routePath, p);
        const query = buildQueryFn ? buildQueryFn(p, ctx) : undefined;
        const fields = uploadCfg.fields ? resolveMapping(uploadCfg.fields, p, ctx) : undefined;
        const data = await uploadFile(ctx, {
          method,
          path: pathname,
          filePath: p[fileParam],
          field,
          fields,
          filename: uploadCfg.filenameParam ? p[uploadCfg.filenameParam] : undefined,
          contentType: uploadCfg.contentTypeParam ? p[uploadCfg.contentTypeParam] : undefined,
          query,
          timeoutMs: spec.timeoutMs,
          what: spec.cli,
        });
        return { data: spec.map ? spec.map(data, p, ctx) : data, exitCode: EXIT.OK };
      },
    };
  }

  if (mode === 'binary') {
    return {
      ...baseOp,
      local: async (p, ctx) => {
        const pathname = encodePath(routePath, p);
        const query = buildQueryFn ? buildQueryFn(p, ctx) : undefined;
        const body = buildBodyFn ? buildBodyFn(p, ctx) : undefined;
        const data = await downloadBinary(ctx, {
          method,
          path: pathname,
          query,
          body,
          outPath: p.out,
          timeoutMs: spec.timeoutMs,
          what: spec.cli,
        });
        return { data: spec.map ? spec.map(data, p, ctx) : data, exitCode: EXIT.OK };
      },
    };
  }

  if (mode === 'sse') {
    return {
      ...baseOp,
      local: async (p, ctx) => {
        const pathname = encodePath(routePath, p);
        const query = buildQueryFn ? buildQueryFn(p, ctx) : undefined;
        const body = buildBodyFn ? buildBodyFn(p, ctx) : undefined;
        const data = await collectSse(ctx, {
          method,
          path: pathname,
          query,
          body,
          timeoutMs: spec.timeoutMs,
          what: spec.cli,
        });
        const exitCode = data.ok ? EXIT.OK : EXIT.ASSERT;
        return { data: spec.map ? spec.map(data, p, ctx) : data, exitCode };
      },
    };
  }

  throw new TypeError(`makeRouteOp 不支持的 mode：${mode}`);
}
