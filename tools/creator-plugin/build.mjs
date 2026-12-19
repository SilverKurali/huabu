#!/usr/bin/env node
/**
 * 创作者插件构建器：**一条命令**完成「打包 → 自检」。
 *
 *   node tools/creator-plugin/build.mjs            # 打包 + 全套自检
 *   node tools/creator-plugin/build.mjs --no-check # 只打包（调试用，不推荐）
 *
 * 打包怎么做的：
 *   - 用仓库里**已有**的 esbuild（不新增依赖，见 resolveEsbuild），打成单文件 ESM；
 *   - `--minify --sourcemap=false --legal-comments=none --platform=node --format=esm`；
 *   - banner 只有一行「构建产物 + 版权」；
 *   - **关键**：注册一个 onLoad 插件，在打包时读 `tools/huabu-cli/operations.mjs` 的源码，
 *     按创作者白名单把 `OPERATIONS` 数组里的条目**物理裁掉**（不是运行时过滤），
 *     于是后台/验收能力连字符串都不会进产物 —— 自检里那条 grep 才可能真的通过。
 *
 * 自检（任一失败即非 0 退出）：
 *   1. `node dist/huabu-plugin.mjs --help` 能跑（退出码 0）且打印了能力清单；
 *   2. `mcp` 子进程能完成 initialize → tools/list 往返，工具名全是 `huabu_*`；
 *   3. 产物里 grep 不到 `admin` / `coverage`（大小写不敏感），也没有 sourceMappingURL；
 *   4. 产物里没有白名单之外的能力名（正向白名单校验，不只靠黑名单 grep）；
 *   5. 自动同步到服务端可下载目录（apps/server/plugin_dist/）并核对 sha256 一致 ——
 *      这一步原先靠人记得手跑，漏了线上就一直下发旧文件，所以并进构建。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const ENTRY = path.join(HERE, 'src', 'index.mjs');
const OUTDIR = path.join(HERE, 'dist');
const OUTFILE = path.join(OUTDIR, 'huabu-plugin.mjs');
const SHARED_OPERATIONS = path.join(REPO_ROOT, 'tools', 'huabu-cli', 'operations.mjs');
const CLIENT_PACKAGE_JSON = path.join(REPO_ROOT, 'apps', 'client', 'package.json');
const ELECTRON_RESOURCE_SRC = 'tools/creator-plugin/dist/huabu-plugin.mjs';

/** 产物 banner：只有一行「构建产物 + 版权」。 */
const BANNER =
  '// 画布创作者插件（huabu creator plugin）—— 构建产物，请勿手改 · Copyright © 2026 画布 huabu';

/** 产物里绝不能出现的词（大小写不敏感）。`admin` 覆盖 admin 域与后台路径，`coverage` 是研发盘点工具。 */
const FORBIDDEN_TOKENS = ['admin', 'coverage'];

const log = (msg) => process.stdout.write(`${msg}\n`);
/**
 * 构建期断言：只抛错、**不**碰 `process.exitCode`（本文件也会被测试 import，
 * 在这里改 exitCode 会让 `node --test` 把一个「预期内的失败」判成进程失败）。
 * 退出码统一由 main() 的 catch 设。
 */
const fail = (msg) => {
  process.stderr.write(`✖ ${msg}\n`);
  throw new Error(msg);
};

