import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const usage = require('../../tools/viewer/js/usage.js');

const at = (iso) => Date.parse(iso);

test('北京时间工作日高峰时段判定', () => {
  // 2026-12-14 是周一；UTC+8 后分别是 09:00 / 11:59 / 12:00 / 14:00 / 18:00。
  assert.equal(usage.isPeakTime(at('2026-12-14T01:00:00Z')), true);
  assert.equal(usage.isPeakTime(at('2026-12-14T03:59:00Z')), true);
  assert.equal(usage.isPeakTime(at('2026-12-14T04:00:00Z')), false);
  assert.equal(usage.isPeakTime(at('2026-12-14T06:00:00Z')), true);
  assert.equal(usage.isPeakTime(at('2026-12-14T10:00:00Z')), false);
});

test('周末与法定节假日全天为低谷', () => {
  // 2026-12-13 周日 09:00（北京时间）。
  assert.equal(usage.isPeakTime(at('2026-12-13T01:00:00Z')), false);
  // 2026-10-01 国庆（周四）09:00。
  assert.equal(usage.isPeakTime(at('2026-10-01T01:00:00Z')), false);
  // 2026-09-20 是周日补班；官方口径按周一至周五，仍是低谷。
  assert.equal(usage.isPeakTime(at('2026-09-20T01:00:00Z')), false);
});

test('默认价目按高峰 / 低谷分别计价', () => {
  const price = usage.defaultPrices()[0];
  assert.deepEqual(price.peak, { input: 2, cacheRead: 0.04, output: 8 });
  assert.deepEqual(price.offPeak, { input: 1, cacheRead: 0.02, output: 4 });

  const peakRow = [at('2026-12-14T01:00:00Z'), 1e6, 1e6, 0];
  const offRow = [at('2026-12-14T04:00:00Z'), 1e6, 1e6, 0];
  assert.equal(usage.recordCost(peakRow, price), 10);
  assert.equal(usage.recordCost(offRow, price), 5);
});

test('混合输入按未命中 / 缓存命中分别计价', () => {
  const price = usage.defaultPrices()[0];
  // 1M 输入里 250K 命中缓存：750K × 输入价 + 250K × 缓存价。
  const peakRow = [at('2026-12-14T01:00:00Z'), 1e6, 0, 250000];
  const offRow = [at('2026-12-14T04:00:00Z'), 1e6, 0, 250000];
  assert.equal(usage.recordCost(peakRow, price), 1.5 + 0.01);
  assert.equal(usage.recordCost(offRow, price), 0.75 + 0.005);
});

test('缓存命中按 cacheRead 计价且请求时间决定档位', () => {
  const price = usage.defaultPrices()[0];
  const peakRow = [at('2026-12-14T01:00:00Z'), 1e6, 0, 1e6];
  const offRow = [at('2026-12-14T04:00:00Z'), 1e6, 0, 1e6];
  assert.equal(usage.recordCost(peakRow, price), 0.04);
  assert.equal(usage.recordCost(offRow, price), 0.02);
});

test('v1 单档价格迁移为高峰原价、低谷半价', () => {
  const [price] = usage.sanitizePrices([
    { match: 'legacy', input: 2, cacheRead: 0.2, output: 3 }
  ]);
  assert.deepEqual(price.peak, { input: 2, cacheRead: 0.2, output: 3 });
  assert.deepEqual(price.offPeak, { input: 1, cacheRead: 0.1, output: 1.5 });
});

test('旧模型名 deepseek-v4-flash 命中默认价目', () => {
  const prices = usage.defaultPrices();
  assert.ok(usage.priceFor('deepseek-v4-flash', prices));
  assert.ok(usage.priceFor('DeepSeek-V4.1-Flash-1017', prices));
});

test('统一价模型不区分高峰与低谷', () => {
  const flat = usage.sanitizePrices([
    { match: 'glm-5.3', currency: 'CNY', flat: { input: 8, cacheRead: 2, output: 28 } }
  ])[0];
  assert.equal(usage.priceMode(flat), 'flat');

  const peakRow = [at('2026-12-14T01:00:00Z'), 1e6, 1e6, 0];
  const offRow = [at('2026-12-14T04:00:00Z'), 1e6, 1e6, 0];
  assert.equal(usage.recordCost(peakRow, flat), 36);
  assert.equal(usage.recordCost(offRow, flat), 36);
});

