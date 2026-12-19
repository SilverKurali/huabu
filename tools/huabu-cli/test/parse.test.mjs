import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseArgv, collectFlags, coerce, buildParams, buildParamsFromObject, UsageError } from '../parse.mjs';

test('parseArgv：位置参数、--k v、--k=v、裸 --flag、-- 之后全归位置参数', () => {
  const parsed = parseArgv(['canvas', 'get', 'abc', '--pretty', '--limit=5', '--status', 'failed', '--', '--weird']);
  assert.deepEqual(parsed.positionals, ['canvas', 'get', 'abc', '--weird']);
  const names = parsed.flags.map((f) => f.name);
  assert.deepEqual(names, ['pretty', 'limit', 'status']);
  assert.equal(parsed.flags[0].value, true);
  assert.equal(parsed.flags[1].value, '5');
  assert.equal(parsed.flags[2].value, 'failed');
});

test('parseArgv：短选项直接拒绝（本工具只用长选项）', () => {
  assert.throws(() => parseArgv(['-p']), UsageError);
});

test('coerce：布尔只接受 true/false/1/0，其它一律报错', () => {
  assert.equal(coerce('boolean', 'true'), true);
  assert.equal(coerce('boolean', '0'), false);
  assert.equal(coerce('boolean', true), true);
  assert.throws(() => coerce('boolean', 'yes-please'), UsageError);
});

test('coerce：int / number / json / csv', () => {
  assert.equal(coerce('int', '12', 'limit'), 12);
  assert.throws(() => coerce('int', '1.5', 'limit'), UsageError);
  assert.equal(coerce('number', '1.5', 'ratio'), 1.5);
  assert.deepEqual(coerce('json', '{"a":1}', 'params'), { a: 1 });
  assert.throws(() => coerce('json', '{oops', 'params'), UsageError);
  assert.deepEqual(coerce('csv', 'a, b ,,c', 'nodes'), ['a', 'b', 'c']);
});

const fakeOp = {
  cli: 'canvas get',
  args: [
    { name: 'id', type: 'string', required: true },
    { name: 'project', type: 'string' },
  ],
  options: [
    { name: 'limit', type: 'int', default: 20 },
    { name: 'expect', type: 'string', repeat: true },
    { name: 'yes', type: 'boolean' },
  ],
};

test('buildParams：缺必填位置参数报用法错误', () => {
  assert.throws(() => buildParams(fakeOp, { positionals: [] }), /缺少必填参数 <id>/);
});

test('buildParams：多余位置参数报用法错误', () => {
  assert.throws(() => buildParams(fakeOp, { positionals: ['a', 'b', 'c'] }), /参数过多/);
});

test('buildParams：未知选项报用法错误并给出可用选项', () => {
  const flagMap = collectFlags([{ name: 'ololo', value: '1' }]);
  assert.throws(() => buildParams(fakeOp, { positionals: ['x'], flagMap }), /不认识选项 --ololo/);
});

test('buildParams：repeat 选项收成数组，default 生效', () => {
  const flagMap = collectFlags([
    { name: 'expect', value: 'a.#>0' },
    { name: 'expect', value: 'b? ' },
  ]);
  const params = buildParams(fakeOp, { positionals: ['x'], flagMap });
  assert.deepEqual(params.expect, ['a.#>0', 'b? ']);
  assert.equal(params.limit, 20);
});

test('buildParams：非 repeat 选项给两次报错', () => {
  const flagMap = collectFlags([
    { name: 'limit', value: '1' },
    { name: 'limit', value: '2' },
  ]);
  assert.throws(() => buildParams(fakeOp, { positionals: ['x'], flagMap }), /只能给一次/);
});

test('buildParamsFromObject：MCP 命名参数等价于位置参数', () => {
  const params = buildParamsFromObject(fakeOp, { id: 'abc', limit: 5, yes: true });
  assert.deepEqual(params, { id: 'abc', limit: 5, yes: true });
});

test('buildParamsFromObject：未知键与缺必填都报错', () => {
  assert.throws(() => buildParamsFromObject(fakeOp, { id: 'a', nope: 1 }), /不认识参数 nope/);
  assert.throws(() => buildParamsFromObject(fakeOp, {}), /缺少必填参数 id/);
});

test('buildParamsFromObject：布尔真值对象直接通过，不经过字符串协商', () => {
  const params = buildParamsFromObject(fakeOp, { id: 'x', yes: false });
  assert.equal(params.yes, false);
});
