#!/usr/bin/env node
/**
 * Work5 内嵌工作室资源取包器（零依赖，Node >= 22）。
 *
 *   node integrations/studios/fetch-vendor.mjs --verify
 *   node integrations/studios/fetch-vendor.mjs --install [--from <zipDir>] [--force]
 *
 * 设计约束：
 *  - 只做三件事：下载/取本地 zip、校验 sha256、解包写盘并生成 VENDOR.json。
 *  - 绝不执行上游任何脚本，绝不 sudo，绝不在校验通过前碰目标目录。
 *  - apps/client/public/studios/<app>/studio.html 与 studio-bridge.js 属于本项目外壳，
 *    永远不覆盖、不删除。
 *
 * 退出码：
 *   0  成功
 *   1  用法错误（参数不认识 / 缺少参数）
 *   2  sha256 或文件一致性校验失败
 *   3  安装状态冲突（目标已安装且未加 --force 等）
 *   4  环境/工具/下载失败（unzip 缺失、网络错误、zip 结构异常）
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const MANIFEST_PATH = path.join(HERE, 'manifest.json');

const EXIT = { OK: 0, USAGE: 1, CHECKSUM: 2, CONFLICT: 3, ENVIRONMENT: 4 };

const C = process.stdout.isTTY
  ? { red: (s) => `\u001b[31m${s}\u001b[0m`, green: (s) => `\u001b[32m${s}\u001b[0m`, yellow: (s) => `\u001b[33m${s}\u001b[0m`, dim: (s) => `\u001b[2m${s}\u001b[0m` }
  : { red: (s) => s, green: (s) => s, yellow: (s) => s, dim: (s) => s };

const ok = (m) => console.log(`${C.green('✔')} ${m}`);
const info = (m) => console.log(`  ${m}`);
const warn = (m) => console.log(`${C.yellow('!')} ${m}`);
const fail = (m) => console.log(`${C.red('✘')} ${m}`);

/* ------------------------------------------------------------------ helpers */

function parseArgs(argv) {
  const flags = { verify: false, install: false, force: false, from: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--verify') flags.verify = true;
    else if (a === '--install') flags.install = true;
    else if (a === '--force' || a === '-f') flags.force = true;
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--from') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) throw new Error('--from 需要一个目录参数');
      flags.from = path.resolve(process.cwd(), v);
      i += 1;
    } else if (a.startsWith('--from=')) {
      flags.from = path.resolve(process.cwd(), a.slice('--from='.length));
    } else {
      throw new Error(`不认识的参数：${a}`);
    }
  }
  if (flags.verify && flags.install) throw new Error('--verify 与 --install 只能选一个');
  return flags;
}

function usage() {
  console.log(`Work5 内嵌工作室资源取包器

用法：
  node integrations/studios/fetch-vendor.mjs --verify
      只读校验：比对已安装文件与 VENDOR.json（有本地 zip 时直接与 zip 内容比对）

  node integrations/studios/fetch-vendor.mjs --install [--from <zipDir>] [--force]
      安装/更新：取 zip → 校验 sha256 → 解包到 apps/client/public/studios/<app>/
                  → 不覆盖 studio.html / studio-bridge.js → 生成 VENDOR.json

选项：
  --from <zipDir>  从本地目录取 <asset> 名对应的 zip，不联网
  --force, -f      覆盖已有安装（studio.html / studio-bridge.js 仍跳过），
                   并清理上一版 VENDOR.json 里记录、新包已不再提供的文件
  --help, -h       显示本帮助

退出码：0 成功 / 1 用法错误 / 2 校验失败 / 3 安装状态冲突 / 4 环境或下载失败`);
}

async function sha256File(file) {
  const hash = createHash('sha256');
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

async function sizeOf(file) {
  const st = await fs.stat(file);
  return st.size;
}

async function walkFiles(root) {
  /** @returns {Promise<string[]>} 相对 root 的 posix 路径，已排序 */
  const out = [];
  async function rec(dir, prefix) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await rec(abs, rel);
      else if (e.isFile()) out.push(rel);
      else if (e.isSymbolicLink()) throw new Error(`发现符号链接，拒绝处理：${abs}`);
    }
  }
  await rec(root, '');
  return out.sort();
}

