/**
 * 创作者 Key 的存放与解析（零依赖，只用 node:fs / node:os / node:path）。
 *
 * 三级优先级（README 里对用户写死的就是这套，代码里只此一处实现）：
 *   1. `--key hb_xxx`（命令行显式给的，只影响这一次）
 *   2. 环境变量 `HUABU_KEY`
 *   3. `~/.huabu/plugin-key.json`（权限 600，可用 `huabu-plugin key set` 写入）
 *
 * **故意不复用** `~/.config/huabu/token.json`：那是 huabu-cli 的账号密码登录 token（JWT），
 * 属于运维/Agent 验收工具；创作者插件只认 `hb_` 开头的 API Key，
 * 两条凭据线不混在一起 —— 用户装的时候不用把运维 token 也带进来。
 *
 * 服务端只存 Key 的摘要（见 docs：`POST /api/me/api-key` 只在创建时回一次明文），
 * 所以本机这份文件是**唯一**的原文副本，权限按 600 创建并每次读时校验。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Key 明文前缀：`hb_` + 随机串。用于把「粘错了（粘成 JWT）」挡在本地。 */
export const KEY_PREFIX = 'hb_';

/** 默认存放路径：`~/.huabu/plugin-key.json`（测试里用 HUABU_PLUGIN_KEY_FILE 覆盖）。 */
export function keyFilePath(env = process.env) {
  if (env.HUABU_PLUGIN_KEY_FILE) return env.HUABU_PLUGIN_KEY_FILE;
  return path.join(os.homedir(), '.huabu', 'plugin-key.json');
}

/**
 * Key 文件是不是「组/其他可读」—— 600 之外都算不合格，读的时候要提示。
 *
 * **Windows 上不适用**：NTFS 的权限是 ACL，Node 看到的 `stat.mode` 只有只读位有意义，
 * 拿它按 POSIX 位判断会恒报"权限太松"，把真问题淹没在假告警里。所以 win32 直接返回 false，
 * 并在 doctor 里明说"这一项在 Windows 上不检查"。
 */
export function permIsLoose(file, platform = process.platform) {
  if (platform === 'win32') return false;
  try {
    const mode = fs.statSync(file).mode & 0o777;
    return (mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

/**
 * 读 Key 文件。坏文件（不是 JSON / 没有 key 字段）一律当「没有」，
 * 原因放进 `error` 里让 doctor / key show 能说清楚，不 throw（读凭据不该炸掉整个进程）。
 */
export function readKeyFile(env = process.env) {
  const file = keyFilePath(env);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { file, key: null, error: err.code === 'ENOENT' ? 'not_found' : 'unreadable' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { file, key: null, error: 'bad_json' };
  }
  if (!parsed || typeof parsed.key !== 'string' || !parsed.key.trim()) {
    return { file, key: null, error: 'missing_key' };
  }
  return {
    file,
    key: parsed.key.trim(),
    baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : undefined,
    prefix: typeof parsed.prefix === 'string' ? parsed.prefix : undefined,
    // 记下"这把 key 当时是谁的"：同一个 key 文件只有一个槽位，换账号后最容易踩的坑
    // 就是拿旧账号的 key 干新账号的活。doctor 用它和线上账号比对。
    account: typeof parsed.account === 'string' && parsed.account.trim() ? parsed.account.trim() : undefined,
    savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : undefined,
    loosePermissions: permIsLoose(file),
    error: null,
  };
}

/**
 * 写 Key 文件：目录 700、文件 600、先写临时文件再 rename（避免半截文件被读到）。
 * 写入内容里不带任何账号密码，只有 Key 与它自己的元信息。
 */
export function writeKeyFile({ key, baseUrl, prefix, account } = {}, env = process.env) {
  const value = String(key || '').trim();
  if (!value) throw new Error('空 Key，不写文件');
  const file = keyFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = {
    key: value,
    ...(prefix ? { prefix } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    // 账号名来自 `key set` 时对服务端的一次 `GET /api/me` 校验；没网/校验失败就留空，
    // 绝不编一个假账号名出来。
    ...(account ? { account } : {}),
    savedAt: new Date().toISOString(),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

/** 删掉本机这份 Key（服务端那把要在客户端「关于」页吊销，这里只清本地副本）。 */
export function clearKeyFile(env = process.env) {
  const file = keyFilePath(env);
  try {
    fs.unlinkSync(file);
    return { file, removed: true };
  } catch (err) {
    return { file, removed: false, error: err.code === 'ENOENT' ? 'not_found' : 'unreadable' };
  }
}

/** `hb_abcdefghijklmnop` → `hb_abcd…mnop`：日志/输出里只露两头，中间打码。 */
export function maskKey(key) {
  const value = String(key || '');
  if (value.length <= 12) return value ? `${value.slice(0, 4)}…` : '';
  return `${value.slice(0, 7)}…${value.slice(-4)}`;
}

/** 形状校验：看起来是不是一把创作者 Key（防止把 JWT / Bearer 前缀一起粘进来）。 */
export function looksLikeCreatorKey(key) {
  const value = String(key || '').trim();
  if (!value.startsWith(KEY_PREFIX)) return false;
  if (value.startsWith('Bearer ')) return false;
  return value.length >= KEY_PREFIX.length + 8 && !/\s/.test(value);
}

/**
 * 三级优先级解析。**不读** `~/.config/huabu/token.json`，也不看 `HUABU_TOKEN`。
 *
 * @returns {{key: string|null, source: 'flag'|'env'|'file'|'none', file?: string,
 *            baseUrl?: string, loosePermissions?: boolean, error?: string,
 *            ignoredEnvToken?: boolean}}
 */
export function resolveKey({ explicitKey, env = process.env } = {}) {
  const ignoredEnvToken = Boolean(env.HUABU_TOKEN || env.HUABU_TOKEN_FILE);
  if (explicitKey) {
    return { key: String(explicitKey).trim(), source: 'flag', ignoredEnvToken };
  }
  const fromEnv = env.HUABU_KEY;
  if (fromEnv && String(fromEnv).trim()) {
    return { key: String(fromEnv).trim(), source: 'env', ignoredEnvToken };
  }
  const saved = readKeyFile(env);
  if (saved.key) {
    return {
      key: saved.key,
      source: 'file',
      file: saved.file,
      baseUrl: saved.baseUrl,
      loosePermissions: saved.loosePermissions,
      ignoredEnvToken,
    };
  }
  return { key: null, source: 'none', file: saved.file, error: saved.error, ignoredEnvToken };
}

/**
 * 把 Key 解析结果翻成「共享 HTTP 层认的 ctx」。
 *
 * 共享层的 `resolveToken` 顺序是 `ctx.token` → `env.HUABU_TOKEN` → token 文件；
 * 这里把 key 塞进 `ctx.token`（第一优先级），同时把 `HUABU_TOKEN` 抹掉、
 * 把 `HUABU_TOKEN_FILE` 指向插件自己的 Key 文件 —— 这样运维 token 永远不会被误用，
 * 而 doctor 里显示的「凭据文件」也是插件这份。
 */
export function pluginEnv(env = process.env) {
  return { ...env, HUABU_TOKEN: undefined, HUABU_TOKEN_FILE: keyFilePath(env) };
}