/** 复用仓库里已有的 esbuild：先按常规解析，再退回 pnpm store（vite 的传递依赖）。 */
function resolveEsbuild() {
  const require_ = createRequire(path.join(REPO_ROOT, 'package.json'));
  const candidates = [REPO_ROOT, path.join(REPO_ROOT, 'apps', 'client'), HERE];
  for (const dir of candidates) {
    try {
      const req = createRequire(path.join(dir, 'package.json'));
      return req.resolve('esbuild');
    } catch {
      /* 继续找下一个 */
    }
  }
  // pnpm 的隔离布局：node_modules/.pnpm/esbuild@<ver>/node_modules/esbuild
  const store = path.join(REPO_ROOT, 'node_modules', '.pnpm');
  let best = null;
  try {
    for (const entry of fs.readdirSync(store)) {
      if (!/^esbuild@\d/.test(entry)) continue;
      const candidate = path.join(store, entry, 'node_modules', 'esbuild', 'lib', 'main.js');
      if (!fs.existsSync(candidate)) continue;
      const version = entry.slice('esbuild@'.length).split('_')[0];
      if (!best || compareVersions(version, best.version) > 0) best = { version, file: candidate };
    }
  } catch {
    /* store 不存在就走下面的报错 */
  }
  if (best) return best.file;
  void require_;
  throw new Error(
    '仓库里找不到 esbuild：先在仓库根跑 `pnpm install`（esbuild 是 vite 的传递依赖，本仓库不额外声明）'
  );
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * 把共享能力表源码按白名单裁剪。
 *
 * 只动 `export const OPERATIONS = [ ... ];` 这一段，别的一个字节都不碰：
 * 条目之间以「行首两个空格的 `{`」开头、以「行首两个空格的 `},`」结尾，
 * 条目内部的嵌套对象缩进更深，所以按行首缩进切分是安全的（不依赖正则解析 JS）。
 *
 * @returns {{source: string, kept: string[], dropped: string[]}}
 */
export function pruneOperationsSource(source, whitelistNames) {
  const startMarker = 'export const OPERATIONS = [';
  const start = source.indexOf(startMarker);
  if (start < 0) fail(`共享能力表里找不到 \`${startMarker}\`：${SHARED_OPERATIONS} 结构变了？`);
  const bodyStart = start + startMarker.length;
  const end = source.indexOf('\n];', bodyStart);
  if (end < 0) fail('共享能力表的 OPERATIONS 数组没有找到结束标记 `\\n];`');

  const body = source.slice(bodyStart, end);
  const lines = body.split('\n');

  const head = [];
  const chunks = []; // { name, lines }
  let pending = [];
  let current = null;
  for (const line of lines) {
    if (/^  \{$/.test(line)) {
      if (current) chunks.push(current);
      current = { name: null, lines: [...pending, line] };
      pending = [];
      continue;
    }
    if (!current) {
      if (line.trim()) head.push(line);
      else head.push(line);
      continue;
    }
    current.lines.push(line);
    const nameMatch = /^\s{4}name: '([^']+)',$/.exec(line);
    if (nameMatch) current.name = nameMatch[1];
    if (/^  \},$/.test(line)) {
      chunks.push(current);
      current = null;
    }
  }
  if (current) chunks.push(current);

  const kept = [];
  const dropped = [];
  const missing = new Set(whitelistNames);
  for (const chunk of chunks) {
    if (!chunk.name) fail(`切分能力表时遇到没有 name 的条目片段：\n${chunk.lines.join('\n')}`);
    if (whitelistNames.includes(chunk.name)) {
      kept.push(chunk.lines.join('\n'));
      missing.delete(chunk.name);
    } else {
      dropped.push(chunk.name);
    }
  }
  if (missing.size) {
    fail(
      `白名单里有 ${missing.size} 条能力在共享表里找不到（改名了？）：${[...missing].join(', ')}`
    );
  }

  const prunedBody = `${head.join('\n')}${head.length ? '\n' : ''}${kept.join('\n')}\n`;
  let pruned = `${source.slice(0, bodyStart)}${prunedBody}${source.slice(end)}`;
  // 去掉运维版分域汇聚块（含后台域模块），避免打包进创作者产物
  pruned = pruned
    .replace(/\/\* huabu-domain-imports-start \*\/[\s\S]*?\/\* huabu-domain-imports-end \*\//g, '')
    .replace(/\/\* huabu-domains-start \*\/[\s\S]*?\/\* huabu-domains-end \*\//g, '');
  return {
    source: pruned,
    kept: chunks.filter((c) => whitelistNames.includes(c.name)).map((c) => c.name),
    dropped,
  };
}

const SHARED_MCP = path.join(REPO_ROOT, 'tools', 'huabu-cli', 'mcp.mjs');

/**
 * 共享模块里的「直接运行」自动执行块（`const isDirectRun = …` + 末尾 if）在 bundle 里必须关掉：
 * 打成单文件后 `process.argv[1]` 就是产物本身、`import.meta.url` 也是产物，
 * 那段判定会变成 true —— `huabu-plugin mcp` 就会出现**两个** stdin 读循环抢同一条管道
 * （共享那层用默认的整张表回包，白名单就被绕过去了）。这里把判定强制成 false。
 */
export function disableDirectRun(source) {
  const pattern = /^const isDirectRun = .*;$/m;
  if (!pattern.test(source)) fail(`${SHARED_MCP} 里找不到 \`const isDirectRun = …;\`（结构变了？）`);
  return source.replace(pattern, 'const isDirectRun = false; // 由 build.mjs 在 bundle 时关闭');
}

/** esbuild 插件：按白名单裁共享能力表，并关掉共享模块的直接运行入口。 */
function pruneOperationsPlugin(whitelistNames, stats) {
  return {
    name: 'huabu-prune-operations',
    setup(build) {
      build.onLoad({ filter: /operations\.mjs$/ }, async (args) => {
        const resolved = path.resolve(args.path);
        // 只拦共享表那一份；插件自己的 src/operations.mjs 原样加载
        if (resolved !== path.resolve(SHARED_OPERATIONS)) return null;
        const source = await fs.promises.readFile(resolved, 'utf8');
        const result = pruneOperationsSource(source, whitelistNames);
        stats.kept = result.kept;
        stats.dropped = result.dropped;
        return { contents: result.source, loader: 'js', resolveDir: path.dirname(resolved) };
      });
      build.onLoad({ filter: /mcp\.mjs$/ }, async (args) => {
        const resolved = path.resolve(args.path);
        if (resolved !== path.resolve(SHARED_MCP)) return null;
        const source = await fs.promises.readFile(resolved, 'utf8');
        return { contents: disableDirectRun(source), loader: 'js', resolveDir: path.dirname(resolved) };
      });
    },
  };
}

async function bundle() {
  const { CREATOR_SHARED_CLI, CREATOR_OPERATIONS } = await import(pathToFileURL(ENTRY).href);
  const esbuildPath = resolveEsbuild();
  const esbuild = await import(pathToFileURL(esbuildPath).href);
  log(`· esbuild ${esbuild.version} ← ${path.relative(REPO_ROOT, esbuildPath)}`);

  // 共享表按 `name` 字段裁剪，白名单写的是核心 CLI 词序列（CREATOR_SHARED_CLI）。
  const { OPERATIONS } = await import(pathToFileURL(SHARED_OPERATIONS).href);
  const nameByCli = new Map(OPERATIONS.map((op) => [op.cli, op.name]));
  const whitelistNames = CREATOR_SHARED_CLI.map((cli) => {
    const name = nameByCli.get(cli);
    if (!name) fail(`白名单里的 \`${cli}\` 在共享表里不存在（先改 src/operations.mjs 的白名单）`);
    return name;
  });

  const stats = { kept: [], dropped: [], totalCreatorOps: CREATOR_OPERATIONS.length };
  const expectedMcpNames = CREATOR_OPERATIONS.map((op) => op.mcp);
  fs.mkdirSync(OUTDIR, { recursive: true });
  const result = await esbuild.build({
    entryPoints: [ENTRY],
    outfile: OUTFILE,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    banner: { js: BANNER },
    plugins: [pruneOperationsPlugin(whitelistNames, stats)],
    metafile: true,
    logLevel: 'warning',
  });
  const size = fs.statSync(OUTFILE).size;
  log(`· 打包完成：${path.relative(REPO_ROOT, OUTFILE)}  ${(size / 1024).toFixed(1)} KB`);
  log(
    `· 能力表裁剪：共享核心保留 ${stats.kept.length} 条，裁掉 ${stats.dropped.length} 条；创作者全量能力 ${stats.totalCreatorOps} 条`
  );
  return { size, stats, expectedMcpNames, metafile: result.metafile };
}

// --------------------------------------------------------------------------- //
// 自检
// --------------------------------------------------------------------------- //

function checkHelp() {
  const res = spawnSync(process.execPath, [OUTFILE, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, HUABU_PLUGIN_KEY_FILE: path.join(OUTDIR, '.selfcheck-key.json') },
  });
  if (res.status !== 0) fail(`产物 --help 退出码 ${res.status}（期望 0）：\n${res.stderr}`);
  const text = `${res.stdout}${res.stderr}`;
  const lines = text.trim().split('\n');
  if (lines.length < 10) fail(`产物 --help 输出过短（${lines.length} 行），用法清单没出来`);
  for (const word of FORBIDDEN_TOKENS) {
    if (new RegExp(word, 'i').test(text)) fail(`产物 --help 输出里出现了禁用词 \`${word}\``);
  }
  log(`· --help 自检通过（${lines.length} 行，退出码 0）`);
}

