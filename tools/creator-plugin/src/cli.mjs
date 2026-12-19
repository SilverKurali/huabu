/**
 * `huabu-plugin` 命令行入口（创作者版 CLI）。
 *
 * 输出契约与 huabu-cli 一致：**紧凑 JSON 到 stdout**（`--pretty` 才缩进），
 * 诊断/帮助/警告一律走 stderr；退出码沿用共享表那套（0/1/2/3/4）。
 *
 * 与 huabu-cli 的差别只有三处，别的都是复用：
 *   1. 能力面 = 创作者白名单（见 src/operations.mjs），不是整张表；
 *   2. 凭据 = `--key` / `HUABU_KEY` / `~/.huabu/plugin-key.json`（见 src/credentials.mjs）；
 *   3. 多了 `key set|show|clear` 三个本地命令（只写本机那份 600 文件，不发任何请求）。
 */
import { parseArgv, collectFlags, buildParams, UsageError } from '../../huabu-cli/parse.mjs';
import { EXIT, CliError, executeOperation, DEFAULT_BASE_URL } from '../../huabu-cli/operations.mjs';
import {
  CREATOR_CLI,
  CREATOR_OPERATIONS,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  creatorOperationsWithPrefix,
  domainHintFor,
  findCreatorOperation,
} from './operations.mjs';
import {
  KEY_PREFIX,
  clearKeyFile,
  keyFilePath,
  looksLikeCreatorKey,
  maskKey,
  pluginEnv,
  resolveKey,
  writeKeyFile,
} from './credentials.mjs';

/** 全局选项：不属于任何能力，单独吃掉。 */
const GLOBAL_OPTIONS = new Set(['key', 'base-url', 'pretty', 'timeout', 'yes', 'help', 'verbose']);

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

function readGlobal(global, name, fallback) {
  const values = global.get(name);
  if (!values || values.length === 0) return fallback;
  const last = values[values.length - 1];
  if (last === false) return false;
  if (last === undefined) return true;
  return last;
}

