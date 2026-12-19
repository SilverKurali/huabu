#!/usr/bin/env node
/**
 * 画布创作者插件的**唯一入口**（esbuild 的 bundle entry）。
 *
 *   huabu-plugin <命令> …    → 命令行（见 src/cli.mjs）
 *   huabu-plugin mcp        → MCP stdio server（见 src/mcp.mjs）
 *   huabu-plugin key …      → 本地 Key 管理（见 src/cli.mjs）
 *
 * 两个入口共用一个可执行文件、一套凭据、一张能力面（src/operations.mjs 的创作者白名单）。
 * 发行形态是一个 minify 过的单文件（dist/huabu-plugin.mjs），源码不随发行物明文分发。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildPluginContext, runCli } from './cli.mjs';
import { servePluginMcp } from './mcp.mjs';
import { EXIT } from '../../huabu-cli/operations.mjs';
import { PLUGIN_NAME, PLUGIN_VERSION } from './operations.mjs';
import { keyFilePath, pluginEnv, resolveKey } from './credentials.mjs';

export {
  CREATOR_CLI,
  CREATOR_OPERATIONS,
  CREATOR_SHARED_CLI,
  CREATOR_WHITELIST,
  PLUGIN_NAME,
  PLUGIN_VERSION,
} from './operations.mjs';
export { runCli, buildPluginContext, usageText } from './cli.mjs';
export { handlePluginMessage, servePluginMcp } from './mcp.mjs';
export {
  KEY_PREFIX,
  clearKeyFile,
  keyFilePath,
  looksLikeCreatorKey,
  maskKey,
  pluginEnv,
  readKeyFile,
  resolveKey,
  writeKeyFile,
} from './credentials.mjs';

/** 组装 MCP 用的 ctx：与 CLI 同一套 Key 解析，只是输出走 stderr。 */
export function buildMcpContext({ env = process.env, fetchImpl } = {}) {
  const resolved = resolveKey({ env });
  return {
    baseUrl: env.HUABU_BASE_URL || resolved.baseUrl || 'http://127.0.0.1:8000',
    token: resolved.key || undefined,
    keySource: resolved.source,
    keyFile: keyFilePath(env),
    timeoutMs: Number(env.HUABU_TIMEOUT_MS) || 15000,
    env: pluginEnv(env),
    fetch: fetchImpl,
    out: () => {},
    err: (text) => process.stderr.write(text),
    readStdin: async () => '',
  };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  if (argv[0] === 'mcp') {
    const env = io.env || process.env;
    const ctx = buildMcpContext({ env, fetchImpl: io.fetchImpl });
    if (!ctx.token) {
      // 没 Key 也让 server 起来（initialize/tools/list 是本地能力，不需要 Key），
      // 只是调用需要鉴权的工具会 401 —— 在 stderr 上说清楚，别让用户以为是客户端坏了。
      process.stderr.write(
        `[${PLUGIN_NAME}] 没找到创作者 Key：用 --key / HUABU_KEY / ~/.huabu/plugin-key.json 任一方式提供（${keyFilePath(env)}）\n`
      );
    }
    const stdout = io.stdout || process.stdout;
    // 上层客户端随时可能关管道（例如 `| head`），EPIPE 不该炸栈
    stdout.on?.('error', (err) => {
      if (err && err.code === 'EPIPE') process.exit(0);
      throw err;
    });
    await servePluginMcp({ stdin: io.stdin || process.stdin, stdout, ctx, onError: io.onError });
    return EXIT.OK;
  }
  return runCli(argv, io);
}

const isDirectRun =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun || process.env.HUABU_PLUGIN_FORCE_MAIN === '1') {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`[${PLUGIN_NAME}] 致命错误：${err?.stack || err}\n`);
      process.exitCode = EXIT.ENV;
    }
  );
}