/** MCP 往返：用真实子进程喂 stdin，校验 initialize 与 tools/list。 */
function checkMcpRoundTrip(expectedCount) {
  const script = `
    const { spawnSync } = require('node:child_process');
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'build-selfcheck', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ].map((m) => JSON.stringify(m)).join('\\n') + '\\n';
    const res = spawnSync(process.execPath, [process.argv[1], 'mcp'], {
      input: messages, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, HUABU_PLUGIN_KEY_FILE: process.argv[2] },
    });
    if (res.error) { console.error('spawn error: ' + res.error.message); process.exit(3); }
    process.stdout.write(JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr }));
  `;
  const keyFile = path.join(OUTDIR, '.selfcheck-key.json');
  const res = spawnSync(process.execPath, ['-e', script, OUTFILE, keyFile], { encoding: 'utf8' });
  if (res.status !== 0) fail(`MCP 往返子进程失败（${res.status}）：\n${res.stderr}`);
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    fail(`MCP 往返拿到了非 JSON 输出：\n${res.stdout}\n${res.stderr}`);
  }
  const lines = parsed.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const init = lines.find((m) => m.id === 1);
  const list = lines.find((m) => m.id === 2);
  if (!init?.result?.capabilities?.tools) fail('MCP initialize 回包缺 capabilities.tools');
  if (!init.result.serverInfo?.name) fail('MCP initialize 回包缺 serverInfo');
  const tools = list?.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) fail('MCP tools/list 没有返回工具');
  const bad = tools.filter((t) => !String(t.name).startsWith('huabu_'));
  if (bad.length) fail(`MCP 工具名没有沿用 huabu_ 前缀：${bad.map((t) => t.name).join(', ')}`);
  if (expectedCount !== undefined && tools.length !== expectedCount) {
    fail(`MCP 工具数 ${tools.length}，期望 ${expectedCount}`);
  }
  log(`· MCP 自检通过：initialize → ${init.result.serverInfo.name}@${init.result.serverInfo.version}，tools/list → ${tools.length} 个 huabu_* 工具`);
  return tools.map((t) => t.name);
}

