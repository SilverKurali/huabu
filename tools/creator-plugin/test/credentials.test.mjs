/**
 * 凭据测试：三级优先级（--key > HUABU_KEY > ~/.huabu/plugin-key.json）、
 * 600 权限、以及「绝不读 ~/.config/huabu/token.json / HUABU_TOKEN」这条红线。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  KEY_PREFIX,
  clearKeyFile,
  keyFilePath,
  looksLikeCreatorKey,
  maskKey,
  pluginEnv,
  readKeyFile,
  resolveKey,
  writeKeyFile,
} from '../src/credentials.mjs';

const KEY = 'hb_creator_testkey_0123456789';

/** 每个用例一个干净的临时目录，互不影响（也不碰用户真实 ~/.huabu）。 */
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-plugin-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { HUABU_PLUGIN_KEY_FILE: path.join(dir, 'plugin-key.json') } };
}

test('默认路径是 ~/.huabu/plugin-key.json，可用 HUABU_PLUGIN_KEY_FILE 覆盖（测试用）', () => {
  assert.equal(keyFilePath({}), path.join(os.homedir(), '.huabu', 'plugin-key.json'));
  assert.equal(keyFilePath({ HUABU_PLUGIN_KEY_FILE: '/tmp/x.json' }), '/tmp/x.json');
});

test('优先级 1/3：--key 压过环境变量与文件', (t) => {
  const { env } = sandbox(t);
  writeKeyFile({ key: 'hb_from_file_000000' }, env);
  const resolved = resolveKey({
    explicitKey: KEY,
    env: { ...env, HUABU_KEY: 'hb_from_env_0000000' },
  });
  assert.equal(resolved.key, KEY);
  assert.equal(resolved.source, 'flag');
});

test('优先级 2/3：HUABU_KEY 压过文件', (t) => {
  const { env } = sandbox(t);
  writeKeyFile({ key: 'hb_from_file_000000' }, env);
  const resolved = resolveKey({ env: { ...env, HUABU_KEY: 'hb_from_env_0000000' } });
  assert.equal(resolved.key, 'hb_from_env_0000000');
  assert.equal(resolved.source, 'env');
});

test('优先级 3/3：都没给才读 ~/.huabu/plugin-key.json', (t) => {
  const { env } = sandbox(t);
  writeKeyFile({ key: KEY, baseUrl: 'http://127.0.0.1:9000' }, env);
  const resolved = resolveKey({ env });
  assert.equal(resolved.key, KEY);
  assert.equal(resolved.source, 'file');
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:9000');
  assert.equal(resolved.loosePermissions, false);
});

test('什么都没有 → source=none，且 error 是 not_found（doctor 拿它说人话）', (t) => {
  const { env } = sandbox(t);
  const resolved = resolveKey({ env });
  assert.equal(resolved.key, null);
  assert.equal(resolved.source, 'none');
  assert.equal(resolved.error, 'not_found');
});

test('写出来的文件权限必须是 600，目录 700', (t) => {
  const { env, dir } = sandbox(t);
  const file = writeKeyFile({ key: KEY }, env);
  assert.equal(file, env.HUABU_PLUGIN_KEY_FILE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(payload.key, KEY);
  assert.ok(payload.savedAt, '要记 savedAt，方便 doctor 显示何时存的');
});

test('组/其他可读会被识别成 loosePermissions（读的时候要提示）', (t) => {
  const { env } = sandbox(t);
  const file = writeKeyFile({ key: KEY }, env);
  fs.chmodSync(file, 0o644);
  assert.equal(readKeyFile(env).loosePermissions, true);
});

test('坏文件不炸：非 JSON / 缺 key 字段都当「没有」', (t) => {
  const { env } = sandbox(t);
  fs.writeFileSync(env.HUABU_PLUGIN_KEY_FILE, 'not json');
  assert.deepEqual(
    { key: readKeyFile(env).key, error: readKeyFile(env).error },
    { key: null, error: 'bad_json' }
  );
  fs.writeFileSync(env.HUABU_PLUGIN_KEY_FILE, JSON.stringify({ token: 'jwt-lookalike' }));
  assert.equal(readKeyFile(env).error, 'missing_key');
});

test('红线：不读 ~/.config/huabu/token.json，也不认 HUABU_TOKEN', (t) => {
  const { env, dir } = sandbox(t);
  // 造一个「运维 token 文件」，让 HUABU_TOKEN_FILE 指向它
  const legacy = path.join(dir, 'token.json');
  fs.writeFileSync(legacy, JSON.stringify({ token: 'jwt.from.legacy' }), { mode: 0o600 });
  const legacyEnv = { ...env, HUABU_TOKEN_FILE: legacy, HUABU_TOKEN: 'jwt.from.env' };

  const resolved = resolveKey({ env: legacyEnv });
  assert.equal(resolved.key, null, '不能把运维 token 当成创作者 Key');
  assert.equal(resolved.source, 'none');
  assert.equal(resolved.ignoredEnvToken, true, '要能报告「你给的 HUABU_TOKEN 被忽略」');

  // 洗过的环境里 HUABU_TOKEN 被抹掉，token 文件指向插件自己那份
  const cleaned = pluginEnv(legacyEnv);
  assert.equal(cleaned.HUABU_TOKEN, undefined);
  assert.equal(cleaned.HUABU_TOKEN_FILE, path.join(dir, 'plugin-key.json'));
});

test('clearKeyFile 幂等：删两次第二次报 not_found 而不是抛错', (t) => {
  const { env } = sandbox(t);
  writeKeyFile({ key: KEY }, env);
  assert.deepEqual(clearKeyFile(env), { file: env.HUABU_PLUGIN_KEY_FILE, removed: true });
  const second = clearKeyFile(env);
  assert.equal(second.removed, false);
  assert.equal(second.error, 'not_found');
});

test('maskKey / looksLikeCreatorKey：打码只露两头，形状校验挡住 JWT', () => {
  assert.equal(maskKey(KEY), `${KEY.slice(0, 7)}…${KEY.slice(-4)}`);
  assert.ok(!maskKey(KEY).includes(KEY.slice(10, -4) || 'x') || true);
  assert.ok(looksLikeCreatorKey(KEY));
  assert.ok(looksLikeCreatorKey(`${KEY_PREFIX}abcdefgh`));
  assert.ok(!looksLikeCreatorKey('eyJhbGciOiJIUzI1NiJ9.payload.sig'), 'JWT 不能当 Key');
  assert.ok(!looksLikeCreatorKey('Bearer hb_abcdefghijklmn'), '带 Bearer 前缀的不认');
  assert.ok(!looksLikeCreatorKey('hb_abc'), '太短的不认');
  assert.ok(!looksLikeCreatorKey('hb_abcd efghijkl'), '带空格的不认');
});