async function hashTree(root) {
  const files = await walkFiles(root);
  const map = {};
  let total = 0;
  for (const rel of files) {
    const abs = path.join(root, rel);
    const bytes = await sizeOf(abs);
    map[rel] = { bytes, sha256: await sha256File(abs) };
    total += bytes;
  }
  return { files: map, totalBytes: total, count: files.length };
}

function requireUnzip() {
  const probe = spawnSync('unzip', ['-v'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    throw Object.assign(new Error('未找到 unzip 命令'), { exitCode: EXIT.ENVIRONMENT });
  }
}

async function unzipTo(zipPath, destDir) {
  requireUnzip();
  await fs.mkdir(destDir, { recursive: true });
  const listed = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) {
    throw Object.assign(new Error(`unzip -Z1 失败：${listed.stderr || listed.status}`), { exitCode: EXIT.ENVIRONMENT });
  }
  const entries = listed.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  for (const name of entries) {
    const norm = name.replace(/\\/g, '/');
    if (norm.startsWith('/') || norm.split('/').includes('..')) {
      throw Object.assign(new Error(`zip 内出现非法路径，拒绝解包：${name}`), { exitCode: EXIT.ENVIRONMENT });
    }
  }
  const res = spawnSync('unzip', ['-qq', '-o', zipPath, '-d', destDir], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) {
    throw Object.assign(new Error(`unzip 解包失败：${res.stderr || res.status}`), { exitCode: EXIT.ENVIRONMENT });
  }
  return entries;
}

/** 解包后若只有一个顶层目录，就把内容上提一层，得到“包内根”。 */
async function resolveArchiveRoot(extractDir, entryNames, expectedRoot) {
  const tops = new Set();
  for (const n of entryNames) {
    const norm = n.replace(/\\/g, '/').replace(/\/$/, '');
    if (!norm) continue;
    tops.add(norm.split('/')[0]);
  }
  if (tops.size === 1) {
    const only = [...tops][0];
    if (expectedRoot && only !== expectedRoot) {
      warn(`zip 顶层目录为 ${only}，与 manifest 记录的 ${expectedRoot} 不一致（继续处理）`);
    }
    const candidate = path.join(extractDir, only);
    const st = await fs.stat(candidate).catch(() => null);
    if (st && st.isDirectory()) return candidate;
  }
  return extractDir;
}

function sourceUrl(app, template) {
  return template.replace('{repo}', app.repo).replace('{tag}', app.tag).replace('{asset}', app.asset);
}

async function locateZip(app, manifest, fromDir, { allowDownload = true } = {}) {
  if (fromDir) {
    const p = path.join(fromDir, app.asset);
    try {
      await fs.access(p);
    } catch {
      throw Object.assign(new Error(`--from 目录里没有 ${app.asset}：${fromDir}`), { exitCode: EXIT.ENVIRONMENT });
    }
    return { zipPath: p, origin: 'local' };
  }
  const cacheDir = path.join(REPO_ROOT, manifest.cacheDir || 'integrations/studios/.cache');
  const cached = path.join(cacheDir, app.asset);
  try {
    await fs.access(cached);
    return { zipPath: cached, origin: 'cache' };
  } catch {
    /* fall through to download */
  }
  if (!allowDownload) {
    throw Object.assign(new Error('本地没有 zip 缓存（用 --from <zipDir> 指定，或先跑一次 --install）'), {
      exitCode: EXIT.ENVIRONMENT,
    });
  }
  const url = sourceUrl(app, manifest.downloadUrlTemplate);
  info(`下载 ${url}`);
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'work5-fetch-vendor/1 (+pin:' + app.tag + ')' },
  });
  if (!res.ok) {
    throw Object.assign(new Error(`下载失败 HTTP ${res.status}：${url}`), { exitCode: EXIT.ENVIRONMENT });
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.mkdir(cacheDir, { recursive: true });
  const tmp = `${cached}.part-${process.pid}`;
  await fs.writeFile(tmp, buf);
  await fs.rename(tmp, cached);
  return { zipPath: cached, origin: 'download' };
}

