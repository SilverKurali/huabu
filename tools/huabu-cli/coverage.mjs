/**
 * coverage.mjs —— 三层覆盖盘点（只读源码 + 只读能力表，不发任何请求）。
 *
 *   ① 服务端真实路由：apps/server/app/routers/*.py 的 `APIRouter(prefix=…)` + `@router.<method>("…")`
 *   ② CLI/MCP 能力表覆盖了哪些（operations.mjs 里声明的 http/routes）
 *   ③ 前端调用点：apps/client/src/api/** 与 apps/admin/src/api.ts（`--wide` 扫全前端源码）
 *
 * 三组差集：
 *   - uncovered_by_cli  有路由但 CLI 没包（后续要补的能力）
 *   - frontend_missing  前端在调但路由表里没有（潜在 404）
 *   - orphan_routes     有路由但两个前端都没人调（孤儿能力 / 死接口）
 *
 * 稳定性：所有列表按 (path, method) 排序，不带时间戳（`--stable` 连仓库绝对路径也换成相对路径），
 * 所以同一份代码跑两次 diff 必须为空 —— 这是能当「功能完整性底表」的前提。
 */
import fs from 'node:fs';
import path from 'node:path';

import { OPERATIONS, selectOperations } from './operations.mjs';
import { CREATOR_OPERATIONS } from '../creator-plugin/src/operations.mjs';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

/** 把路由模板里的参数名统一成 `*`，这样 `{canvas_id}` 与 `${id}` 能对上。 */
export function normalizePath(p) {
  if (!p) return '/';
  let out = String(p).trim();
  // 前端模板字符串里的 ${...} / ${encodeURIComponent(x)}
  out = out.replace(/\$\{[^}]*\}/g, '*');
  // FastAPI 路径参数 / Vue 风格
  out = out.replace(/\{[^}]*\}/g, '*');
  // 冒号参数（express 风格，前端偶尔这么写）
  out = out.replace(/\/:[A-Za-z0-9_]+/g, '/*');
  out = out.split('?')[0];
  out = out.replace(/\/+/g, '/');
  if (out.length > 1) out = out.replace(/\/$/, '');
  return out;
}

export function routeKey(method, p) {
  return `${String(method || 'ANY').toUpperCase()} ${normalizePath(p)}`;
}

// --------------------------------------------------------------------------- //
// ① 服务端路由
// --------------------------------------------------------------------------- //

/** 解析一个 router 文件：返回 [{method, path, raw_path, file, line, prefix}] */
export function parseRouterFile(file, source) {
  const lines = source.split('\n');
  const prefixes = new Map(); // 变量名 -> prefix
  const constants = new Map(); // 顶层字符串常量名 -> 值（如 DOWNLOAD_PATH = "/download/huabu-plugin.mjs"）
  const routes = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const constMatch = /^([A-Z_][A-Z0-9_]*)\s*=\s*["']([^"']*)["']/.exec(line);
    if (constMatch) {
      constants.set(constMatch[1], constMatch[2]);
    }
    const assign = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*APIRouter\(/.exec(line);
    if (assign) {
      const varName = assign[1];
      // prefix 可能和 APIRouter( 同行，也可能折在几行之后
      let window = line;
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j += 1) {
        if (/APIRouter\(/.test(lines[j]) || /^\s*[A-Za-z_].*=\s*APIRouter\(/.test(lines[j])) break;
        if (/^\s*\)/.test(lines[j])) break;
        window += ` ${lines[j]}`;
      }
      const p = /prefix\s*=\s*["']([^"']*)["']/.exec(window);
      prefixes.set(varName, p ? p[1] : '');
      continue;
    }
    const deco = /^\s*@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|patch|delete|head|options)\(\s*["']([^"']*)["']/.exec(line);
    // 支持 @router.get(CONST_NAME, ...) 形式
    const decoConst = deco
      ? null
      : /^\s*@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|patch|delete|head|options)\(\s*([A-Z_][A-Z0-9_]*)\b/.exec(line);
    // 装饰器也可以折行写：@router.post(\n  "/path", response_model=…) —— 往后找 3 行里的路径字面量
    const decoBroken =
      deco || decoConst
        ? null
        : /^\s*@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|patch|delete|head|options)\(/.exec(line);
    if (deco || decoConst || decoBroken) {
      let [, varName, method, raw] = deco || decoConst || decoBroken;
      if (decoConst) {
        raw = constants.has(raw) ? constants.get(raw) : '';
      }
      if (raw === undefined) {
        raw = '';
        for (let k = i + 1; k < Math.min(i + 4, lines.length); k += 1) {
          const pm = /^\s*["']([^"']*)["']/.exec(lines[k]);
          if (pm) {
            raw = pm[1];
            break;
          }
        }
        if (!raw && !decoBroken) raw = '';
      }
      if (!prefixes.has(varName)) prefixes.set(varName, '');
      if (!prefixes.has(varName)) prefixes.set(varName, '');
      const prefix = prefixes.get(varName);
      const full = normalizePath(`${prefix}${raw === '/' ? '' : raw}`) || '/';
      routes.push({
        method: method.toUpperCase(),
        path: full,
        raw_path: `${prefix}${raw}`,
        var: varName,
        file,
        line: i + 1,
      });
    }
  }
  return routes;
}