test('默认价目覆盖当前在用模型，且子型号不串价', () => {
  const prices = usage.defaultPrices();
  for (const model of [
    'deepseek-v4.1-flash', 'deepseek-flash', 'deepseek-v4-flash',
    'glm-5.3', 'glm-5.2', 'glm-5.3-flash',
    'gpt-6.1-sol', 'Claude Fable 5.2', 'claude-fable-5-2'
  ]) {
    assert.ok(usage.priceFor(model, prices), model + ' 应命中默认价目');
  }
  assert.equal(usage.priceFor('glm-5.3-flash', prices).id, 'glm-5.3-flash');
  assert.equal(usage.priceFor('glm-5.3', prices).id, 'glm-5.3');
  assert.equal(usage.currencyOf(usage.priceFor('gpt-6.1-sol', prices)), 'USD');
  assert.equal(usage.currencyOf(usage.priceFor('glm-5.2', prices)), 'CNY');
});

test('花费按币种分别累计，不跨币种相加', () => {
  const now = new Date('2026-12-14T12:00:00+08:00');
  const rows = [
    [at('2026-12-14T09:30:00+08:00'), 1e6, 0, 0, 0, [], 'deepseek-flash', 'a', ''],
    [at('2026-12-14T10:00:00+08:00'), 1e6, 0, 0, 0, [], 'glm-5.3', 'b', ''],
    [at('2026-12-14T10:30:00+08:00'), 1e6, 0, 0, 0, [], 'gpt-6.1-sol', 'c', '']
  ];
  const result = usage.aggregate({ records: rows, strategies: [] }, 'today', now, null, usage.defaultPrices());
  // deepseek 高峰 2 元、glm 统一价 8 元、gpt 统一价 2 美元。
  assert.equal(result.cost.CNY, 10);
  assert.equal(result.cost.USD, 2);
  assert.equal(result.flatCost.CNY, 8);
  assert.equal(result.flatCost.USD, 2);
  assert.equal(result.peakCost.CNY, 2);
  assert.equal(usage.formatMoneySum(result.cost), '¥10.00 + $2.00');
});

test('美元价目按汇率折算成人民币，同币种原样返回', () => {
  const prices = usage.defaultPrices();
  const cny = usage.convertPrices(prices, 'CNY', 6.6956);
  const gpt = cny.find((entry) => entry.id === 'gpt-6.1-sol');
  assert.equal(gpt.currency, 'CNY');
  assert.deepEqual(gpt.flat, {
    input: 2 * 6.6956,
    cacheRead: 0.1 * 6.6956,
    output: 10 * 6.6956
  });
  // 同币种条目不做换算，数值保持原样。
  const glm = cny.find((entry) => entry.id === 'glm-5.3');
  assert.deepEqual(glm.flat, { input: 8, cacheRead: 2, output: 28 });
  // 反向：人民币价目折算成美元。
  const usd = usage.convertPrices(prices, 'USD', 6.6956);
  const glmUsd = usd.find((entry) => entry.id === 'glm-5.3');
  assert.equal(glmUsd.currency, 'USD');
  assert.deepEqual(glmUsd.flat, {
    input: 8 / 6.6956,
    cacheRead: 2 / 6.6956,
    output: 28 / 6.6956
  });
});

test('折算成计算币种后，花费只落在一个币种上', () => {
  const now = new Date('2026-12-14T12:00:00+08:00');
  const rows = [
    [at('2026-12-14T09:30:00+08:00'), 1e6, 0, 0, 0, [], 'deepseek-flash', 'a', ''],
    [at('2026-12-14T10:30:00+08:00'), 1e6, 0, 0, 0, [], 'gpt-6.1-sol', 'b', '']
  ];
  const prices = usage.convertPrices(usage.defaultPrices(), 'CNY', 6.6956);
  const result = usage.aggregate({ records: rows, strategies: [] }, 'today', now, null, prices);
  // deepseek 高峰 2 元 + gpt 折算 2 × 6.6956 = 13.3912 元。
  assert.equal(Object.keys(result.cost).length, 1);
  assert.equal(result.cost.CNY, 2 + 2 * 6.6956);
  assert.equal(usage.formatMoneySum(result.cost), '¥15.39');
});
