import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const usage = require('../../tools/viewer/js/usage.js');

const at = (iso) => Date.parse(iso);

function rows(list) {
  return list.map(([iso, session]) => [at(iso), 100, 50, 0, 0, [], 'deepseek-v4.1-flash', session, '']);
}

test('最近 7 天的指标只取窗口内的记录', () => {
  const now = new Date('2026-12-13T16:00:00+08:00');
  const records = rows([
    ['2026-12-01T10:00:00+08:00', 'old'],
    ['2026-12-07T10:52:00+08:00', 'a'],
    ['2026-12-10T09:00:00+08:00', 'b'],
    ['2026-12-13T15:30:00+08:00', 'a'],
  ]);
  const result = usage.aggregate({ records, strategies: [] }, 'last7', now, null, []);

  assert.equal(result.requests, 3);
  assert.equal(result.sessionCount, 2);
  // 最早/最晚按钟表时刻取值：窗口内 09:00（12-10）早于 10:52（12-07）。
  assert.equal(result.firstAt, at('2026-12-10T09:00:00+08:00'));
  assert.equal(result.lastAt, at('2026-12-13T15:30:00+08:00'));
  assert.equal(new Date(result.from).getHours(), 0);
  assert.equal(new Date(result.from).getDate(), 7);
});

test('全部区间从最早一条记录开始，覆盖所有会话', () => {
  const now = new Date('2026-12-13T16:00:00+08:00');
  const records = rows([
    ['2026-10-28T18:19:00+08:00', 'old'],
    ['2026-12-07T10:52:00+08:00', 'a'],
    ['2026-12-13T15:30:00+08:00', 'b'],
  ]);
  const bounds = usage.boundsFor('all', now, records);
  assert.equal(bounds.from, at('2026-10-28T18:19:00+08:00'));

  const result = usage.aggregate({ records, strategies: [] }, 'all', now, null, []);
  assert.equal(result.requests, 3);
  assert.equal(result.sessionCount, 3);
  // 最早时刻是 12-07 的 10:52，不是最早一条记录（10-28 的 18:19）。
  assert.equal(result.firstAt, at('2026-12-07T10:52:00+08:00'));
  // 最晚钟表时刻是 10-28 的 18:19（18:19 > 15:30），不看日期先后。
  assert.equal(result.lastAt, at('2026-10-28T18:19:00+08:00'));
});

test('跨天窗口的最早/最晚取钟表时刻，不取首末请求', () => {
  const now = new Date('2026-12-13T16:00:00+08:00');
  const records = rows([
    ['2026-12-08T22:10:00+08:00', 'a'],
    ['2026-12-09T08:30:00+08:00', 'b'],
    ['2026-12-11T11:00:00+08:00', 'c']
  ]);
  const result = usage.aggregate({ records, strategies: [] }, 'last7', now, null, []);
  // 最早开始 = 任意一天最早的 08:30（12-09）；最晚结束 = 22:10（12-08）。
  assert.equal(result.firstAt, at('2026-12-09T08:30:00+08:00'));
  assert.equal(result.lastAt, at('2026-12-08T22:10:00+08:00'));
});

test('全部区间按自然日分桶，最后一天截止到当前时刻', () => {
  const now = new Date('2026-12-13T16:00:00+08:00');
  const records = rows([
    ['2026-12-10T23:00:00+08:00', 'a'],
    ['2026-12-13T15:30:00+08:00', 'b'],
  ]);
  const bounds = usage.boundsFor('all', now, records);
  const buckets = usage.bucketsFor('all', bounds, now);

  assert.equal(buckets.length, 4);
  assert.equal(buckets[0].from, at('2026-12-10T00:00:00+08:00'));
  assert.equal(buckets[buckets.length - 1].to, bounds.to);

  const totals = usage.bucketTotals(records, buckets);
  assert.deepEqual(totals.map((item) => item.requests), [1, 0, 0, 1]);
});

test('全部区间在没有记录时退化为今天', () => {
  const now = new Date('2026-12-13T16:00:00+08:00');
  const bounds = usage.boundsFor('all', now, []);
  assert.equal(bounds.from, new Date('2026-12-13T00:00:00+08:00').getTime());
  assert.equal(usage.bucketsFor('all', bounds, now).length, 1);
});