/** 哪些 router 被 main.py 真的挂上了（被注释掉的 openapi 之类要标出来）。 */
export function parseMounted(mainSource) {
  const mounted = new Set();
  const commented = new Set();
  for (const line of mainSource.split('\n')) {
    const live = /^\s*app\.include_router\(\s*([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(line);
    if (live) {
      mounted.add(`${live[1]}.${live[2]}`);
      mounted.add(`${live[1]}.router`);
      continue;
    }
    const dead = /^\s*#\s*app\.include_router\(\s*([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(line);
    if (dead) {
      commented.add(`${dead[1]}.${dead[2]}`);
      commented.add(`${dead[1]}.router`);
    }
  }
  return { mounted, commented };
}

export function readServerRoutes(repoRoot) {
  const dir = path.join(repoRoot, 'apps/server/app/routers');
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.py'))
    .sort();
  const mainPath = path.join(repoRoot, 'apps/server/app/main.py');
  const mainSource = fs.existsSync(mainPath) ? fs.readFileSync(mainPath, 'utf8') : '';
  const { mounted, commented } = parseMounted(mainSource);

  const routes = [];
  for (const f of files) {
    const source = fs.readFileSync(path.join(dir, f), 'utf8');
    const module = f.replace(/\.py$/, '');
    for (const r of parseRouterFile(`apps/server/app/routers/${f}`, source)) {
      const ref = `${module}.${r.var}`;
      routes.push({ ...r, module, ref, mounted: mounted.size === 0 ? true : mounted.has(ref) });
    }
  }
  // 同一个 (method, path) 在多个 router 里重复声明时，保留第一条并记 duplicates
  const byKey = new Map();
  const duplicates = [];
  for (const r of routes.sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method))) {
    const key = routeKey(r.method, r.path);
    if (byKey.has(key)) {
      duplicates.push({ key, files: [byKey.get(key).file, r.file] });
      continue;
    }
    byKey.set(key, r);
  }
  return { routes: [...byKey.values()], duplicates, files: files.length };
}

// --------------------------------------------------------------------------- //
// ② 能力表覆盖
// --------------------------------------------------------------------------- //

/** 能力表条目声明它打了哪些接口：静态 http 条目自动推导，local 条目读 `routes`。 */
export function operationRoutes(op) {
  const out = [];
  if (op.http) out.push({ method: op.http.method, path: op.http.path });
  if (Array.isArray(op.routes)) {
    for (const r of op.routes) {
      const [method, p] = r.split(/\s+/);
      out.push({ method, path: p });
    }
  }
  return out;
}

export function readCliRoutes(operations = OPERATIONS) {
  const map = new Map(); // key -> [op names]
  for (const op of operations) {
    for (const r of operationRoutes(op)) {
      const key = routeKey(r.method, r.path);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(op.name);
    }
  }
  return map;
}

// --------------------------------------------------------------------------- //
// ③ 前端调用点
// --------------------------------------------------------------------------- //

/**
 * 从源码里抠出 `/api/...` 字面量（含模板字符串）。
 *
 * 三条规则（踩过坑才写得出来）：
 *   1. 只收 `[A-Za-z0-9_-/.]`，遇到反引号/引号/中文/逗号/`?` 一律停 —— 否则会把
 *      注释里的中文、`?${qs}` 的查询串一起吞进路径，制造一堆假 404；
 *   2. `${...}` / `{...}` 用**括号配平**扫（里面有嵌套模板字符串，indexOf('}') 会截断），
 *      前面紧挨 `/` 时收成一个 `*` 参数段；
 *   3. 紧贴段尾的插值（`/api/admin/users${qs(...)}`）是查询串胶水，直接丢掉。
 */
export function extractApiPaths(source) {
  const found = new Set();
  const allowed = /[A-Za-z0-9_\-./]/;
  const re = /\/api\//g;
  let m;
  while ((m = re.exec(source))) {
    // 注释里的路径不算调用点：先看这一行 `/api/` 之前有没有 `//`，再看有没有跨行的 `/*`
    const lineStart = source.lastIndexOf('\n', m.index) + 1;
    if (source.slice(lineStart, m.index).includes('//')) continue;
    const blockOpen = source.lastIndexOf('/*', m.index);
    const blockClose = source.lastIndexOf('*/', m.index);
    if (blockOpen > blockClose) continue;
    let i = m.index;
    let out = '';
    while (i < source.length) {
      const c = source[i];
      const isInterpolation = (c === '$' && source[i + 1] === '{') || c === '{';
      if (isInterpolation) {
        const open = c === '{' ? i : i + 1;
        let depth = 0;
        let j = open;
        for (; j < source.length; j += 1) {
          if (source[j] === '{') depth += 1;
          else if (source[j] === '}') {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        if (j >= source.length) break;
        if (out.endsWith('/')) out += '*';
        i = j + 1;
        continue;
      }
      if (!allowed.test(c)) break;
      out += c;
      i += 1;
    }
    const normalized = normalizePath(out);
    if (normalized && normalized !== '/' && normalized.startsWith('/api')) found.add(normalized);
    re.lastIndex = Math.max(re.lastIndex, i);
  }
  return [...found].sort();
}

function walkFiles(dir, acc = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walkFiles(full, acc);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

export function readFrontendCalls(repoRoot, { wide = false } = {}) {
  const targets = [];
  const clientApi = path.join(repoRoot, 'apps/client/src/api');
  for (const f of walkFiles(clientApi)) targets.push(f);
  const adminApi = path.join(repoRoot, 'apps/admin/src/api.ts');
  if (fs.existsSync(adminApi)) targets.push(adminApi);
  if (wide) {
    for (const f of walkFiles(path.join(repoRoot, 'apps/client/src'))) {
      if (!targets.includes(f)) targets.push(f);
    }
    for (const f of walkFiles(path.join(repoRoot, 'apps/admin/src'))) {
      if (!targets.includes(f)) targets.push(f);
    }
  }
  const calls = new Map(); // normalized path -> [relative file]
  for (const file of targets.sort()) {
    const source = fs.readFileSync(file, 'utf8');
    for (const p of extractApiPaths(source)) {
      if (!calls.has(p)) calls.set(p, []);
      const rel = path.relative(repoRoot, file);
      if (!calls.get(p).includes(rel)) calls.get(p).push(rel);
    }
  }
  return { calls, files: targets.length };
}

// --------------------------------------------------------------------------- //
// 差集
// --------------------------------------------------------------------------- //

/** 判断一条服务端路由属于管理员系统还是用户/创作者系统。 */
export function isAdminRoute(route) {
  const p = normalizePath(route.path);
  return p.startsWith('/api/admin') || String(route.file || '').startsWith('apps/server/app/routers/admin');
}

/**
 * 生成覆盖报告。
 * @returns {{json: object, markdown: string}}
 */
export function buildCoverage(repoRoot, { wide = false, stable = false } = {}) {
  const server = readServerRoutes(repoRoot);
  const cliRoutes = readCliRoutes(OPERATIONS);
  const adminCliRoutes = readCliRoutes(selectOperations('admin'));
  const userCliRoutes = readCliRoutes(CREATOR_OPERATIONS);
  const frontend = readFrontendCalls(repoRoot, { wide });

  const serverPathSet = new Set(server.routes.map((r) => normalizePath(r.path)));
  const cliPathSet = new Set([...cliRoutes.keys()].map((k) => k.split(' ').slice(1).join(' ')));
  const frontendPathSet = new Set(frontend.calls.keys());

  const uncoveredByCli = server.routes
    .filter((r) => !cliPathSet.has(normalizePath(r.path)))
    .map((r) => ({ method: r.method, path: r.path, file: `${r.file}:${r.line}` }))
    .sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));

  const coveredCount = server.routes.length - uncoveredByCli.length;

  // 双系统精确覆盖（按 METHOD + normalized_path，只统计活跃挂载路由，不含未挂载 openapi.py）
  const mountedRoutes = server.routes.filter((r) => r.mounted);
  const adminRoutes = mountedRoutes.filter((r) => isAdminRoute(r));
  const userRoutes = mountedRoutes.filter((r) => !isAdminRoute(r));

  const uncoveredAdminRoutes = adminRoutes
    .filter((r) => !adminCliRoutes.has(routeKey(r.method, r.path)))
    .map((r) => ({ method: r.method, path: r.path, file: `${r.file}:${r.line}` }))
    .sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));

  const uncoveredUserRoutes = userRoutes
    .filter((r) => !userCliRoutes.has(routeKey(r.method, r.path)))
    .map((r) => ({ method: r.method, path: r.path, file: `${r.file}:${r.line}` }))
    .sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));

  const uncoveredMountedRoutes = mountedRoutes
    .filter((r) => !cliRoutes.has(routeKey(r.method, r.path)))
    .map((r) => ({ method: r.method, path: r.path, file: `${r.file}:${r.line}`, system: isAdminRoute(r) ? 'admin' : 'user' }))
    .sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));

  const adminCovered = adminRoutes.length - uncoveredAdminRoutes.length;
  const userCovered = userRoutes.length - uncoveredUserRoutes.length;
  const mountedCoveredExact = mountedRoutes.length - uncoveredMountedRoutes.length;

  const frontendMissing = [...frontendPathSet]
    .filter((p) => !serverPathSet.has(p))
    .sort()
    .map((p) => ({ path: p, called_from: frontend.calls.get(p) }));

  // 孤儿：服务端有，前端不调，CLI 也不包 —— 真正没人用的能力先看这块
  const orphan = server.routes
    .filter((r) => !frontendPathSet.has(normalizePath(r.path)))
    .map((r) => ({
      method: r.method,
      path: r.path,
      file: `${r.file}:${r.line}`,
      cli: cliPathSet.has(normalizePath(r.path)) ? cliRoutes.get(routeKey(r.method, r.path))?.[0] ?? null : null,
    }))
    .sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));

  const orphanNoConsumer = orphan.filter((r) => !r.cli);

  const unmounted = server.routes
    .filter((r) => !r.mounted)
    .map((r) => ({ method: r.method, path: r.path, file: `${r.file}:${r.line}`, router: r.ref }))
    .sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));

  const pct = (hit, total) => (total ? Number(((hit / total) * 100).toFixed(1)) : 0);

  const summary = {
    server_routes: server.routes.length,
    server_files: server.files,
    mounted_routes: mountedRoutes.length,
    mounted_covered_exact: mountedCoveredExact,
    mounted_coverage_pct: pct(mountedCoveredExact, mountedRoutes.length),
    uncovered_mounted_routes: uncoveredMountedRoutes.length,
    admin_routes: adminRoutes.length,
    admin_covered: adminCovered,
    admin_coverage_pct: pct(adminCovered, adminRoutes.length),
    user_routes: userRoutes.length,
    user_covered: userCovered,
    user_coverage_pct: pct(userCovered, userRoutes.length),
    cli_routes: cliRoutes.size,
    cli_covered_server_routes: coveredCount,
    cli_coverage_pct: pct(coveredCount, server.routes.length),
    frontend_files_scanned: frontend.files,
    frontend_paths: frontendPathSet.size,
    uncovered_by_cli: uncoveredByCli.length,
    frontend_missing_route: frontendMissing.length,
    orphan_routes: orphan.length,
    orphan_no_consumer: orphanNoConsumer.length,
    duplicate_server_routes: server.duplicates.length,
    unmounted_routes: unmounted.length,
  };

  const json = {
    ok: frontendMissing.length === 0 && server.duplicates.length === 0,
    ...(stable ? { repo: '.' } : { repo: repoRoot }),
    wide,
    summary,
    tables: {
      uncovered_mounted_routes: uncoveredMountedRoutes,
      uncovered_admin_routes: uncoveredAdminRoutes,
      uncovered_user_routes: uncoveredUserRoutes,
      uncovered_by_cli: uncoveredByCli,
      frontend_missing_route: frontendMissing,
      orphan_routes: orphan,
      orphan_no_consumer: orphanNoConsumer,
      duplicate_server_routes: server.duplicates,
      unmounted_routes: unmounted,
    },
  };

  return { json, markdown: renderMarkdown(json) };
}