function checkForbiddenTokens() {
  const text = fs.readFileSync(OUTFILE, 'utf8');
  const hits = [];
  for (const word of FORBIDDEN_TOKENS) {
    const re = new RegExp(word, 'i');
    const match = re.exec(text);
    if (match) {
      const at = Math.max(0, match.index - 60);
      hits.push(`${word} @${match.index}: …${text.slice(at, match.index + 60).replace(/\n/g, '⏎')}…`);
    }
  }
  if (/sourceMappingURL/.test(text)) hits.push('sourceMappingURL（不该有 sourcemap 引用）');
  if (hits.length) fail(`产物里出现了不该有的东西：\n  ${hits.join('\n  ')}`);
  log(`· 禁用词自检通过：grep -i "${FORBIDDEN_TOKENS.join('|')}" 零命中，且无 sourceMappingURL`);
}

/** 正向校验：产物里的 MCP 工具名必须全部与 CREATOR_OPERATIONS 一致（防止「裁太狠」或「裁漏」）。 */
function checkToolSurface(toolNames, expected) {
  const got = [...toolNames].sort();
  const want = [...expected].sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    const missing = want.filter((x) => !got.includes(x));
    const extra = got.filter((x) => !want.includes(x));
    fail(`工具面与创作者能力表不一致：\n  缺少(${missing.length}): ${missing.slice(0, 10).join(', ')}\n  多余(${extra.length}): ${extra.slice(0, 10).join(', ')}`);
  }
  log(`· 工具面自检通过：${want.length} 条，与 src/operations.mjs 全量创作者能力一致`);
}

