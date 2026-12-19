import { test } from 'node:test';
import assert from 'node:assert/strict';

import { splitPath, execPath, evalAssertion, runAssertions } from '../jsonpath.mjs';

const doc = {
  models: [
    { id: 'm1', provider: 'p1', kind: 'image', enabled: true },
    { id: 'm2', provider: 'p2', kind: 'text', enabled: false },
  ],
  empty: [],
  nested: { deep: { value: 0 } },
  meta: { total: 3 },
  str: 'abc',
};

test('splitPath：容忍 $. 前缀与连续点', () => {
  assert.deepEqual(splitPath('$.a..b'), ['a', 'b']);
  assert.deepEqual(splitPath('a.b.0.c'), ['a', 'b', '0', 'c']);
});

test('execPath：下标取数组、键取对象、缺失返回 found=false', () => {
  assert.deepEqual(execPath(doc, 'models.0.id'), { found: true, value: 'm1' });
  assert.deepEqual(execPath(doc, 'meta.total'), { found: true, value: 3 });
  assert.equal(execPath(doc, 'models.9.id').found, false);
  assert.equal(execPath(doc, 'nope.nothing').found, false);
  assert.equal(execPath(doc, 'str.0').found, false, '字符串不能再按下标取');
});

test('execPath：`#` 取数组长度、字符串长度、对象键数', () => {
  assert.equal(execPath(doc, 'models.#').value, 2);
  assert.equal(execPath(doc, 'str.#').value, 3);
  assert.equal(execPath(doc, 'meta.#').value, 1);
  assert.equal(execPath(doc, 'empty.#').value, 0);
});

test('evalAssertion：#>0 → 通过；#>2 → 失败且回吐 actual', () => {
  const ok = evalAssertion(doc, 'models.#>0');
  assert.equal(ok.pass, true);
  assert.equal(ok.actual, 2);
  const bad = evalAssertion(doc, 'models.#>2');
  assert.equal(bad.pass, false);
  assert.equal(bad.actual, 2);
  assert.match(bad.reason, /期望 > 2/);
});

test('evalAssertion：存在性 `?` 折叠成布尔', () => {
  assert.equal(evalAssertion(doc, 'models.0.provider?').pass, true);
  assert.equal(evalAssertion(doc, 'models.0.provider?').actual, true);
  assert.equal(evalAssertion(doc, 'models.0.missing?').pass, false);
});

test('evalAssertion：== / != 支持字符串与数字', () => {
  assert.equal(evalAssertion(doc, 'models.1.kind==text').pass, true);
  assert.equal(evalAssertion(doc, 'models.1.kind!=text').pass, false);
  assert.equal(evalAssertion(doc, 'meta.total>=3').pass, true);
  assert.equal(evalAssertion(doc, 'meta.total<3').pass, false);
});

test('evalAssertion：`==` 里的引号会被剥掉', () => {
  assert.equal(evalAssertion(doc, 'models.0.id=="m1"').pass, true);
});

test('evalAssertion：无运算符时按真值判定（0 与空数组为假）', () => {
  assert.equal(evalAssertion(doc, 'nested.deep.value').pass, false);
  assert.equal(evalAssertion(doc, 'models').pass, true);
  assert.equal(evalAssertion(doc, 'empty').pass, false);
});

test('evalAssertion：路径不存在时给出 reason，不抛异常', () => {
  const result = evalAssertion(doc, 'nope.x==1');
  assert.equal(result.pass, false);
  assert.equal(result.actual, null);
  assert.equal(result.reason, '路径不存在');
});

test('runAssertions：任一失败则 ok=false，但保留全部 checks', () => {
  const result = runAssertions(doc, ['models.#>0', 'models.#>5', 'meta.total?']);
  assert.equal(result.ok, false);
  assert.equal(result.checks.length, 3);
  assert.deepEqual(
    result.checks.map((c) => c.pass),
    [true, false, true]
  );
  // 输出契约：每项都有 expr / actual / pass
  for (const check of result.checks) {
    assert.equal(typeof check.expr, 'string');
    assert.ok('actual' in check);
    assert.equal(typeof check.pass, 'boolean');
  }
});