async function verifyZip(app, zipPath) {
  const bytes = await sizeOf(zipPath);
  const digest = await sha256File(zipPath);
  const problems = [];
  if (digest !== app.zipSha256) problems.push(`sha256 不匹配：期望 ${app.zipSha256}，实际 ${digest}`);
  if (typeof app.assetBytes === 'number' && bytes !== app.assetBytes) {
    problems.push(`体积不匹配：期望 ${app.assetBytes} 字节，实际 ${bytes} 字节`);
  }
  return { bytes, digest, problems };
}

function buildVendorDoc(app, tree, zipInfo, preserveList) {
  return {
    $comment: '由 integrations/studios/fetch-vendor.mjs 生成；不要手改，改 manifest.json 后重跑 --install。',
    product: app.product,
    key: app.key,
    repo: app.repo,
    tag: app.tag,
    commit: app.commit,
    releaseAsset: app.asset,
    releaseAssetBytes: zipInfo.bytes,
    releaseAssetSha256: zipInfo.digest,
    sourceUrl: `https://github.com/${app.repo}/releases/download/${app.tag}/${app.asset}`,
    installedAt: 'pinned',
    installPath: app.target,
    license: app.license,
    licenseFiles: app.licenseFiles,
    preserve: preserveList || [],
    unpackedBytes: tree.totalBytes,
    fileCount: tree.count,
    files: tree.files,
  };
}

/**
 * 派生构建账本（integrations/studios/language/derived-<key>.json）。
 *
 * 中文语言支持需要重新构建上游 WebAssembly（见 integrations/studios/language/），产物不可能是
 * 上游发行包的字节。账本记录那些被替换的文件与它们的真实 sha256，校验时按「派生构建」接受；
 * 没有账本就退回纯上游校验。二进制本身不进版本库。
 */