function checkBanner() {
  const text = fs.readFileSync(OUTFILE, 'utf8');
  const lines = text.split('\n');
  // esbuild 会把入口的 shebang 提到最前面（保持 `./huabu-plugin.mjs` 可直接执行），
  // 所以 banner 允许排在 shebang 之后，但必须是「第一个非 shebang 行」。
  const head = lines[0].startsWith('#!') ? lines.slice(1) : lines;
  const first = head[0];
  if (!first.includes('构建产物') || !first.includes('Copyright')) {
    fail(`产物第一行（shebang 之后）不是「构建产物 + 版权」banner：${first}`);
  }
  if (head.slice(1, 3).some((line) => line.startsWith('//') || line.startsWith('/*'))) {
    fail('banner 不止一行（约定：只放一行构建产物 + 版权）');
  }
  log(`· banner 自检通过：${first}`);
}

function checkServerDistInSync() {
  const dist = fs.readFileSync(OUTFILE);
  const sha = createHash('sha256').update(dist).digest('hex');
  const target = path.join(REPO_ROOT, 'apps', 'server', 'plugin_dist', 'huabu-plugin.mjs');
  if (!fs.existsSync(target)) {
    fail(
      `服务端没有可下载的产物：${target} 不存在。` +
        '跑一次 node scripts/sync-plugin-dist.mjs（插件不随桌面安装包发，唯一来源是服务端）。'
    );
  }
  const served = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  if (served !== sha) {
    fail(
      `服务端那份与本次构建不一致（本地 ${sha.slice(0, 12)}… / 服务端 ${served.slice(0, 12)}…）。` +
        '漏跑了 node scripts/sync-plugin-dist.mjs —— 线上会继续下发旧插件。'
    );
  }
  log(`· 服务端产物自检通过：apps/server/plugin_dist 与本次构建同 sha256（${sha.slice(0, 12)}…）`);
}

async function selfCheck(toolNames, expectedMcpNames) {
  const tools = toolNames ?? checkMcpRoundTrip(expectedMcpNames?.length);
  checkToolSurface(tools, expectedMcpNames);
  checkForbiddenTokens();
}

async function main() {
  const args = process.argv.slice(2);
  const skipCheck = args.includes('--no-check');
  log(`▸ 构建创作者插件（${path.relative(REPO_ROOT, HERE)}）`);
  const { size, stats, expectedMcpNames } = await bundle();
  let tools = null;
  if (!skipCheck) {
    checkBanner();
    checkHelp();
    tools = checkMcpRoundTrip(expectedMcpNames.length);
    await selfCheck(tools, expectedMcpNames);
  }
  fs.rmSync(path.join(OUTDIR, '.selfcheck-key.json'), { force: true });

  // 同步到服务端可下载目录（`apps/server/plugin_dist/`），再核对两边一致。
  // 这一步原来靠人记得手跑 `scripts/sync-plugin-dist.mjs`，漏了线上就一直下发旧插件；
  // 现在并进构建，第二步不存在也就忘不了。`--no-sync` 只给"只想看产物"的场景用。
  if (!args.includes('--no-sync')) {
    const sync = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync-plugin-dist.mjs')], {
      stdio: 'inherit',
    });
    if (sync.status !== 0) fail('同步到 apps/server/plugin_dist 失败（见上面输出）');
    checkServerDistInSync();
  }

  log('');
  log(
    `✔ 完成：${path.relative(REPO_ROOT, OUTFILE)}  ${(size / 1024).toFixed(1)} KB · ` +
      `能力 ${stats.totalCreatorOps} 条（核心 ${stats.kept.length} + 自有 2 + 分域 ${stats.totalCreatorOps - stats.kept.length - 2}）× MCP 工具 ${tools?.length ?? '未检查'}`
  );
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    process.stderr.write(`\n✖ 构建失败：${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