export function renderMarkdown(report) {
  const s = report.summary;
  const lines = [];
  lines.push('## huabu 三层覆盖盘点');
  lines.push('');
  lines.push('| 指标 | 数值 |');
  lines.push('| --- | --- |');
  lines.push(`| 服务端真实路由（${s.server_files} 个 router 文件） | ${s.server_routes}（活跃挂载 ${s.mounted_routes}，未挂载 ${s.unmounted_routes}） |`);
  lines.push(`| 活跃挂载路由精确覆盖（METHOD + PATH） | ${s.mounted_covered_exact} / ${s.mounted_routes}（${s.mounted_coverage_pct}%，未覆盖 ${s.uncovered_mounted_routes}） |`);
  lines.push(`| 管理员系统覆盖（Admin CLI/MCP） | ${s.admin_covered} / ${s.admin_routes}（${s.admin_coverage_pct}%） |`);
  lines.push(`| 用户/创作者系统覆盖（creator-plugin） | ${s.user_covered} / ${s.user_routes}（${s.user_coverage_pct}%） |`);
  lines.push(`| CLI/MCP 已包（同路径即算覆盖） | ${s.cli_covered_server_routes}（${s.cli_coverage_pct}%） |`);
  lines.push(`| 前端调用点（扫了 ${s.frontend_files_scanned} 个文件） | ${s.frontend_paths} 条路径 |`);
  lines.push(`| 有路由但 CLI 没包 | ${s.uncovered_by_cli} |`);
  lines.push(`| 前端在调但路由表没有（潜在 404） | ${s.frontend_missing_route} |`);
  lines.push(`| 有路由但前端不调（孤儿） | ${s.orphan_routes}（其中 CLI 也没包：${s.orphan_no_consumer}） |`);
  lines.push(`| 重复声明的路由 | ${s.duplicate_server_routes} |`);
  lines.push(`| 声明了但 main.py 没挂载（注释掉的 router） | ${s.unmounted_routes} |`);
  lines.push('');

  const section = (title, rows, rowFn, head) => {
    lines.push(`### ${title}（${rows.length}）`);
    lines.push('');
    if (rows.length === 0) {
      lines.push('_空_');
      lines.push('');
      return;
    }
    lines.push(head);
    lines.push(head.replace(/[^|]/g, '-').replace(/\|/g, '|'));
    for (const row of rows) lines.push(rowFn(row));
    lines.push('');
  };

  section(
    '前端在调但服务端路由表里没有（潜在 404）',
    report.tables.frontend_missing_route,
    (r) => `| \`${r.path}\` | ${r.called_from.slice(0, 3).join('<br>')} |`,
    '| 路径 | 调用点 |'
  );
  section(
    '有路由但前端不调、CLI 也没包（完全没人用的能力）',
    report.tables.orphan_no_consumer,
    (r) => `| ${r.method} | \`${r.path}\` | ${r.file} |`,
    '| 方法 | 路径 | 声明位置 |'
  );
  section(
    '声明了但没挂载（服务端根本不响应这些路径）',
    report.tables.unmounted_routes,
    (r) => `| ${r.method} | \`${r.path}\` | ${r.router} |`,
    '| 方法 | 路径 | router |'
  );
  section(
    '有路由但 CLI 没包（按路径去重，前 60 条）',
    report.tables.uncovered_by_cli.slice(0, 60),
    (r) => `| ${r.method} | \`${r.path}\` | ${r.file} |`,
    '| 方法 | 路径 | 声明位置 |'
  );
  return lines.join('\n');
}
