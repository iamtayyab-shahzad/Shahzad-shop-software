import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, formatMoney } from '../shared/money.js';

test('parseMoney turns shop amounts into whole minor units', () => {
  assert.equal(parseMoney('20000'), 2000000);
  assert.equal(parseMoney('20000.5'), 2000050);
  assert.equal(parseMoney('20000.50'), 2000050);
  assert.equal(parseMoney('1,234.56'), 123456);
  assert.equal(parseMoney(' 0.07 '), 7);
  assert.equal(parseMoney(0), 0);
});

test('parseMoney rejects bad input', () => {
  for (const bad of ['', 'abc', '-5', '1.234', '1..2', '12e3', null, undefined]) {
    assert.throws(() => parseMoney(bad), /Invalid amount/, `should reject ${String(bad)}`);
  }
});

test('formatMoney prints with commas and two decimals', () => {
  assert.equal(formatMoney(2000000), '20,000.00');
  assert.equal(formatMoney(2000050), '20,000.50');
  assert.equal(formatMoney(7), '0.07');
  assert.equal(formatMoney(0), '0.00');
  assert.equal(formatMoney(-150000), '-1,500.00');
  assert.equal(formatMoney(123456789), '1,234,567.89');
});

test('parse and format round-trip', () => {
  for (const text of ['0.00', '5.25', '999,999.99', '1,000.01']) {
    assert.equal(formatMoney(parseMoney(text)), text);
  }
});