export function usageText(domainFilter = null) {
  const lines = [];
  lines.push(`${PLUGIN_NAME} ${PLUGIN_VERSION} —— 画布（huabu）创作者插件：命令行 + MCP（${CREATOR_OPERATIONS.length} 条能力）`);
  lines.push('');
  lines.push(`用法：${PLUGIN_NAME} <命令> [位置参数] [--选项]`);
  lines.push(`      ${PLUGIN_NAME} help [域]      # 查看全部或指定域的命令清单`);
  lines.push(`      ${PLUGIN_NAME} mcp            # 作为 MCP stdio server 启动（给 Claude/Cursor/Cherry Studio/Codex 用）`);
  lines.push(`      ${PLUGIN_NAME} key set <key>  # 把创作者 Key 存到 ~/.huabu/plugin-key.json（600）`);
  lines.push('');
  lines.push('全局选项：--key KEY  --base-url URL  --pretty  --timeout MS  --yes  --help');
  lines.push('Key 优先级：--key  >  环境变量 HUABU_KEY  >  ~/.huabu/plugin-key.json');
  lines.push('');
  const byDomain = new Map();
  for (const op of CREATOR_OPERATIONS) {
    if (domainFilter && op.domain !== domainFilter) continue;
    if (!byDomain.has(op.domain)) byDomain.set(op.domain, []);
    byDomain.get(op.domain).push(op);
  }
  if (domainFilter && byDomain.size === 0) {
    const allDomains = [...new Set(CREATOR_OPERATIONS.map((o) => o.domain))];
    lines.push(`未知域：${domainFilter}（可用域：${allDomains.join(' / ')}）`);
    lines.push('');
  }
  for (const [domain, ops] of byDomain) {
    lines.push(`[${domain}]（${ops.length}）`);
    for (const op of ops) {
      const args = (op.args || []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ');
      const scope = `${op.scope}${op.danger ? '/需确认' : ''}`;
      lines.push(`  ${op.cli} ${args}`.trimEnd() + `  · ${scope} · ${op.summary}`);
    }
    lines.push('');
  }
  lines.push('本地命令：key set <key> / key show / key clear / key path / version / mcp');
  lines.push('退出码：0 成功 / 1 断言失败 / 2 用法错误 / 3 环境不可用（服务不通、Key 无效）/ 4 冲突');
  return lines.join('\n');
}

function opHelp(op) {
  const lines = [`${op.cli} — ${op.summary}`, ''];
  lines.push(`作用域：scope=${op.scope}${op.danger ? '（真实扣费/改数据，必须 --yes 确认）' : ''}`);
  if (op.http) lines.push(`HTTP：${op.http.method} ${op.http.path}`);
  if (op.routes?.length) lines.push(`涉及接口：${op.routes.join('，')}`);
  if (op.args?.length) {
    lines.push('', '位置参数：');
    for (const a of op.args) lines.push(`  ${a.required ? `<${a.name}>` : `[${a.name}]`}  ${a.desc || ''}`);
  }
  if (op.options?.length) {
    lines.push('', '选项：');
    for (const o of op.options) lines.push(`  --${o.name}${o.required ? '（必填）' : ''}  ${o.desc || ''}`);
  }
  return lines.join('\n');
}

/** 本地命令帮助（key 家族）。 */
function keyHelp() {
  return [
    `${PLUGIN_NAME} key —— 管理本机那份创作者 Key（只写本地文件，不发请求）`,
    '',
    `  ${PLUGIN_NAME} key set <key>   写入 ~/.huabu/plugin-key.json（权限 600）`,
    `  ${PLUGIN_NAME} key show        显示打码后的 Key 与优先级来源`,
    `  ${PLUGIN_NAME} key clear       删掉本机这份 Key（服务端那把要在客户端「关于」页吊销）`,
    `  ${PLUGIN_NAME} key path        打印 Key 文件路径`,
  ].join('\n');
}

/**
 * 组装一次请求用的 ctx（凭据 + 地址 + 超时 + 输出通道）。
 * 所有能力共用这一个 ctx，MCP 侧也走同一套（见 src/mcp.mjs）。
 */
export function buildPluginContext({ global = new Map(), env = process.env, out, err, fetchImpl, readStdin } = {}) {
  const explicitKey = readGlobal(global, 'key', undefined);
  const resolved = resolveKey({ explicitKey: typeof explicitKey === 'string' ? explicitKey : undefined, env });
  const baseUrl =
    readGlobal(global, 'base-url', undefined) ||
    env.HUABU_BASE_URL ||
    resolved.baseUrl ||
    undefined;

  return {
    baseUrl: baseUrl || 'http://127.0.0.1:8000',
    // 关键：Key 放在 ctx.token（共享层 resolveToken 的第一优先级），
    // 同时 env 被 pluginEnv 洗过（没有 HUABU_TOKEN，token 文件指向插件自己那份）。
    token: resolved.key || undefined,
    keySource: resolved.source,
    keyFile: keyFilePath(env),
    timeoutMs: Number(readGlobal(global, 'timeout', env.HUABU_TIMEOUT_MS || 15000)) || 15000,
    env: pluginEnv(env),
    out: out || (() => {}),
    err: err || ((text) => process.stderr.write(text)),
    fetch: fetchImpl,
    readStdin: readStdin || (async () => ''),
    operations: CREATOR_OPERATIONS,
  };
}

/**
 * 处理 `key` 子命令。返回 `{handled, exitCode}`；`handled=false` 表示这不是 key 命令。
 * （纯本地命令：不建 ctx、不发请求、不需要服务端在线）
 */
async function handleKeyCommand(tokens, { global, env, emit, err, fetchImpl }) {
  if (tokens[0] !== 'key') return { handled: false };
  const action = tokens[1];
  if (!action || action === 'help' || readGlobal(global, 'help', false)) {
    err(`${keyHelp()}\n`);
    return { handled: true, exitCode: EXIT.OK };
  }
  if (action === 'path') {
    return {
      handled: true,
      exitCode: emit({
        ok: true,
        key_file: keyFilePath(env),
        priority: ['--key', 'HUABU_KEY', 'plugin-key.json'],
      }),
    };
  }
  if (action === 'show') {
    const resolved = resolveKey({ explicitKey: undefined, env });
    return {
      handled: true,
      exitCode: emit({
        ok: true,
        present: Boolean(resolved.key),
        source: resolved.source,
        key: resolved.key ? maskKey(resolved.key) : null,
        key_file: resolved.file ?? keyFilePath(env),
        loose_permissions: Boolean(resolved.loosePermissions),
        error: resolved.error ?? null,
      }),
    };
  }
  if (action === 'clear') {
    const res = clearKeyFile(env);
    return {
      handled: true,
      exitCode: emit(
        { ok: true, key_file: res.file, removed: res.removed, error: res.error ?? null },
        res.removed || res.error === 'not_found' ? EXIT.OK : EXIT.ENV
      ),
    };
  }
  if (action === 'set') {
    const value = tokens[2] ?? readGlobal(global, 'key', undefined);
    if (typeof value !== 'string' || !value.trim()) {
      err(`用法：${PLUGIN_NAME} key set <hb_...>\n`);
      const exitCode = emit({ ok: false, code: 'usage_error', message: '缺少 Key' }, EXIT.USAGE);
      return { handled: true, exitCode };
    }
    if (!looksLikeCreatorKey(value)) {
      err(
        `这看起来不是创作者 Key（应以 ${KEY_PREFIX} 开头，形如 hb_xxx）。\n` +
          '账号密码登录得到的 token 不能用于本插件；Key 请在桌面客户端「关于」页生成。\n'
      );
      const exitCode = emit(
        { ok: false, code: 'bad_key_shape', message: `Key 应以 ${KEY_PREFIX} 开头` },
        EXIT.USAGE
      );
      return { handled: true, exitCode };
    }
    // 存之前先问一次服务端"这把 key 是谁的"，把账号名一起记进文件。
    // 目的：同一台机器上换账号后，doctor 能直接说清"手里这把是 A 的，不是 B 的"。
    // 校验失败（没网/服务端不通）不阻止保存——用户可能就是要离线存着——但要如实报 verified:false。
    const explicitBase = readGlobal(global, 'base-url', undefined);
    const baseUrl = String(explicitBase || env.HUABU_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    let account = null;
    let verified = false;
    let verifyError = null;
    try {
      const res = await fetchImpl(`${baseUrl}/api/me`, {
        headers: { authorization: `Bearer ${value}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const me = await res.json();
        account = typeof me?.account === 'string' && me.account.trim() ? me.account.trim() : null;
        verified = true;
      } else {
        verifyError = `http_${res.status}`;
      }
    } catch (error) {
      verifyError = error?.name === 'TimeoutError' ? 'timeout' : 'unreachable';
    }
    if (!verified) {
      err(
        `提醒：没能验证这把 Key（${verifyError}）。已保存，但账号名未知 —— ` +
          `确认 ${baseUrl} 可访问后重跑一次就能补上。\n`
      );
    }
    const file = writeKeyFile({ key: value, baseUrl, account }, env);
    return {
      handled: true,
      exitCode: emit({
        ok: true,
        key_file: file,
        key: maskKey(value),
        mode: '600',
        base_url: baseUrl,
        account,
        verified,
        ...(verified ? {} : { verify_error: verifyError }),
      }),
    };
  }
  err(`不认识的 key 子命令：${action}\n${keyHelp()}\n`);
  return { handled: true, exitCode: EXIT.USAGE };
}

export async function runCli(argv, io = {}) {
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
    out(`${pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)}\n`);
    return exitCode;
  };

  const tokens = parsed.positionals;
  const wantsHelp = readGlobal(global, 'help', false);

  if (tokens.length === 0) {
    err(`${usageText()}\n`);
    return wantsHelp ? EXIT.OK : EXIT.USAGE;
  }
  if (tokens[0] === 'help') {
    err(`${usageText(tokens[1] || null)}\n`);
    return EXIT.OK;
  }
  if (tokens[0] === 'version' || tokens[0] === '--version') {
    return emit({
      ok: true,
      name: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      node: process.version,
      operations: CREATOR_OPERATIONS.length,
      tools: CREATOR_CLI.length,
    });
  }

  // key 家族是纯本地命令，先处理（不需要服务端、不需要有效 Key）
  const keyResult = await handleKeyCommand(tokens, {
    global,
    env,
    emit,
    err,
    fetchImpl: io.fetchImpl ?? globalThis.fetch,
  });
  if (keyResult.handled) return keyResult.exitCode;

  // 从最长前缀开始试（最多支持 4 级命令词序列）
  let op = null;
  let restTokens = tokens;
  for (let take = Math.min(tokens.length, 4); take >= 1; take -= 1) {
    const head = tokens.slice(0, take);
    const hit = findCreatorOperation(head);
    if (hit) {
      op = hit;
      restTokens = tokens.slice(take);
      break;
    }
  }
  if (!op) {
    if (wantsHelp) {
      err(`${usageText()}\n`);
      return EXIT.OK;
    }
    err(`本插件不提供命令：${tokens.join(' ')}\n`);
    const hint = creatorOperationsWithPrefix(tokens).map((o) => o.cli);
    if (hint.length) err(`你是不是想用其中之一：${hint.join(' / ')}\n`);
    const domainHint = domainHintFor(tokens);
    if (domainHint) err(`${domainHint}\n`);
    err(`运行 \`${PLUGIN_NAME} --help\` 看全部可用命令。\n`);
    return EXIT.USAGE;
  }
  if (wantsHelp) {
    err(`${opHelp(op)}\n`);
    return EXIT.OK;
  }

  const ctx = buildPluginContext({ global, env, out, err, fetchImpl: io.fetchImpl, readStdin: io.readStdin });

  // 公开路由（auth: 'none'）与可选鉴权路由（auth: 'optional'，如 doctor）允许无 Key 执行；
  // 其余需要登录态的接口在没 Key 时直接挡住，避免裸请求触发 401 误导用户。
  const needsKey = op.auth !== 'none' && op.auth !== 'optional';
  if (needsKey && !ctx.token) {
    const message =
      `还没有创作者 Key。三种提供方式（优先级从高到低）：\n` +
      `  1) ${PLUGIN_NAME} <命令> --key hb_xxx        一次性使用\n` +
      `  2) export HUABU_KEY=hb_xxx                  环境变量\n` +
      `  3) ${PLUGIN_NAME} key set hb_xxx            存到 ${ctx.keyFile}（600，推荐）\n` +
      'Key 在桌面客户端「关于」页生成，明文只显示一次。';
    emit({ ok: false, code: 'missing_key', message, key_file: ctx.keyFile }, EXIT.ENV);
    err(`${message}\n`);
    return EXIT.ENV;
  }

  let params;
  try {
    params = buildParams(op, { positionals: restTokens, flagMap: collectFlags(rest) });
  } catch (e) {
    err(`${e.message}\n`);
    err(
      `用法：${PLUGIN_NAME} ${op.cli} ` +
        (op.args || []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ') +
        (op.options || []).map((o) => ` [--${o.name} …]`).join('') +
        '\n'
    );
    return EXIT.USAGE;
  }

  // 危险闸门：danger 的能力必须 --yes；声明了 --dry-run 且传入时直接预览不发真实变更。
  const dryRun = params['dry-run'] === true;
  if (op.danger && !dryRun) {
    const yes = readGlobal(global, 'yes', false);
    if (yes !== true && yes !== 'true') {
      const hint =
        op.scope === 'charge'
          ? `拒绝执行：${op.cli} 会真实扣费/调用上游（scope=${op.scope}）。\n` +
            '  确认要花积分就加 --yes；只想看要发什么请求，加 --dry-run（不花钱、不发请求）。\n'
          : `拒绝执行：${op.cli} 属于危险操作（scope=${op.scope}，会修改/删除或公开发布数据）。确认执行请加 --yes。\n`;
      err(hint);
      return EXIT.USAGE;
    }
    err(`[${PLUGIN_NAME}] 已确认：${op.cli}（scope=${op.scope}）\n`);
  }
  if (op.danger && dryRun) {
    err(`[${PLUGIN_NAME}] dry-run：只打印将要发的请求，不发请求、不扣费\n`);
  }

  try {
    const { data, exitCode } = await executeOperation(op, params, ctx);
    if (op.rawOutput && typeof data === 'string') {
      out(`${data}\n`);
      return exitCode;
    }
    return emit(data, exitCode);
  } catch (e) {
    if (e instanceof CliError || e instanceof UsageError) {
      const payload =
        e instanceof CliError ? e.toJSON() : { ok: false, code: 'usage_error', message: e.message };
      emit(payload, e instanceof CliError ? e.exitCode : EXIT.USAGE);
      err(`${payload.message}\n`);
      return e instanceof CliError ? e.exitCode : EXIT.USAGE;
    }
    emit({ ok: false, code: 'internal_error', message: e?.message || String(e) }, EXIT.ENV);
    err(`${e?.stack || e}\n`);
    return EXIT.ENV;
  }
}
