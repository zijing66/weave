import assert from 'node:assert/strict';
import test from 'node:test';
import { licenseCategory } from './check-licenses.mjs';

test('SPDX OR：任一允许分支即可放行', () => {
  assert.equal(licenseCategory('(MIT OR GPL-3.0-or-later)'), 'permissive');
  assert.equal(licenseCategory('MIT OR GPL-3.0-or-later'), 'permissive');
  assert.equal(licenseCategory('(GPL-3.0-or-later OR MIT)'), 'permissive');
  assert.equal(licenseCategory('GPL-3.0-or-later'), null);
});

test('SPDX AND：全部分支都允许才放行', () => {
  assert.equal(licenseCategory('(MIT AND MPL-2.0)'), 'permissive+weak-copyleft');
  assert.equal(licenseCategory('(MIT AND GPL-3.0-or-later)'), null);
});

test('既有精确表项与未知/非法表达式', () => {
  assert.equal(licenseCategory('(MPL-2.0 OR Apache-2.0)'), 'permissive-or-weak-copyleft');
  assert.equal(licenseCategory('MIT'), 'permissive');
  assert.equal(licenseCategory('Unknown'), null);
  assert.equal(licenseCategory('(MIT'), null);
});