async function loadDerivedLedger(key) {
  const file = path.join(HERE, 'language', `derived-${key}.json`);
  try {
    const doc = JSON.parse(await fs.readFile(file, 'utf8'));
    return { file, files: doc.files || {} };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ commands */

async function cmdVerify(manifest, flags) {
  let failures = 0;
  const summary = [];
  for (const app of manifest.apps) {
    const appFailuresBefore = failures;
    const targetDir = path.join(REPO_ROOT, app.target);
    console.log(`\n=== ${app.product} (${app.key}) — ${app.target}`);
    const preserve = new Set(app.preserve && app.preserve.length ? app.preserve : manifest.preserve || []);

    let vendorDoc = null;
    try {
      vendorDoc = JSON.parse(await fs.readFile(path.join(targetDir, 'VENDOR.json'), 'utf8'));
    } catch {
      fail('缺少 VENDOR.json（未安装，或安装不完整）');
      failures += 1;
      summary.push({ app, status: 'MISSING', detail: 'VENDOR.json 缺失' });
      continue;
    }

    const derived = await loadDerivedLedger(app.key);
    if (derived) {
      info(`派生构建账本：${path.relative(REPO_ROOT, derived.file)}（${Object.keys(derived.files).length} 个文件，中文界面需要它）`);
    }

    // 1) 已安装文件是否齐全且与 VENDOR.json 记录一致（被派生构建替换过的文件按账本校验）
    let installedOk = 0;
    for (const [rel, meta] of Object.entries(vendorDoc.files || {})) {
      const abs = path.join(targetDir, rel);
      try {
        const bytes = await sizeOf(abs);
        const digest = await sha256File(abs);
        const derivedMeta = derived?.files[rel];
        if (derivedMeta && digest === derivedMeta.sha256 && bytes === derivedMeta.bytes) {
          info(`${rel}: 派生构建（与账本一致）`);
          installedOk += 1;
          continue;
        }
        if (bytes !== meta.bytes) throw new Error(`体积 ${bytes} != ${meta.bytes}`);
        if (digest !== meta.sha256) throw new Error(`sha256 ${digest} != ${meta.sha256}`);
        installedOk += 1;
      } catch (err) {
        fail(`${rel}: ${err.message}`);
        failures += 1;
      }
    }

    // 2) 目录里多出来的文件
    const known = new Set(Object.keys(vendorDoc.files || {}));
    const actual = await walkFiles(targetDir);
    const derivedFiles = new Set(Object.keys(derived?.files || {}));
    const extras = actual.filter(
      (rel) => !known.has(rel) && !derivedFiles.has(rel) && !preserve.has(rel) && rel !== 'VENDOR.json',
    );
    if (extras.length) warn(`未在 VENDOR.json 中的额外文件 ${extras.length} 个：${extras.slice(0, 6).join(', ')}${extras.length > 6 ? ' …' : ''}`);
    for (const rel of preserve) {
      if (actual.includes(rel)) info(`外壳文件 ${rel} 存在（不参与校验）`);
    }

    // 3) 有 zip 就再和 zip 真身对一遍
    let zipChecked = false;
    try {
      const { zipPath, origin } = await locateZip(app, manifest, flags.from, { allowDownload: false });
      const zipInfo = await verifyZip(app, zipPath);
      if (zipInfo.problems.length) {
        for (const p of zipInfo.problems) fail(`zip(${origin}) ${p}`);
        failures += 1;
        summary.push({ app, status: 'BAD_ZIP', detail: zipInfo.problems.join('; ') });
        continue;
      }
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `work5-verify-${app.key}-`));
      try {
        const entryNames = await unzipTo(zipPath, tmp);
        const root = await resolveArchiveRoot(tmp, entryNames, app.archiveRoot);
        const fromZip = await hashTree(root);
        for (const [rel, meta] of Object.entries(fromZip.files)) {
          if (preserve.has(rel)) continue;
          const inst = vendorDoc.files[rel];
          if (!inst) {
            fail(`zip 提供但安装缺失：${rel}`);
            failures += 1;
            continue;
          }
          if (inst.sha256 !== meta.sha256 || inst.bytes !== meta.bytes) {
            const derivedMeta = derived?.files[rel];
            if (derivedMeta && inst.sha256 === derivedMeta.sha256) {
              info(`${rel}: 与上游 zip 不同（派生构建替换，已按账本校验）`);
              continue;
            }
            fail(`与 zip 不一致：${rel}`);
            failures += 1;
          }
        }
        for (const rel of Object.keys(vendorDoc.files || {})) {
          if (!fromZip.files[rel]) {
            fail(`VENDOR.json 记录了 zip 里没有的文件：${rel}`);
            failures += 1;
          }
        }
        zipChecked = true;
        ok(`zip 校验通过（${origin}，sha256 ${zipInfo.digest.slice(0, 16)}…，${zipInfo.bytes} 字节）`);
        info(`zip 内容 ${fromZip.count} 个文件 / ${fromZip.totalBytes} 字节`);
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    } catch (err) {
      if (err.exitCode === EXIT.ENVIRONMENT) {
        warn(`未做 zip 比对：${err.message}`);
      } else {
        throw err;
      }
    }

    const installedTree = await hashTree(targetDir);
    ok(`已安装 ${installedOk}/${Object.keys(vendorDoc.files || {}).length} 个文件与 VENDOR.json 一致${zipChecked ? '，且与 zip 一致' : ''}`);
    info(`目录实际：${installedTree.count} 个文件 / ${installedTree.totalBytes} 字节（含外壳文件与 VENDOR.json）`);
    summary.push({
      app,
      status: failures === appFailuresBefore ? 'OK' : 'FAIL',
      detail: `${installedOk}/${Object.keys(vendorDoc.files || {}).length} 一致`,
    });
  }

  console.log('\n=== 汇总');
  for (const s of summary) {
    const label = s.status === 'OK' ? C.green('OK') : C.red(s.status);
    console.log(`  ${s.app.key.padEnd(12)} ${label.padEnd(10)} ${s.detail}`);
  }
  if (failures) {
    console.log(C.red(`\n校验失败：${failures} 处问题`));
    return EXIT.CHECKSUM;
  }
  console.log(C.green('\n校验通过：两套内嵌资源与 pins 完全一致'));
  return EXIT.OK;
}

async function cmdInstall(manifest, flags) {
  const results = [];
  for (const app of manifest.apps) {
    const targetDir = path.join(REPO_ROOT, app.target);
    const preserve = new Set(app.preserve && app.preserve.length ? app.preserve : manifest.preserve || []);
    console.log(`\n=== ${app.product} (${app.key}) → ${app.target}`);

    const { zipPath, origin } = await locateZip(app, manifest, flags.from);
    const zipInfo = await verifyZip(app, zipPath);
    if (zipInfo.problems.length) {
      for (const p of zipInfo.problems) fail(p);
      if (origin === 'download') {
        await fs.rm(zipPath, { force: true });
        info('已删除校验不过的下载文件，目标目录未改动');
      }
      console.log(C.red('sha256 校验失败，拒绝安装'));
      return EXIT.CHECKSUM;
    }
    ok(`zip 校验通过（${origin}，${zipInfo.bytes} 字节，sha256 ${zipInfo.digest.slice(0, 16)}…）`);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `work5-install-${app.key}-`));
    try {
      const entryNames = await unzipTo(zipPath, tmp);
      const root = await resolveArchiveRoot(tmp, entryNames, app.archiveRoot);

      let previous = null;
      try {
        previous = JSON.parse(await fs.readFile(path.join(targetDir, 'VENDOR.json'), 'utf8'));
      } catch {
        previous = null;
      }

      if (!flags.force) {
        let occupied = null;
        try {
          const existing = await walkFiles(targetDir);
          occupied = existing.find((rel) => !preserve.has(rel) && rel !== 'VENDOR.json') || null;
        } catch {
          occupied = null;
        }
        if (occupied) {
          fail(`目标目录已存在上游文件（如 ${occupied}）`);
          info('确需覆盖请加 --force；studio.html / studio-bridge.js 始终跳过');
          console.log(C.yellow('安装中止，未写入任何文件'));
          return EXIT.CONFLICT;
        }
      }

      const tree = await hashTree(root);
      // 清掉上一版记录里、这一版已不再提供的文件
      if (previous && previous.files) {
        for (const rel of Object.keys(previous.files)) {
          if (tree.files[rel] || preserve.has(rel)) continue;
          await fs.rm(path.join(targetDir, rel), { force: true });
          info(`清理旧版遗留：${rel}`);
        }
      }

      let written = 0;
      let skipped = 0;
      for (const rel of Object.keys(tree.files)) {
        const dest = path.join(targetDir, rel);
        if (preserve.has(rel)) {
          skipped += 1;
          info(`保留项目自己的 ${rel}（不覆盖）`);
          continue;
        }
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(path.join(root, rel), dest);
        written += 1;
      }

      const doc = buildVendorDoc(app, tree, zipInfo, [...preserve]);
      await fs.writeFile(path.join(targetDir, 'VENDOR.json'), `${JSON.stringify(doc, null, 2)}\n`);

      ok(`写入 ${written} 个文件 / ${tree.totalBytes} 字节${skipped ? `，跳过 ${skipped} 个外壳文件` : ''}`);
      info(`VENDOR.json 已生成（installedAt=pinned）`);
      results.push({ app, count: tree.count, bytes: tree.totalBytes });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  console.log('\n=== 安装汇总');
  let totalBytes = 0;
  for (const r of results) {
    console.log(`  ${r.app.key.padEnd(12)} ${String(r.count).padStart(3)} 个文件  ${String(r.bytes).padStart(10)} 字节`);
    totalBytes += r.bytes;
  }
  console.log(`  ${'合计'.padEnd(10)}              ${String(totalBytes).padStart(10)} 字节`);
  // 上游包的兼容补丁（PhotoCraft 的 snippets 镜像：缺了会 404 卡在 Loading）
  const shims = await runShims();
  if (shims !== 0) return shims;

  console.log(C.green('\n安装完成。检查：node integrations/studios/fetch-vendor.mjs --verify'));
  return EXIT.OK;
}

/* --------------------------------------------------------- 上游兼容补丁 */

async function runShims() {
  const shimPath = path.join(HERE, 'apply-shims.mjs');
  if (!existsSync(shimPath)) return EXIT.OK;
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(process.execPath, [shimPath], { stdio: 'inherit' });
  return result.status === 0 ? EXIT.OK : EXIT.ENVIRONMENT;
}

/* --------------------------------------------------------------------- main */

async function main() {
  let flags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(err.message);
    usage();
    return EXIT.USAGE;
  }
  if (flags.help || (!flags.verify && !flags.install)) {
    usage();
    return flags.help ? EXIT.OK : EXIT.USAGE;
  }

  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'));
  try {
    return flags.install ? await cmdInstall(manifest, flags) : await cmdVerify(manifest, flags);
  } catch (err) {
    fail(err.message);
    if (process.env.DEBUG) console.error(err.stack);
    return err.exitCode || EXIT.ENVIRONMENT;
  }
}

process.exitCode = await main();
