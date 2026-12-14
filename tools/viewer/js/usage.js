/* 用量视图：从统一 Node 服务实时读取用量归档，并按本地自然日切换统计维度。
   - 数据源：GET api/usage（tools/viewer/server.mjs 每次请求都重新读取 JSONL 归档）
   - 每 15 秒静默刷新；视图不可见或页面隐藏时暂停，重新可见时立即刷新
   输入含缓存、输出含 reasoning 的口径已在服务端归一，这里只做窗口聚合与渲染。 */

(function (global) {
  'use strict';

  var REFRESH_MS = 15000;

  // Canonical rows mirrored from server.mjs. Older snapshots only list the
  // first three strategies; append the missing rows so a stale snapshot still
  // renders the new strategies at zero instead of hiding them.
  var DEFAULT_STRATEGIES = [
    { key: 'deduplication', label: 'Deduplication' },
    { key: 'error_purge', label: 'Error Purge' },
    { key: 'supersede_writes', label: 'Supersede Writes' },
    { key: 'tool_descriptions', label: 'Tool Descriptions' },
    { key: 'compact_read', label: 'Compact Read' },
    { key: 'line_range_edit', label: 'Line Range Edit' }
  ];

  /* Prompt region each strategy's removals live in. Mirrors server.mjs so a
     stale snapshot without `scope` still groups correctly. */
  var SCOPE_OF = {
    deduplication: 'messages',
    error_purge: 'messages',
    supersede_writes: 'messages',
    tool_descriptions: 'tool_schema',
    compact_read: 'tool_result',
    line_range_edit: 'model_output'
  };

  /* Scopes are grouped, never summed into one share: `tool_schema` is a
     constant discount re-applied to every request, the rest are events. */
  var SCOPE_GROUPS = {
    tool_schema: 'prefix'
  };

  /* Relative price of a cache-read input token (未缓存输入 = 1). Used only for
     the optional bill-weighted estimate; the token counts stay unweighted. */
  var CACHE_READ_RATIO = 0.1;

  function groupOf(strategy) {
    var scope = (strategy && strategy.scope) || SCOPE_OF[strategy && strategy.key] || 'messages';
    return SCOPE_GROUPS[scope] === 'prefix' ? 'prefix' : 'event';
  }

  /* Discount `removed` by the measured cache-read share: a saving taken out of
     the cached prefix is billed at the cache-read price, not the full price.
     This is an approximation — it assumes the removed tokens sit in the same
     cached/uncached proportion as the whole request. */
  function billWeighted(result) {
    if (!result || !(result.input > 0) || !(result.removed > 0)) return 0;
    var ratio = Math.min(1, Math.max(0, (result.cached || 0) / result.input));
    return result.removed * ((1 - ratio) + ratio * CACHE_READ_RATIO);
  }

  // 策略标题后的简短中文说明；只用于展示，不参与聚合。
  var STRATEGY_NOTES = {
    deduplication: '重复只读结果去重',
    error_purge: '过期工具错误裁剪',
    supersede_writes: '写操作上下文覆盖',
    tool_descriptions: '内置工具描述压缩',
    compact_read: 'read 输出压缩',
    line_range_edit: 'edit 行区间展开'
  };

  // 固定颜色与稳定排序的兜底顺序；展示顺序另按贡献度动态排序。
  var STRATEGY_ORDER = {};
  DEFAULT_STRATEGIES.forEach(function (item, index) {
    STRATEGY_ORDER[item.key] = index;
  });

  function sortStrategies(strategies) {
    return (Array.isArray(strategies) ? strategies.slice() : []).sort(function (left, right) {
      var byTokens = (right.tokens || 0) - (left.tokens || 0);
      if (byTokens !== 0) return byTokens;
      var byItems = (right.removedItems || 0) - (left.removedItems || 0);
      if (byItems !== 0) return byItems;
      var leftOrder = STRATEGY_ORDER[left.key];
      var rightOrder = STRATEGY_ORDER[right.key];
      return (leftOrder === undefined ? 99 : leftOrder) -
        (rightOrder === undefined ? 99 : rightOrder);
    });
  }

  function resolveStrategies(dataStrategies) {
    var list = Array.isArray(dataStrategies) ? dataStrategies.slice() : [];
    DEFAULT_STRATEGIES.forEach(function (item) {
      var exists = list.some(function (candidate) {
        return candidate && candidate.key === item.key;
      });
      if (!exists) list.push({ key: item.key, label: item.label });
    });
    list.forEach(function (item) {
      if (item && (typeof item.scope !== 'string' || item.scope.length === 0)) {
        item.scope = SCOPE_OF[item.key] || 'messages';
      }
    });
    return list;
  }

  /* ---------------------------------------------------------------- 模型价格
     花费是本地估算：单价存在浏览器，不写回用量归档。记录里只有模型名和请求
     时间，所以价格簿按「模型名包含匹配」结算，多个别名用逗号分隔。

     价目分两种形态：分时价（peak / offPeak，DeepSeek 这类按时段定价）和
     统一价（flat，绝大多数厂商只给一档）。币种按厂商报价，国内模型人民币、
     OpenAI / Anthropic 美元，混合时按币种分别汇总，不做汇率折算。 */

  var PRICE_STORAGE_KEY = 'vibe.viewer.modelPrices.v2';
  // 更早的查看器用过不带版本号的键，按顺序读，先命中先用。
  var LEGACY_PRICE_KEYS = ['vibe.viewer.modelPrices.v1', 'vibe.viewer.modelPrices'];
  var BEIJING_OFFSET_MS = 8 * 3600 * 1000;

  /* DeepSeek 计费口径（2026 官方价目卡）：北京时间周一至周五（不含法定
     节假日）9:00-12:00、14:00-18:00 为高峰，其余时间（含周末、节假日全天）
     为低谷，低谷价为高峰价的一半。节假日按 2026 年国务院安排，跨年后需按
     新一年的安排补充。 */
  var PEAK_WINDOWS = [[9, 12], [14, 18]];
  var CN_HOLIDAYS = {
    '2026-01-01': 1, '2026-01-02': 1, '2026-01-03': 1,
    '2026-02-15': 1, '2026-02-16': 1, '2026-02-17': 1, '2026-02-18': 1,
    '2026-02-19': 1, '2026-02-20': 1, '2026-02-21': 1, '2026-02-22': 1,
    '2026-02-23': 1,
    '2026-04-04': 1, '2026-04-05': 1, '2026-04-06': 1,
    '2026-05-01': 1, '2026-05-02': 1, '2026-05-03': 1, '2026-05-04': 1,
    '2026-05-05': 1,
    '2026-06-19': 1, '2026-06-20': 1, '2026-06-21': 1,
    '2026-09-25': 1, '2026-09-26': 1, '2026-09-27': 1,
    '2026-10-01': 1, '2026-10-02': 1, '2026-10-03': 1, '2026-10-04': 1,
    '2026-10-05': 1, '2026-10-06': 1, '2026-10-07': 1
  };

  /* 默认价目取自各厂商官方价目卡（2026-12 抓取），顺序为
     输入未命中 / 缓存命中 / 输出，单位为每百万 token：
     - DeepSeek https://api-docs.deepseek.com/zh-cn/quick_start/pricing
       分时价：高峰 2 / 0.04 / 8，空闲 1 / 0.02 / 4；`deepseek-flash` 即
       DeepSeek-V4.1-Flash，旧名 deepseek-v4-flash 同价。
     - 智谱 GLM https://docs.bigmodel.cn/cn/guide/start/pricing
       统一价：GLM-5.3 / GLM-5.2 为 8 / 2 / 28，GLM-5.3-Flash 为 0.8 / 0.23 / 2.8。
     - OpenAI https://openai.com/index/introducing-gpt-6-1-sol/
       统一价（美元）：gpt-6.1-sol 为 2 / 0.10 / 10。
     - Anthropic https://www.anthropic.com/pricing
       统一价（美元）：Claude Fable 5.2 为 8 / 0.20 / 40。
     精确的子型号（glm-5.3-flash）排在基础型号之前，包含匹配才不会串价。 */
  var DEFAULT_PRICES = [
    {
      id: 'deepseek-v4.1-flash',
      match: 'deepseek-v4.1-flash, deepseek-flash, deepseek-v4-flash',
      currency: 'CNY',
      peak: { input: 2, cacheRead: 0.04, output: 8 },
      offPeak: { input: 1, cacheRead: 0.02, output: 4 }
    },
    {
      id: 'glm-5.3-flash',
      match: 'glm-5.3-flash',
      currency: 'CNY',
      flat: { input: 0.8, cacheRead: 0.23, output: 2.8 }
    },
    {
      id: 'glm-5.3',
      match: 'glm-5.3',
      currency: 'CNY',
      flat: { input: 8, cacheRead: 2, output: 28 }
    },
    {
      id: 'glm-5.2',
      match: 'glm-5.2',
      currency: 'CNY',
      flat: { input: 8, cacheRead: 2, output: 28 }
    },
    {
      id: 'gpt-6.1-sol',
      match: 'gpt-6.1-sol',
      currency: 'USD',
      flat: { input: 2, cacheRead: 0.1, output: 10 }
    },
    {
      id: 'claude-fable-5.2',
      match: 'claude-fable-5.2, claude fable 5.2',
      currency: 'USD',
      flat: { input: 8, cacheRead: 0.2, output: 40 }
    }
  ];

  var CURRENCY_SYMBOLS = { CNY: '¥', USD: '$' };

  /* 美元兑人民币汇率默认值：exchangerate-api.com 2026-12-13 快照
     （1 USD = 6.6956 CNY）。价格抽屉里可以按当日汇率调整。 */
  var DEFAULT_USD_CNY = 6.6956;
  var CURRENCY_STORAGE_KEY = 'vibe.viewer.displayCurrency';
  var RATE_STORAGE_KEY = 'vibe.viewer.usdCnyRate';

  /* 模型名归一：忽略大小写、连字符、点和空格，`v4.1-flash` 与 `v41flash`
     视为同一个键，避免同一个模型因为命名风格不同而漏定价。 */
  function normalizeModel(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '');
  }

  function rateNumber(value) {
    return Number(value) || 0;
  }

  function normalizeRate(value) {
    var rate = value || {};
    return {
      input: rateNumber(rate.input),
      cacheRead: rateNumber(rate.cacheRead),
      output: rateNumber(rate.output)
    };
  }

  function halfRate(rate) {
    return {
      input: rate.input / 2,
      cacheRead: rate.cacheRead / 2,
      output: rate.output / 2
    };
  }

  function clonePrice(entry) {
    var source = entry || {};
    var price = {
      id: source.id || source.match || '',
      match: source.match || '',
      currency: source.currency === 'USD' ? 'USD' : 'CNY'
    };
    if (source.flat) {
      price.flat = normalizeRate(source.flat);
      return price;
    }
    if (source.peak || source.offPeak) {
      price.peak = normalizeRate(source.peak);
      price.offPeak = source.offPeak ? normalizeRate(source.offPeak) : halfRate(price.peak);
      return price;
    }
    // 更早的价格簿把单一价放在顶层：按 DeepSeek 口径视为高峰价，低谷取半价。
    price.peak = normalizeRate(source);
    price.offPeak = halfRate(price.peak);
    return price;
  }

  /* 计价形态：统一价（flat）或分时价（peak / offPeak）。 */
  function priceMode(entry) {
    return entry && entry.flat ? 'flat' : 'tiered';
  }

  function currencyOf(price) {
    return price && price.currency === 'USD' ? 'USD' : 'CNY';
  }

  function addMoney(sum, currency, amount) {
    sum[currency] = (sum[currency] || 0) + amount;
  }

  function hasMoney(sum) {
    return Object.keys(sum || {}).some(function (currency) {
      return sum[currency] > 0;
    });
  }

  function scaleRate(rate, factor) {
    return {
      input: rate.input * factor,
      cacheRead: rate.cacheRead * factor,
      output: rate.output * factor
    };
  }

  /* 把一条价目折算到目标币种；同币种原样返回，避免无谓的精度抖动。 */
  function convertPrice(entry, target, usdCny) {
    var from = entry.currency === 'USD' ? 'USD' : 'CNY';
    var price;
    var factor;
    if (from === target) return entry;
    factor = target === 'CNY' ? usdCny : 1 / usdCny;
    price = { id: entry.id, match: entry.match, currency: target };
    if (entry.flat) {
      price.flat = scaleRate(entry.flat, factor);
    } else {
      price.peak = scaleRate(entry.peak, factor);
      price.offPeak = scaleRate(entry.offPeak, factor);
    }
    return price;
  }

  function convertPrices(prices, target, usdCny) {
    var rate = isFinite(usdCny) && usdCny > 0 ? usdCny : DEFAULT_USD_CNY;
    return (Array.isArray(prices) ? prices : []).map(function (entry) {
      return convertPrice(entry, target === 'USD' ? 'USD' : 'CNY', rate);
    });
  }

  function defaultPrices() {
    return DEFAULT_PRICES.map(clonePrice);
  }

  /* 读回来的脏数据（负价 / 缺字段 / 空别名）一律修正或丢弃，页面不因
     localStorage 里的旧结构崩掉。 */
  function sanitizePrices(list) {
    if (!Array.isArray(list)) return [];
    var cleaned = [];
    list.forEach(function (entry, index) {
      var price;
      if (!entry || typeof entry !== 'object') return;
      price = clonePrice(entry);
      if (!price.match.trim()) return;
      ['flat', 'peak', 'offPeak'].forEach(function (tier) {
        if (!price[tier]) return;
        price[tier].input = Math.max(0, price[tier].input);
        price[tier].cacheRead = Math.max(0, price[tier].cacheRead);
        price[tier].output = Math.max(0, price[tier].output);
      });
      if (!price.id) price.id = 'price-' + index;
      cleaned.push(price);
    });
    return cleaned;
  }

  function readStoredPrices(key) {
    var raw = global.localStorage ? global.localStorage.getItem(key) : null;
    var parsed;
    if (!raw) return null;
    parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  }

  /* 旧的价格簿只有 DeepSeek 一条：载入后把缺失的内置官方价目补进来，
     用户自己改过的条目保持原样。 */
  function withMissingDefaults(prices) {
    var list = prices.slice();
    defaultPrices().forEach(function (entry) {
      var covered = list.some(function (candidate) {
        return candidate.id === entry.id ||
          normalizeModel(candidate.match) === normalizeModel(entry.match);
      });
      if (!covered) list.push(entry);
    });
    return list;
  }

  function loadPrices() {
    var stored;
    var legacy;
    var index;
    var merged;
    try {
      stored = readStoredPrices(PRICE_STORAGE_KEY);
      if (stored) {
        // 合并后立刻落盘，用户之后删除某条内置价目才不会被再次补回。
        merged = withMissingDefaults(sanitizePrices(stored));
        savePrices(merged);
        return merged;
      }
      for (index = 0; index < LEGACY_PRICE_KEYS.length; index += 1) {
        // 旧键只有单档价格，读入后由 clonePrice 折算低谷价。
        legacy = readStoredPrices(LEGACY_PRICE_KEYS[index]);
        if (legacy) {
          merged = withMissingDefaults(sanitizePrices(legacy));
          savePrices(merged);
          return merged;
        }
      }
    } catch (error) {
      // 隐私模式或手工改坏的 JSON：退回默认价目。
    }
    return defaultPrices();
  }

  function savePrices(prices) {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(PRICE_STORAGE_KEY, JSON.stringify(prices));
      }
    } catch (error) {
      // 写不进去就只在本次会话生效，不阻断页面。
    }
  }

  /* 计算币种与汇率也只存在本机：币种默认人民币，汇率默认取
     exchangerate-api.com 的快照值，用户改过就优先用改过的。 */
  function loadDisplayCurrency() {
    var raw;
    try {
      raw = global.localStorage ? global.localStorage.getItem(CURRENCY_STORAGE_KEY) : null;
    } catch (error) {
      raw = null;
    }
    return raw === 'USD' ? 'USD' : 'CNY';
  }

  function loadFxRate() {
    var value;
    try {
      value = Number(
        global.localStorage ? global.localStorage.getItem(RATE_STORAGE_KEY) : null
      );
    } catch (error) {
      value = NaN;
    }
    return isFinite(value) && value > 0 ? value : DEFAULT_USD_CNY;
  }

  function saveCurrencyPreference(currency, fxRate) {
    try {
      if (!global.localStorage) return;
      global.localStorage.setItem(CURRENCY_STORAGE_KEY, currency);
      global.localStorage.setItem(RATE_STORAGE_KEY, String(fxRate));
    } catch (error) {
      // 隐私模式下只在本次会话生效。
    }
  }

  function priceFor(model, prices) {
    var key = normalizeModel(model);
    var list = Array.isArray(prices) ? prices : [];
    var index;
    var slot;
    var patterns;
    var p;
    var pattern;
    if (!key) return null;
    for (index = 0; index < list.length; index += 1) {
      slot = list[index] || {};
      patterns = String(slot.match || '').split(',');
      for (p = 0; p < patterns.length; p += 1) {
        pattern = normalizeModel(patterns[p]);
        if (pattern && key.indexOf(pattern) !== -1) return slot;
      }
    }
    return null;
  }

  function beijingDayKey(date) {
    var month = date.getUTCMonth() + 1;
    var day = date.getUTCDate();
    return date.getUTCFullYear() + '-' +
      (month < 10 ? '0' + month : month) + '-' +
      (day < 10 ? '0' + day : day);
  }

  /* 请求时间是否落在高峰：一律按北京时间判断，不受浏览器本地时区影响。 */
  function isPeakTime(ms) {
    var at;
    var hour;
    if (!isFinite(ms)) return false;
    at = new Date(Number(ms) + BEIJING_OFFSET_MS);
    if (at.getUTCDay() === 0 || at.getUTCDay() === 6) return false;
    if (CN_HOLIDAYS[beijingDayKey(at)]) return false;
    hour = at.getUTCHours();
    return PEAK_WINDOWS.some(function (window) {
      return hour >= window[0] && hour < window[1];
    });
  }

  /* 输入含缓存：缓存命中部分按 cacheRead 计价，其余按 input 计价；分时价按
     请求时间取档，统一价不分时段。`peak` 可由调用方预先算好，避免重复判断。 */
  function recordCost(row, price, peak) {
    var tier;
    var rate;
    var input;
    var cached;
    var uncached;
    var output;
    if (!price || !row) return 0;
    tier = peak === undefined ? isPeakTime(row[0]) : !!peak;
    rate = price.flat || (tier ? price.peak : price.offPeak);
    if (!rate) return 0;
    input = row[1] || 0;
    cached = Math.min(row[3] || 0, input);
    uncached = Math.max(0, input - cached);
    output = row[2] || 0;
    return (
      (uncached * rate.input + cached * rate.cacheRead + output * rate.output) / 1e6
    );
  }

  function boundsFor(mode, now, records) {
    var year = now.getFullYear();
    var month = now.getMonth();
    var date = now.getDate();
    var todayStart = new Date(year, month, date).getTime();
    var earliest = 0;

    if (mode === 'yesterday') {
      return { from: new Date(year, month, date - 1).getTime(), to: todayStart };
    }
    if (mode === 'today') {
      return { from: todayStart, to: now.getTime() + 1 };
    }
    if (mode === 'all') {
      // 「全部」= 归档里最早一条记录到此刻，没有记录时退化为今天。
      (Array.isArray(records) ? records : []).forEach(function (row) {
        if (row && Number.isFinite(row[0]) && (!earliest || row[0] < earliest)) {
          earliest = row[0];
        }
      });
      return { from: earliest || todayStart, to: now.getTime() + 1 };
    }
    return { from: new Date(year, month, date - 6).getTime(), to: now.getTime() + 1 };
  }

  /* Equal-length window immediately before `bounds`, used by the compare
     toggle. Same local-day arithmetic as boundsFor, so DST stays consistent. */
  function previousBounds(bounds) {
    var length = bounds.to - bounds.from;
    return { from: bounds.from - length, to: bounds.from };
  }

  /* Time buckets for the trend chart: 24 hours for a single day, one bucket
     per local day for the 7-day and all-record windows. */
  function bucketsFor(mode, bounds, now) {
    var buckets = [];
    var day;
    var start;
    var end;
    var base;
    var hour;
    var hourStart;
    var hourEnd;
    if (mode === 'last7') {
      for (day = 0; day < 7; day += 1) {
        start = new Date(bounds.from);
        start.setDate(start.getDate() + day);
        end = new Date(start);
        end.setDate(end.getDate() + 1);
        buckets.push({
          from: start.getTime(),
          to: end.getTime(),
          label: (start.getMonth() + 1) + '-' + pad(start.getDate())
        });
      }
      return buckets;
    }
    if (mode === 'all') {
      // 全部记录跨天时按自然日分桶；上限防止异常时间戳把图表撑爆。
      start = new Date(bounds.from);
      start.setHours(0, 0, 0, 0);
      while (start.getTime() < bounds.to && buckets.length < 5000) {
        end = new Date(start);
        end.setDate(end.getDate() + 1);
        buckets.push({
          from: start.getTime(),
          to: Math.min(end.getTime(), bounds.to),
          label: (start.getMonth() + 1) + '-' + pad(start.getDate())
        });
        start = end;
      }
      return buckets;
    }
    base = new Date(bounds.from);
    base.setHours(0, 0, 0, 0);
    for (hour = 0; hour < 24; hour += 1) {
      hourStart = new Date(base);
      hourStart.setHours(hour, 0, 0, 0);
      hourEnd = new Date(base);
      hourEnd.setHours(hour + 1, 0, 0, 0);
      buckets.push({
        from: hourStart.getTime(),
        to: hourEnd.getTime(),
        label: pad(hour) + ':00'
      });
    }
    return buckets;
  }

  function aggregate(data, mode, now, boundsOverride, prices) {
    var bounds = boundsOverride || boundsFor(mode, now, data && data.records);
    var strategies = resolveStrategies(data.strategies);
    var book = Array.isArray(prices) ? prices : [];
    // One price lookup per distinct model name, not per record.
    var priceCache = {};
    var result = {
      from: bounds.from,
      to: bounds.to,
      requests: 0,
      input: 0,
      output: 0,
      cached: 0,
      removed: 0,
      // 对话次数 = 独立 session 数；最早/最晚按「钟表时刻」取值：
      // 跨天窗口里比较每条请求的时分秒，最早开始 = 窗口内任意一天最早
      // 出现的时刻，最晚结束同理，不再取第一条/最后一条请求的时间戳。
      sessions: {},
      sessionCount: 0,
      firstAt: 0,
      firstTod: -1,
      lastAt: 0,
      lastTod: -1,
      // 花费按币种分别累计（国内厂商人民币、OpenAI / Anthropic 美元），
      // 不做汇率折算；分时模型再单独记高峰 / 低谷，统一价模型记入 flatCost。
      cost: {},
      peakCost: {},
      offPeakCost: {},
      flatCost: {},
      // 各档的未命中 / 缓存命中 / 输出 token，仅用于花费口径提示。
      peakUncached: 0,
      peakCached: 0,
      peakOutput: 0,
      offPeakUncached: 0,
      offPeakCached: 0,
      offPeakOutput: 0,
      unpricedRequests: 0,
      unpricedModels: {},
      // Per-scope subtotals: a schema-side saving is not comparable to a
      // message-side one, so the card never charts them as one share.
      scopes: { messages: 0, tool_schema: 0, tool_result: 0, model_output: 0 },
      strategies: strategies.map(function (strategy) {
        return {
          key: strategy.key,
          label: strategy.label,
          scope: strategy.scope || SCOPE_OF[strategy.key] || 'messages',
          tokens: 0,
          removedItems: 0,
          scanned: 0,
          candidates: 0,
          eligible: 0,
          marked: 0,
          requests: 0
        };
      }),
      rows: []
    };

    (data.records || []).forEach(function (record) {
      var timestamp = record[0];
      var model;
      var price;
      var session;
      var peak;
      var cost;
      var currency;
      var clock;
      var tod;
      var input;
      var cached;
      var uncached;
      if (timestamp < bounds.from || timestamp >= bounds.to) return;

      result.rows.push(record);
      result.requests += 1;
      result.input += record[1] || 0;
      result.output += record[2] || 0;
      result.cached += record[3] || 0;
      result.removed += record[4] || 0;

      peak = isPeakTime(timestamp);
      input = record[1] || 0;
      cached = Math.min(record[3] || 0, input);
      uncached = Math.max(0, input - cached);
      if (peak) {
        result.peakUncached += uncached;
        result.peakCached += cached;
        result.peakOutput += record[2] || 0;
      } else {
        result.offPeakUncached += uncached;
        result.offPeakCached += cached;
        result.offPeakOutput += record[2] || 0;
      }

      model = typeof record[6] === 'string' ? record[6] : '';
      if (!(model in priceCache)) priceCache[model] = priceFor(model, book);
      price = priceCache[model];
      if (price) {
        cost = recordCost(record, price, peak);
        currency = currencyOf(price);
        addMoney(result.cost, currency, cost);
        if (price.flat) addMoney(result.flatCost, currency, cost);
        else if (peak) addMoney(result.peakCost, currency, cost);
        else addMoney(result.offPeakCost, currency, cost);
      } else {
        result.unpricedRequests += 1;
        result.unpricedModels[model || '未知模型'] =
          (result.unpricedModels[model || '未知模型'] || 0) + 1;
      }

      session = typeof record[7] === 'string' ? record[7] : '';
      result.sessions[session] = true;
      clock = new Date(timestamp);
      tod = clock.getHours() * 3600 + clock.getMinutes() * 60 + clock.getSeconds();
      if (result.firstTod < 0 || tod < result.firstTod) {
        result.firstAt = timestamp;
        result.firstTod = tod;
      }
      if (result.lastTod < 0 || tod > result.lastTod) {
        result.lastAt = timestamp;
        result.lastTod = tod;
      }

      result.strategies.forEach(function (strategy, index) {
        var row = record[5] && record[5][index];
        if (!row) return;
        strategy.requests += 1;
        strategy.tokens += row[0] || 0;
        strategy.scanned += row[1] || 0;
        strategy.candidates += row[2] || 0;
        strategy.removedItems += row[3] || 0;
        // Older snapshots only have four columns: eligible/marked fall back to
        // the candidate/removed values so the card never invents numbers.
        strategy.eligible += row.length >= 6 ? row[4] || 0 : row[2] || 0;
        strategy.marked += row.length >= 6 ? row[5] || 0 : row[3] || 0;
        result.scopes[strategy.scope] = (result.scopes[strategy.scope] || 0) + (row[0] || 0);
      });
    });

    result.sessionCount = Object.keys(result.sessions).length;
    return result;
  }

  /* One compact row: [at, input, output, cached, removed, strategyRows,
     model, session_id, project]. Older snapshots only carry the first six. */
  function rowField(row, index) {
    return row && typeof row[index] === 'string' ? row[index] : '';
  }

  function shortSession(value) {
    if (!value) return '';
    return value.length > 14 ? value.slice(0, 12) + '…' : value;
  }

  function projectName(value) {
    var parts;
    if (!value) return '';
    parts = String(value).replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || value;
  }

  /* Group compact rows by model / session / project. The project label comes
     from the injection archive via the server; rows without one are kept as an
     explicit "未关联项目" bucket instead of being dropped. */
  function dimensionRows(rows, dimension, prices) {
    var groups = {};
    var order = [];
    var book = Array.isArray(prices) ? prices : [];
    var priceCache = {};
    (rows || []).forEach(function (row) {
      var key = dimension === 'model'
        ? (rowField(row, 6) || '未知模型')
        : dimension === 'session'
          ? (rowField(row, 7) || '未知会话')
          : (rowField(row, 8) || '未关联项目');
      var model = rowField(row, 6);
      var price;
      var peak = isPeakTime(row[0]);
      var group = groups[key];
      if (!group) {
        group = {
          key: key,
          requests: 0,
          input: 0,
          output: 0,
          cached: 0,
          removed: 0,
          cost: {},
          unpriced: 0,
          sessionId: ''
        };
        groups[key] = group;
        order.push(key);
      }
      group.requests += 1;
      group.input += row[1] || 0;
      group.output += row[2] || 0;
      group.cached += row[3] || 0;
      group.removed += row[4] || 0;
      if (!(model in priceCache)) priceCache[model] = priceFor(model, book);
      price = priceCache[model];
      if (price) addMoney(group.cost, currencyOf(price), recordCost(row, price, peak));
      else group.unpriced += 1;
      if (!group.sessionId && rowField(row, 7)) group.sessionId = row[7];
    });
    return order
      .map(function (key) {
        return groups[key];
      })
      .sort(function (left, right) {
        return right.input - left.input;
      });
  }

  /* Sum rows into fixed time buckets for the trend chart. */
  function bucketTotals(rows, buckets) {
    var totals = buckets.map(function (bucket) {
      return {
        from: bucket.from,
        to: bucket.to,
        label: bucket.label,
        requests: 0,
        input: 0,
        output: 0
      };
    });
    var index;
    (rows || []).forEach(function (row) {
      var at = row[0];
      for (index = 0; index < totals.length; index += 1) {
        if (at >= totals[index].from && at < totals[index].to) {
          totals[index].requests += 1;
          totals[index].input += row[1] || 0;
          totals[index].output += row[2] || 0;
          return;
        }
      }
    });
    return totals;
  }

  /* Compare a metric with the previous window. `betterWhen` decides whether an
     increase reads as an improvement, so a rising cache-hit rate is not shown
     in the same red as a rising token count. */
  function deltaFor(current, previous, betterWhen, kind) {
    var change;
    var tone;
    if (previous === null || previous === undefined || !isFinite(previous)) return null;
    if (kind === 'pp') {
      change = (current - previous) * 100;
      if (!isFinite(change)) return null;
      tone = Math.abs(change) < 0.05 ? 'flat' : (change > 0 ? 'up' : 'down');
      return {
        text: tone === 'flat' ? '持平' : (change > 0 ? '+' : '') + change.toFixed(1) + ' pp',
        tone: tone === 'flat' ? 'flat' : (tone === 'up') === (betterWhen === 'higher') ? 'good' : 'bad'
      };
    }
    if (!(previous > 0)) return null;
    change = (current - previous) / previous;
    if (!isFinite(change)) return null;
    if (Math.abs(change) < 0.005) return { text: '持平', tone: 'flat' };
    return {
      text: (change > 0 ? '+' : '') + (change * 100).toFixed(1) + '%',
      tone: (change > 0) === (betterWhen === 'higher') ? 'good' : 'bad'
    };
  }

  function compactNumber(value, digits) {
    return value.toFixed(digits).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
  }

  function formatCompact(value) {
    var thousands;
    if (!isFinite(value)) return '—';
    if (value <= 0) return '0';
    if (value >= 1e9) return compactNumber(value / 1e9, 2) + 'B';
    if (value >= 1e6) return compactNumber(value / 1e6, 2) + 'M';
    if (value >= 1e3) {
      thousands = value / 1e3;
      // Keep one decimal below 10K so 1.2K and 12K both read naturally.
      return (thousands >= 10 ? String(Math.round(thousands)) : compactNumber(thousands, 1)) + 'K';
    }
    return String(Math.round(value));
  }

  function formatPercent(ratio) {
    var text = (ratio * 100).toFixed(1);
    return text.replace(/\.0$/, '') + '%';
  }

  function formatAverage(total, count) {
    if (!count) return '0';
    var average = total / count;
    if (average >= 100) return String(Math.round(average));
    return average.toFixed(1).replace(/\.0$/, '');
  }

  function pad(value) {
    return value < 10 ? '0' + value : String(value);
  }

  function formatTime(ms) {
    var date = new Date(ms);
    return (
      date.getMonth() + 1 + '-' + pad(date.getDate()) + ' ' +
      pad(date.getHours()) + ':' + pad(date.getMinutes())
    );
  }

  function formatClock(ms) {
    var date = ms instanceof Date ? ms : new Date(ms);
    return (
      pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    );
  }

  /* 花费金额：分位以下保留三位，避免小额区间的 ¥0.00 抹掉真实用量。 */
  /* 金额按币种带符号展示；混合币种由 formatMoneySum 分别列出。 */
  function formatMoney(value, currency) {
    var symbol = CURRENCY_SYMBOLS[currency] || CURRENCY_SYMBOLS.CNY;
    if (!isFinite(value) || value < 0) return '—';
    if (value === 0) return symbol + '0';
    if (value >= 1000) return symbol + Math.round(value).toLocaleString('en-US');
    if (value >= 1) return symbol + value.toFixed(2);
    return symbol + value.toFixed(3);
  }

  /* 一个区间的花费可能是多币种：按固定顺序列出，绝不跨币种相加。 */
  function formatMoneySum(sum) {
    var keys = ['CNY', 'USD'].filter(function (currency) {
      return sum && typeof sum[currency] === 'number' && isFinite(sum[currency]);
    });
    if (!keys.length) return '—';
    return keys.map(function (currency) {
      return formatMoney(sum[currency], currency);
    }).join(' + ');
  }

  /* 最早/最晚工作时间的时分显示；跨天窗口另由调用方给出日期前缀。 */
  function formatHour(ms) {
    var date = new Date(ms);
    return pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function formatDateClock(ms) {
    var date = new Date(ms);
    return (
      date.getMonth() + 1 + '-' + pad(date.getDate()) + ' ' +
      pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    );
  }

  /**
   * Read the live payload from the unified server.
   * Never throws; returns a discriminated result so the caller can show a
   * precise notice instead of silently rendering an empty card.
   */
  async function loadData() {
    if (typeof global.fetch !== 'function') return { ok: false, data: null, source: 'none' };
    try {
      const response = await global.fetch('api/usage', {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (response.ok) {
        const payload = await response.json();
        if (payload && Array.isArray(payload.records)) {
          return { ok: true, data: payload, source: 'api' };
        }
      }
    } catch (error) {
      // Server stopped or request aborted.
    }
    return { ok: false, data: null, source: 'none' };
  }

  var api = {
    boundsFor: boundsFor,
    previousBounds: previousBounds,
    bucketsFor: bucketsFor,
    bucketTotals: bucketTotals,
    dimensionRows: dimensionRows,
    rowField: rowField,
    shortSession: shortSession,
    projectName: projectName,
    deltaFor: deltaFor,
    aggregate: aggregate,
    sortStrategies: sortStrategies,
    groupOf: groupOf,
    billWeighted: billWeighted,
    CACHE_READ_RATIO: CACHE_READ_RATIO,
    normalizeModel: normalizeModel,
    isPeakTime: isPeakTime,
    priceFor: priceFor,
    recordCost: recordCost,
    sanitizePrices: sanitizePrices,
    defaultPrices: defaultPrices,
    formatCompact: formatCompact,
    formatPercent: formatPercent,
    formatAverage: formatAverage,
    formatTime: formatTime,
    formatClock: formatClock,
    formatHour: formatHour,
    formatDateClock: formatDateClock,
    formatMoney: formatMoney,
    formatMoneySum: formatMoneySum,
    priceMode: priceMode,
    currencyOf: currencyOf,
    convertPrices: convertPrices,
    loadData: loadData
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof document === 'undefined') return;

  var notice = document.getElementById('notice');
  var caption = document.getElementById('rangeCaption');
  var strategyList = document.getElementById('strategyList');
  var strategyHint = document.getElementById('strategyHint');
  var strategyTotal = document.getElementById('strategyTotal');
  var inputNote = document.getElementById('mInputNote');
  var rateNote = document.getElementById('mRateNote');
  var removedNote = document.getElementById('mRemovedNote');
  var sessionsNote = document.getElementById('mSessionsNote');
  var firstNote = document.getElementById('mFirstNote');
  var lastNote = document.getElementById('mLastNote');
  var costNote = document.getElementById('mCostNote');
  var snapshot = document.getElementById('snapshot');
  var refreshButton = document.getElementById('refreshButton');
  var buttons = Array.prototype.slice.call(document.querySelectorAll('[data-range]'));
  var segmented = document.querySelector('.segmented');
  var thumb = segmented ? segmented.querySelector('.segmented-thumb') : null;
  var metricsEl = document.getElementById('metrics');
  var rhythmEl = document.getElementById('rhythm');
  var trendSvg = document.getElementById('trendSvg');
  var trendTip = document.getElementById('trendTip');
  var trendEmpty = document.getElementById('trendEmpty');
  var trendCaption = document.getElementById('trendCaption');
  var trendFocus = document.getElementById('trendFocus');
  var trendFocusText = document.getElementById('trendFocusText');
  var trendClearButton = document.getElementById('trendClearButton');
  var dimensionTabs = document.getElementById('dimensionTabs');
  var dimensionButtons = dimensionTabs
    ? Array.prototype.slice.call(dimensionTabs.querySelectorAll('[data-dim]'))
    : [];
  var breakdownRows = document.getElementById('breakdownRows');
  var breakdownEmpty = document.getElementById('breakdownEmpty');
  var compareToggle = document.getElementById('compareToggle');
  var healthButton = document.getElementById('healthButton');
  var healthPopover = document.getElementById('healthPopover');
  var priceButton = document.getElementById('priceButton');
  var pricePanel = document.getElementById('pricePanel');
  var priceBackdrop = document.getElementById('priceBackdrop');
  var priceClose = document.getElementById('priceClose');
  var priceRows = document.getElementById('priceRows');
  var priceUnpriced = document.getElementById('priceUnpriced');
  var priceUnpricedChips = document.getElementById('priceUnpricedChips');
  var priceAdd = document.getElementById('priceAdd');
  var priceReset = document.getElementById('priceReset');
  var priceCurrency = document.getElementById('priceCurrency');
  var priceFx = document.getElementById('priceFx');
  var costSettings = document.getElementById('costSettings');

  var SVG_NS = 'http://www.w3.org/2000/svg';

  var state = {
    mode: 'today',
    now: new Date(),
    data: null,
    loadedAt: null,
    loading: false,
    timer: null,
    source: 'none',
    compare: false,
    dimension: 'model',
    // A clicked trend bucket narrows the metrics and breakdown to that slice;
    // the trend chart itself always shows the full window.
    focusBucket: null,
    trendTotals: [],
    renderSignature: null,
    initialLoading: true,
    // 本地价格簿：只在浏览器生效，改动后花费整体重算。
    prices: loadPrices(),
    priceRevision: 0,
    // 计算币种（默认人民币）与美元汇率，改动后花费按新口径重算。
    displayCurrency: loadDisplayCurrency(),
    fxRate: loadFxRate(),
    lastResult: null
  };

  function svgEl(name, attrs) {
    var node = document.createElementNS(SVG_NS, name);
    Object.keys(attrs || {}).forEach(function (key) {
      node.setAttribute(key, attrs[key]);
    });
    return node;
  }

  /* Trend chart: input/output stacked bars per hour (single day) or per day
     (7-day / all-record windows). Clicking a bucket narrows the metrics and
     breakdown to it; the chart itself keeps showing the full window. */
  function renderTrend(totals) {
    var width = 100;
    var height = 40;
    var max = 0;
    var perDay = state.mode === 'last7' || state.mode === 'all';
    var focusFrom = state.focusBucket ? state.focusBucket.from : null;
    var count = totals.length;
    var slot;
    var barWidth;

    if (!trendSvg) return;

    totals.forEach(function (total) {
      max = Math.max(max, total.input + total.output);
    });
    state.trendCount = count;

    trendSvg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    trendSvg.setAttribute('preserveAspectRatio', 'none');
    trendSvg.textContent = '';
    trendSvg.classList.toggle('is-empty', max <= 0);
    if (trendEmpty) trendEmpty.hidden = max > 0;

    // Hairlines as thin rects: preserveAspectRatio="none" would warp strokes.
    [0, 0.5].forEach(function (ratio) {
      trendSvg.appendChild(
        svgEl('rect', {
          x: 0,
          y: height - 1 - ratio * (height - 2),
          width: width,
          height: 0.35,
          class: 'trend-grid'
        })
      );
    });

    slot = count > 0 ? width / count : width;
    barWidth = Math.max(0.4, Math.min(slot * 0.62, 4));

    totals.forEach(function (total, index) {
      var inputH = max > 0 ? (total.input / max) * (height - 3) : 0;
      var outputH = max > 0 ? (total.output / max) * (height - 3) : 0;
      var x = slot * index + (slot - barWidth) / 2;
      var baseY = height - 1;
      var hit;

      if (focusFrom === total.from) {
        trendSvg.appendChild(
          svgEl('rect', {
            x: slot * index,
            y: 0,
            width: slot,
            height: height,
            class: 'trend-focus-band'
          })
        );
      }
      if (total.input > 0) {
        trendSvg.appendChild(
          svgEl('rect', {
            x: x,
            y: baseY - inputH,
            width: barWidth,
            height: Math.max(0.3, inputH),
            class: 'trend-bar trend-bar-input'
          })
        );
      }
      if (total.output > 0) {
        trendSvg.appendChild(
          svgEl('rect', {
            x: x,
            y: baseY - inputH - outputH,
            width: barWidth,
            height: Math.max(0.3, outputH),
            class: 'trend-bar trend-bar-output'
          })
        );
      }

      hit = svgEl('rect', {
        x: slot * index,
        y: 0,
        width: slot,
        height: height,
        class: 'trend-hit'
      });
      hit.setAttribute('data-index', String(index));
      trendSvg.appendChild(hit);
    });
    // Hover/click is delegated on the SVG root (bound once): three listeners
    // per bucket would be torn down and rebuilt on every refresh.
    state.trendTotals = totals;

    trendSvg.setAttribute(
      'aria-label',
      '时间分布：' + count + ' 个时段，' + (max > 0 ? '峰值 ' + formatCompact(max) + ' token' : '无记录')
    );
    if (trendCaption) {
      trendCaption.textContent = max > 0
        ? '峰值 ' + formatCompact(max) + ' token / ' + (perDay ? '日' : '时')
        : '该区间没有记录';
    }
  }

  function showTrendTip(total, index) {
    var count;
    var left;
    var line;
    var detail;
    if (!trendTip) return;
    count = state.trendCount || 1;
    left = ((index + 0.5) / count) * 100;
    trendTip.hidden = false;
    trendTip.textContent = '';
    line = document.createElement('strong');
    line.textContent = total.label + ' · ' + total.requests + ' 次';
    detail = document.createElement('span');
    detail.textContent =
      '输入 ' + formatCompact(total.input) + ' · 输出 ' + formatCompact(total.output);
    trendTip.appendChild(line);
    trendTip.appendChild(detail);
    trendTip.style.left = Math.min(86, Math.max(14, left)) + '%';
  }

  function hideTrendTip() {
    if (trendTip) trendTip.hidden = true;
  }

  /* Resolve the bucket index from a delegated event inside the trend SVG. */
  function trendHitIndex(event) {
    var node = event.target;
    while (node && node !== trendSvg) {
      if (node.nodeType === 1 && node.getAttribute && node.getAttribute('data-index') !== null) {
        return Number(node.getAttribute('data-index'));
      }
      node = node.parentNode;
    }
    return -1;
  }

  function toggleFocusBucket(total) {
    if (state.focusBucket && state.focusBucket.from === total.from) {
      state.focusBucket = null;
    } else {
      state.focusBucket = { from: total.from, to: total.to, label: total.label };
    }
    hideTrendTip();
    render();
  }

  function drillToSession(sessionId) {
    if (!sessionId) return;
    if (global.VibeViewer && typeof global.VibeViewer.navigate === 'function') {
      global.VibeViewer.navigate('timeline');
    }
    if (
      global.PromptInjectionViewer &&
      typeof global.PromptInjectionViewer.selectSession === 'function'
    ) {
      global.PromptInjectionViewer.selectSession(sessionId);
    }
  }

  function numberCell(value, text) {
    var cell = document.createElement('td');
    cell.className = 'num';
    cell.textContent = text;
    if (value > 0) cell.title = Math.round(value).toLocaleString('en-US');
    return cell;
  }

  /* 该行的预估花费；部分请求没有价格时加 * 并在 title 里说明口径。 */
  function costCell(group) {
    var cell = document.createElement('td');
    cell.className = 'num';
    if (!hasMoney(group.cost) && group.unpriced > 0) {
      cell.textContent = '—';
      cell.title = group.unpriced + ' 次请求未配置价格';
      return cell;
    }
    cell.textContent = formatMoneySum(group.cost) + (group.unpriced > 0 ? '*' : '');
    cell.title = '按本地价格设置估算' +
      (group.unpriced > 0 ? '；另有 ' + group.unpriced + ' 次请求未配置价格，未计入' : '');
    return cell;
  }

  function buildBreakdownRow(group, totalInput) {
    var row = document.createElement('tr');
    var nameCell = document.createElement('td');
    var display = group.key;
    var share = totalInput > 0 ? group.input / totalInput : 0;
    var shareCell;
    var bar;
    var fill;
    var text;

    nameCell.className = 'bd-name';
    if (state.dimension === 'session') display = shortSession(group.key);
    if (state.dimension === 'project' && group.key !== '未关联项目') {
      display = projectName(group.key);
    }

    if (state.dimension === 'session' && group.sessionId) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'bd-drill';
      button.textContent = display;
      button.title = '在对话视图中打开 ' + group.sessionId;
      button.addEventListener('click', function () {
        drillToSession(group.sessionId);
      });
      nameCell.appendChild(button);
    } else {
      nameCell.textContent = display;
      nameCell.title = group.key;
    }
    row.appendChild(nameCell);
    row.appendChild(numberCell(group.requests, String(group.requests)));
    row.appendChild(numberCell(group.input, formatCompact(group.input)));
    row.appendChild(numberCell(group.output, formatCompact(group.output)));
    row.appendChild(
      numberCell(group.cached, group.input > 0 ? formatPercent(group.cached / group.input) : '—')
    );
    row.appendChild(numberCell(group.removed, formatCompact(group.removed)));
    row.appendChild(costCell(group));

    shareCell = document.createElement('td');
    shareCell.className = 'num bd-share';
    bar = document.createElement('span');
    bar.className = 'bd-bar';
    fill = document.createElement('i');
    fill.style.width = Math.max(1, Math.min(100, share * 100)) + '%';
    bar.appendChild(fill);
    text = document.createElement('span');
    text.className = 'bd-share-text';
    text.textContent = formatPercent(share);
    shareCell.appendChild(bar);
    shareCell.appendChild(text);
    row.appendChild(shareCell);
    return row;
  }

  /* 计算用的价目：按「计算币种」把外币价目折算过来，配置本身保留原币。 */
  function displayPrices() {
    return convertPrices(state.prices, state.displayCurrency, state.fxRate);
  }

  function renderBreakdown(result) {
    var groups;
    var totalInput;
    var limit;
    var index;
    if (!breakdownRows) return;
    groups = dimensionRows(result.rows, state.dimension, displayPrices());
    breakdownRows.textContent = '';
    if (!groups.length) {
      if (breakdownEmpty) {
        breakdownEmpty.hidden = false;
        breakdownEmpty.textContent = state.dimension === 'project'
          ? '该区间没有记录，或用量归档里没有可关联的项目。'
          : '该区间没有记录。';
      }
      return;
    }
    totalInput = groups.reduce(function (sum, group) {
      return sum + group.input;
    }, 0);
    limit = Math.min(groups.length, 40);
    for (index = 0; index < limit; index += 1) {
      breakdownRows.appendChild(buildBreakdownRow(groups[index], totalInput));
    }
    if (breakdownEmpty) {
      if (groups.length > limit) {
        breakdownEmpty.hidden = false;
        breakdownEmpty.textContent =
          '按输入排序，仅显示前 ' + limit + ' 项（共 ' + groups.length + ' 项）。';
      } else {
        breakdownEmpty.hidden = true;
      }
    }
  }

  /* ---------------- 价格抽屉 ---------------- */

  var priceRenderTimer = 0;

  /* 任何价格改动都会改变花费口径：先落盘，再防抖重算页面，
     避免连打数字时每个按键都重建整张卡。 */
  function commitPrices() {
    savePrices(state.prices);
    state.priceRevision += 1;
    if (priceRenderTimer) global.clearTimeout(priceRenderTimer);
    priceRenderTimer = global.setTimeout(function () {
      priceRenderTimer = 0;
      render();
    }, 180);
  }

  function countMatches(entry, result) {
    var counts = { total: 0, peak: 0, off: 0 };
    if (!result || !entry) return counts;
    (result.rows || []).forEach(function (row) {
      if (!priceFor(rowField(row, 6), [entry])) return;
      counts.total += 1;
      if (isPeakTime(row[0])) counts.peak += 1;
      else counts.off += 1;
    });
    return counts;
  }

  function tierName(tier) {
    return tier === 'peak' ? '高峰时段' : tier === 'offPeak' ? '低谷时段' : '不分时段';
  }

  function priceInput(label, value, index, tier, field, unit) {
    var wrap = document.createElement('label');
    var text = document.createElement('span');
    var input = document.createElement('input');
    wrap.className = 'price-field';
    text.textContent = label;
    input.type = 'number';
    input.min = '0';
    input.step = '0.01';
    input.inputMode = 'decimal';
    input.value = String(value);
    input.setAttribute(
      'aria-label',
      label + '单价（' + unit + ' / 百万 token，' + tierName(tier) + '）'
    );
    input.addEventListener('input', function () {
      var next = Number(input.value);
      state.prices[index][tier][field] = isFinite(next) && next >= 0 ? next : 0;
      commitPrices();
    });
    wrap.appendChild(text);
    wrap.appendChild(input);
    return wrap;
  }

  function buildPriceTier(entry, index, tier, label, hint, unit) {
    var section = document.createElement('div');
    var title = document.createElement('p');
    var fields = document.createElement('div');
    section.className = 'price-tier';
    title.className = 'price-tier-label';
    title.textContent = label;
    title.title = hint;
    fields.className = 'price-fields';
    fields.appendChild(priceInput('输入未命中', entry[tier].input, index, tier, 'input', unit));
    fields.appendChild(priceInput('缓存命中', entry[tier].cacheRead, index, tier, 'cacheRead', unit));
    fields.appendChild(priceInput('输出', entry[tier].output, index, tier, 'output', unit));
    section.appendChild(title);
    section.appendChild(fields);
    return section;
  }

  function priceSelect(label, options, value, onChange) {
    var select = document.createElement('select');
    var field = document.createElement('label');
    var text = document.createElement('span');
    field.className = 'price-field';
    text.textContent = label;
    select.className = 'price-select';
    options.forEach(function (option) {
      var node = document.createElement('option');
      node.value = option[0];
      node.textContent = option[1];
      select.appendChild(node);
    });
    select.value = value;
    select.addEventListener('change', function () {
      onChange(select.value);
    });
    field.appendChild(text);
    field.appendChild(select);
    return field;
  }

  /* 币种与计价形态是每个条目的属性：厂商未必都有高峰 / 低谷两档。 */
  function buildPriceControls(entry, index) {
    var controls = document.createElement('div');
    controls.className = 'price-controls';
    controls.appendChild(priceSelect(
      '币种',
      [['CNY', '人民币 ¥'], ['USD', '美元 $']],
      entry.currency,
      function (value) {
        state.prices[index].currency = value;
        commitPrices();
        renderPriceRows();
      }
    ));
    controls.appendChild(priceSelect(
      '计价方式',
      [['tiered', '高峰 / 低谷两档'], ['flat', '统一价（不分时段）']],
      priceMode(entry),
      function (value) {
        var target = state.prices[index];
        if (value === 'flat') {
          target.flat = target.flat ? normalizeRate(target.flat) : normalizeRate(target.peak);
          delete target.peak;
          delete target.offPeak;
        } else {
          target.peak = target.peak ? normalizeRate(target.peak) : normalizeRate(target.flat);
          target.offPeak = target.offPeak ? normalizeRate(target.offPeak) : halfRate(target.peak);
          delete target.flat;
        }
        commitPrices();
        renderPriceRows();
      }
    ));
    return controls;
  }

  function buildPriceRow(entry, index) {
    var row = document.createElement('div');
    var head = document.createElement('div');
    var name = document.createElement('input');
    var count = document.createElement('span');
    var remove = document.createElement('button');

    row.className = 'price-row';
    head.className = 'price-row-head';

    name.type = 'text';
    name.className = 'price-name';
    name.value = entry.match;
    name.placeholder = '模型名，逗号分隔别名';
    name.setAttribute('aria-label', '模型名（逗号分隔多个别名）');
    name.addEventListener('input', function () {
      state.prices[index].match = name.value;
      commitPrices();
      updatePriceCounts();
    });

    count.className = 'price-count';
    count.setAttribute('data-index', String(index));

    remove.type = 'button';
    remove.className = 'price-del';
    remove.textContent = '×';
    remove.title = '删除该价格';
    remove.setAttribute('aria-label', '删除该价格');
    remove.addEventListener('click', function () {
      state.prices.splice(index, 1);
      savePrices(state.prices);
      state.priceRevision += 1;
      renderPriceRows();
      renderPriceUnpriced();
      render();
    });

    head.appendChild(name);
    head.appendChild(count);
    head.appendChild(remove);
    row.appendChild(head);
    row.appendChild(buildPriceControls(entry, index));

    var unit = entry.currency === 'USD' ? '美元' : '元';
    if (priceMode(entry) === 'flat') {
      row.appendChild(buildPriceTier(
        entry, index, 'flat', '统一价 · 不分时段',
        '厂商只公布一档价格，所有请求按统一价结算', unit
      ));
    } else {
      row.appendChild(buildPriceTier(
        entry, index, 'peak', '高峰时段',
        '北京时间周一至周五 9:00-12:00、14:00-18:00（不含法定节假日）', unit
      ));
      row.appendChild(buildPriceTier(
        entry, index, 'offPeak', '低谷时段',
        '高峰以外的全部时间，含周末与法定节假日全天', unit
      ));
    }
    return row;
  }

  function renderPriceRows() {
    var empty;
    if (!priceRows) return;
    priceRows.textContent = '';
    if (!state.prices.length) {
      empty = document.createElement('p');
      empty.className = 'price-empty';
      empty.textContent = '还没有价格条目。点「添加模型」新建，或「恢复默认」载入内置官方价目。';
      priceRows.appendChild(empty);
      return;
    }
    state.prices.forEach(function (entry, index) {
      priceRows.appendChild(buildPriceRow(entry, index));
    });
    updatePriceCounts();
  }

  /* 只在提示命中次数，不重建输入框——否则每次静默刷新都会抢走焦点。 */
  function updatePriceCounts() {
    if (!priceRows || !state.lastResult) return;
    var nodes = priceRows.querySelectorAll('.price-count');
    Array.prototype.forEach.call(nodes, function (node) {
      var entry = state.prices[Number(node.getAttribute('data-index'))];
      var hits = countMatches(entry, state.lastResult);
      var flat = priceMode(entry) === 'flat';
      node.textContent = hits.total > 0
        ? (flat ? '本区间 ' + hits.total + ' 次' : '高峰 ' + hits.peak + ' · 低谷 ' + hits.off)
        : '本区间 0 次';
      node.title = flat
        ? '当前统计区间内命中该价格的请求数（统一价）'
        : '当前统计区间内命中该价格的请求数（按请求时间分档）';
    });
  }

  /* 区间里出现但价格簿没覆盖的模型：一键补条目，省得手打模型名。 */
  function renderPriceUnpriced() {
    var models;
    var names;
    var rest;
    if (!priceUnpriced || !priceUnpricedChips) return;
    priceUnpricedChips.textContent = '';
    models = state.lastResult && state.lastResult.unpricedModels
      ? state.lastResult.unpricedModels
      : {};
    names = Object.keys(models).sort(function (left, right) {
      return models[right] - models[left];
    });
    if (!names.length) {
      priceUnpriced.hidden = true;
      return;
    }
    priceUnpriced.hidden = false;
    names.slice(0, 8).forEach(function (modelName) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'price-chip';
      chip.textContent = modelName + ' · ' + models[modelName] + ' 次';
      chip.title = '添加该模型的价格条目';
      chip.addEventListener('click', function () {
        state.prices.push({
          id: 'model-' + (normalizeModel(modelName) || Date.now()),
          match: modelName,
          currency: 'CNY',
          flat: { input: 0, cacheRead: 0, output: 0 }
        });
        savePrices(state.prices);
        state.priceRevision += 1;
        renderPriceRows();
        renderPriceUnpriced();
        render();
      });
      priceUnpricedChips.appendChild(chip);
    });
    if (names.length > 8) {
      rest = document.createElement('p');
      rest.className = 'price-sub';
      rest.textContent = '另有 ' + (names.length - 8) + ' 个模型未列出，可在上方手填。';
      priceUnpricedChips.appendChild(rest);
    }
  }

  function openPrice() {
    if (!pricePanel) return;
    if (priceCurrency) priceCurrency.value = state.displayCurrency;
    if (priceFx) priceFx.value = String(state.fxRate);
    renderPriceRows();
    renderPriceUnpriced();
    pricePanel.hidden = false;
    if (priceBackdrop) priceBackdrop.hidden = false;
    if (priceButton) {
      priceButton.classList.add('is-active');
      priceButton.setAttribute('aria-pressed', 'true');
      priceButton.setAttribute('aria-expanded', 'true');
    }
    if (priceClose) priceClose.focus();
  }

  function closePrice() {
    if (!pricePanel || pricePanel.hidden) return;
    pricePanel.hidden = true;
    if (priceBackdrop) priceBackdrop.hidden = true;
    if (priceButton) {
      priceButton.classList.remove('is-active');
      priceButton.setAttribute('aria-pressed', 'false');
      priceButton.setAttribute('aria-expanded', 'false');
    }
  }

  function setDeltaText(id, delta) {
    var node = document.getElementById(id);
    if (!node) return;
    if (!delta) {
      node.hidden = true;
      node.textContent = '';
      node.removeAttribute('data-tone');
      node.removeAttribute('title');
      return;
    }
    node.hidden = false;
    node.textContent = delta.plain ? delta.text : '较上期 ' + delta.text;
    node.dataset.tone = delta.tone;
    node.title = '与上一个等长区间比较';
  }

  function renderDeltas(result, previous) {
    var has = !!(state.compare && previous);
    var noPrev = has && previous.requests === 0;
    var currentRate = result.input > 0 ? result.cached / result.input : 0;
    var previousRate =
      has && previous.input > 0 ? previous.cached / previous.input : 0;

    function pick(delta) {
      if (!has) return null;
      if (noPrev) return { text: '上期无数据', tone: 'flat', plain: true };
      return delta;
    }

    setDeltaText('mInputDelta', pick(deltaFor(result.input, previous && previous.input, 'lower')));
    setDeltaText('mOutputDelta', pick(deltaFor(result.output, previous && previous.output, 'lower')));
    setDeltaText(
      'mRateDelta',
      pick(deltaFor(currentRate, previousRate, 'higher', 'pp'))
    );
    setDeltaText(
      'mRemovedDelta',
      pick(deltaFor(result.removed, previous && previous.removed, 'lower'))
    );
  }

  function renderHealth(health) {
    var rows = [];
    var stats;
    var updated;
    if (!healthPopover) return;
    healthPopover.textContent = '';

    var title = document.createElement('p');
    title.className = 'health-title';
    title.textContent = health && health.ok ? '数据健康' : '数据健康 · 服务不可用';
    healthPopover.appendChild(title);

    if (health && health.checks) {
      rows.push(['用量归档', health.checks.usage]);
      rows.push(['对话归档', health.checks.injection]);
      rows.push(['记忆库', health.checks.memory]);
    }
    rows.forEach(function (entry) {
      var check = entry[1];
      var item = document.createElement('div');
      item.className = 'health-row';
      var name = document.createElement('span');
      name.className = 'health-name';
      name.textContent = entry[0];
      var value = document.createElement('span');
      value.className = 'health-value';
      value.dataset.ok = check && check.exists ? 'yes' : 'no';
      value.textContent = !check
        ? '—'
        : check.exists
          ? (check.isDirectory
            ? '存在'
            : '存在 · ' + Math.max(1, Math.round((check.bytes || 0) / 1024)) + ' KB')
          : '未找到';
      var pathEl = document.createElement('code');
      pathEl.className = 'health-path';
      pathEl.textContent = check ? check.path : '—';
      pathEl.title = check ? check.path : '';
      item.appendChild(name);
      item.appendChild(value);
      item.appendChild(pathEl);
      healthPopover.appendChild(item);
    });

    stats = state.data && state.data.diagnostics;
    updated = document.createElement('p');
    updated.className = 'health-meta';
    var parts = [];
    parts.push('记录 ' + (stats ? stats.records || 0 : 0));
    parts.push('损坏行 ' + (stats ? stats.invalidLines || 0 : 0));
    if (state.data && state.data.sourceFiles) {
      parts.push('源文件 ' + state.data.sourceFiles.length);
    }
    if (state.loadedAt) parts.push('更新 ' + formatClock(state.loadedAt));
    updated.textContent = parts.join(' · ');
    healthPopover.appendChild(updated);

    var hint = document.createElement('p');
    hint.className = 'health-hint';
    hint.textContent = '只读：页面不会写入归档；路径来自本地服务。';
    healthPopover.appendChild(hint);
  }

  async function toggleHealth() {
    var health = null;
    if (!healthPopover || !healthButton) return;
    if (!healthPopover.hidden) {
      closeHealth();
      return;
    }
    healthPopover.hidden = false;
    healthButton.setAttribute('aria-expanded', 'true');
    healthPopover.textContent = '读取中…';
    try {
      var response = await global.fetch('api/health', { cache: 'no-store' });
      if (response.ok) health = await response.json();
    } catch (error) {
      // The popover already shows the unavailable state.
    }
    renderHealth(health);
  }

  function closeHealth() {
    if (!healthPopover || !healthButton) return;
    healthPopover.hidden = true;
    healthButton.setAttribute('aria-expanded', 'false');
  }

  /* 指标闪光块：两组指标一起切换，否则第二组会在首屏露出「—」。 */
  function setMetricsLoading(loading) {
    [metricsEl, rhythmEl].forEach(function (node) {
      if (!node) return;
      node.classList.toggle('is-loading', loading);
      node.setAttribute('aria-busy', String(loading));
    });
  }

  /* 整页骨架：先占住趋势 / 拆分 / 策略三块的位置，数据到达后同尺寸替换。 */
  function setSkeleton(loading) {
    setMetricsLoading(loading);
    var page = document.querySelector('#view-usage .page');
    if (page) {
      page.classList.toggle('is-initial-loading', loading);
      page.setAttribute('aria-busy', String(loading));
    }
  }

  function setMetric(id, text) {
    var node = document.getElementById(id);
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-placeholder', text === '—');
  }

  function setNote(node, text) {
    if (node) node.textContent = text;
  }

  /** Exact value on hover; the visible number stays compact. */
  function setExactTitle(id, value, enabled, suffix) {
    var node = document.getElementById(id);
    if (!node) return;
    if (!enabled || !isFinite(value) || value <= 0) {
      node.removeAttribute('title');
      return;
    }
    node.title =
      Math.round(value).toLocaleString('en-US') + ' token' + (suffix ? '（' + suffix + '）' : '');
  }

  function setNotice(visible) {
    if (!notice) return;
    if (visible) {
      var text = notice.querySelector('.notice-text');
      if (text) {
        text.textContent =
          '无法读取用量数据。启动本地服务后访问：node tools/viewer/server.mjs';
      }
    }
    notice.hidden = !visible;
  }

  function isUsageActive() {
    var view = document.getElementById('view-usage');
    return !!view && view.classList.contains('is-active');
  }

  // Slide the selected pill behind the segmented buttons (Apple-style control).
  // The static `.is-active` background stays as the no-JS fallback; `has-thumb`
  // hands the visual over to the sliding thumb once its geometry is measured.
  function syncSegmentThumb(quiet) {
    if (!segmented || !thumb) return;
    var active = null;
    buttons.forEach(function (button) {
      if (button.dataset.range === state.mode) active = button;
    });
    if (!active || !active.offsetWidth) {
      segmented.classList.remove('has-thumb');
      return;
    }
    // `quiet` applies the first geometry (and resize/refont geometry) without
    // animating: the pill must not grow out of the left edge on page load.
    if (quiet) thumb.style.transition = 'none';
    thumb.style.width = active.offsetWidth + 'px';
    thumb.style.transform = 'translateX(' + active.offsetLeft + 'px)';
    segmented.classList.add('has-thumb');
    if (quiet) {
      void thumb.offsetWidth; // commit this frame, then re-enable motion
      thumb.style.transition = '';
    }
  }

  function renderEmptyState(titleText, noteText) {
    if (!strategyList) return;
    strategyList.textContent = '';
    var box = document.createElement('div');
    box.className = 'strategy-empty';
    var title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = titleText;
    var note = document.createElement('p');
    note.className = 'empty-note';
    note.textContent = noteText;
    box.appendChild(title);
    box.appendChild(note);
    strategyList.appendChild(box);
  }

  // Flipped faces survive the 15s silent refresh: the grid is rebuilt on every
  // render, so the open/closed state has to live outside the DOM.
  var flippedStrategies = {};

  function applyFlipped(card, strategy, on) {
    flippedStrategies[strategy.key] = on;
    card.classList.toggle('is-flipped', on);
    card.setAttribute('aria-pressed', String(on));
    card.setAttribute(
      'aria-label',
      strategy.label + (on ? '：统计明细，点按查看贡献概览' : '：贡献概览，点按查看统计明细')
    );
    var front = card.querySelector('.scard-front');
    var back = card.querySelector('.scard-back');
    if (front) front.setAttribute('aria-hidden', String(on));
    if (back) back.setAttribute('aria-hidden', String(!on));
  }

  function statRow(label, value, unit, total) {
    var row = document.createElement('div');
    row.className = 'scard-stat' + (total ? ' is-total' : '');
    var term = document.createElement('span');
    term.className = 'scard-stat-label';
    term.textContent = label;
    var detail = document.createElement('span');
    detail.className = 'scard-stat-value';
    detail.textContent = value;
    if (unit) {
      var small = document.createElement('small');
      small.textContent = unit;
      detail.appendChild(small);
    }
    row.appendChild(term);
    row.appendChild(detail);
    return row;
  }

  function createStrategyCard(strategy, index, result, shareBase) {
    var group = groupOf(strategy);
    var colorIndex = STRATEGY_ORDER[strategy.key];
    var color = colorIndex === undefined ? ((index % 6) + 1) : ((colorIndex % 6) + 1);
    // Prefix strategies are a per-request discount, so their ratio is measured
    // against the input they were cut from; event strategies share a base with
    // each other only. Never one denominator for both.
    var prefixRatio = result.input > 0 ? strategy.tokens / result.input : 0;
    var eventRatio = shareBase > 0 ? strategy.tokens / shareBase : 0;
    var sharePercent = group === 'prefix' ? prefixRatio * 100 : eventRatio * 100;
    var shareText = group === 'prefix'
      ? formatPercent(prefixRatio)
      : Math.round(eventRatio * 100) + '%';
    var perRequest = strategy.requests > 0 ? strategy.tokens / strategy.requests : 0;

    var card = document.createElement('article');
    card.className = 'scard s' + color;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');

    var inner = document.createElement('div');
    inner.className = 'scard-inner';

    // Front: title, description, tracked tokens, and share of the total.
    var front = document.createElement('div');
    front.className = 'scard-face scard-front';

    var top = document.createElement('div');
    top.className = 'scard-top';
    var name = document.createElement('span');
    name.className = 'scard-name';
    name.textContent = strategy.label;
    var share = document.createElement('span');
    share.className = 'scard-share';
    share.textContent = shareText;
    share.title = group === 'prefix'
      ? '占输入：该策略的估算节省 ÷ 区间总输入；前缀折扣不参与事件型策略的占比'
      : '该策略在事件型策略合计中的占比';
    top.appendChild(name);
    top.appendChild(share);
    front.appendChild(top);

    // The group tag gets its own line: next to the label it competed with the
    // share value for width, and it is a property of the card, not of the name.
    var chip = document.createElement('p');
    chip.className = 'scard-chip';
    chip.textContent = group === 'prefix' ? '每请求' : '区间累计';
    chip.title = group === 'prefix'
      ? '每次请求都会重复生效的固定前缀折扣，不与其他策略共享占比'
      : '按实际发生的裁剪累计，占比在同组内计算';
    front.appendChild(chip);

    var value = document.createElement('p');
    value.className = 'scard-value';
    var tokens = document.createElement('span');
    tokens.className = 'scard-tokens';
    // The prefix strategy shows the per-request value: that is the number a
    // reader can compare, while the window total only grows with request count.
    tokens.textContent = formatCompact(group === 'prefix' ? perRequest : strategy.tokens);
    if (strategy.tokens > 0) {
      tokens.title = Math.round(strategy.tokens).toLocaleString('en-US') +
        ' token（区间累计，估算）';
    }
    var unit = document.createElement('span');
    unit.className = 'scard-unit';
    unit.textContent = group === 'prefix' ? '/ 请求' : 'token';
    value.appendChild(tokens);
    value.appendChild(unit);
    front.appendChild(value);

    var bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', strategy.label + ' 贡献');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(Math.min(100, sharePercent)));

    var fill = document.createElement('span');
    fill.style.width = Math.min(100, sharePercent) + '%';
    bar.appendChild(fill);
    front.appendChild(bar);

    var noteText = STRATEGY_NOTES[strategy.key];
    if (noteText) {
      var note = document.createElement('p');
      note.className = 'scard-note';
      note.textContent = noteText;
      front.appendChild(note);
    }

    // Back: the scan funnel. Scanned/eligible/candidate/marked are per-request
    // averages; the verdict count is the range total, as on the footnote.
    var back = document.createElement('div');
    back.className = 'scard-face scard-back';

    var backHead = document.createElement('p');
    backHead.className = 'scard-back-head';
    var backName = document.createElement('span');
    backName.className = 'scard-name';
    backName.textContent = strategy.label;
    var scope = document.createElement('span');
    scope.className = 'scard-scope';
    scope.textContent = strategy.requests > 0
      ? strategy.requests + '/' + result.requests + ' 次'
      : '无记录';
    scope.title = '该策略采集到的请求数 / 区间请求数';
    backHead.appendChild(backName);
    backHead.appendChild(scope);
    back.appendChild(backHead);

    var stats = document.createElement('div');
    stats.className = 'scard-stats';
    if (strategy.requests > 0) {
      stats.appendChild(statRow('扫描', formatAverage(strategy.scanned, strategy.requests)));
      stats.appendChild(statRow('合格', formatAverage(strategy.eligible, strategy.requests)));
      stats.appendChild(statRow('候选', formatAverage(strategy.candidates, strategy.requests)));
      stats.appendChild(statRow('标记', formatAverage(strategy.marked, strategy.requests)));
      stats.appendChild(
        statRow(group === 'prefix' ? '每请求' : '裁决',
          group === 'prefix' ? formatCompact(perRequest) : String(strategy.removedItems),
          group === 'prefix' ? 'token' : '项',
          true)
      );
      stats.title =
        '扫描/合格/候选/标记为每请求均值（仅统计已采集该策略的请求）。' +
        (group === 'prefix'
          ? '合格=描述可精简；候选=收益为正；标记=通过检查；每请求=平均每次请求省下的 token。' +
            '窗口累计：' + strategy.removedItems + ' 次改写'
          : '裁决为区间累计项数；合格=通过安全校验；候选=真正可裁剪；标记=通过全部守卫；裁决=内容确实被改动。' +
            '窗口累计：扫描 ' + strategy.scanned + ' / 合格 ' + strategy.eligible +
            ' / 候选 ' + strategy.candidates + ' / 标记 ' + strategy.marked +
            ' / 裁决 ' + strategy.removedItems + ' 条');
    } else {
      var empty = document.createElement('p');
      empty.className = 'scard-empty';
      empty.textContent = '该策略在本区间无记录';
      stats.appendChild(empty);
    }
    back.appendChild(stats);

    inner.appendChild(front);
    inner.appendChild(back);
    card.appendChild(inner);
    applyFlipped(card, strategy, !!flippedStrategies[strategy.key]);

    card.addEventListener('click', function () {
      applyFlipped(card, strategy, !flippedStrategies[strategy.key]);
    });
    card.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
      event.preventDefault();
      applyFlipped(card, strategy, !flippedStrategies[strategy.key]);
    });

    return card;
  }

  function renderStrategies(result) {
    if (!strategyList) return;
    strategyList.textContent = '';

    // A day with one request would otherwise render six cards of zeros. Show
    // only strategies that did something; the footnote says so explicitly.
    var active = sortStrategies(result.strategies).filter(function (strategy) {
      return (
        strategy.tokens > 0 ||
        strategy.removedItems > 0 ||
        strategy.candidates > 0 ||
        strategy.eligible > 0
      );
    });
    if (active.length === 0) {
      renderEmptyState('该区间没有活动策略', '策略没有扫描到可处理记录。');
      return;
    }

    // Event strategies first (their contribution depends on what happened in
    // the window); the constant per-request prefix discount closes the grid so
    // it cannot dominate the first screen.
    var eventShare = active.reduce(function (total, strategy) {
      return groupOf(strategy) === 'event' ? total + (strategy.tokens || 0) : total;
    }, 0);
    var ordered = active
      .filter(function (strategy) {
        return groupOf(strategy) === 'event';
      })
      .concat(
        active.filter(function (strategy) {
          return groupOf(strategy) === 'prefix';
        })
      );

    ordered.forEach(function (strategy, index) {
      strategyList.appendChild(createStrategyCard(strategy, index, result, eventShare));
    });
  }


  function updateSnapshot() {
    if (!snapshot) return;
    var parts = [];
    parts.push(state.source === 'api' ? '数据源 本地服务（实时）' : '数据源 不可用');
    if (state.data && state.data.archive) parts.push(state.data.archive);
    if (state.data && state.data.generatedAt) {
      const generated = Date.parse(state.data.generatedAt);
      if (isFinite(generated)) parts.push('采集 ' + formatClock(generated));
    }
    if (state.loadedAt) parts.push('更新 ' + formatClock(state.loadedAt));
    var invalid = state.data && state.data.diagnostics
      ? state.data.diagnostics.invalidLines || 0
      : 0;
    if (invalid > 0) parts.push('损坏行 ' + invalid);
    if (snapshot) {
      if (state.source === 'api') {
        snapshot.dataset.source = state.source;
      } else {
        delete snapshot.dataset.source;
      }
    }
    snapshot.textContent = parts.join(' · ');
  }

  /* A silent refresh fires every 15s; rebuilding the trend, table and flip
     cards when nothing visible changed caused needless layout and animation
     work. The signature captures everything render() reads. */
  function renderSignature() {
    var records = state.data && Array.isArray(state.data.records) ? state.data.records : null;
    var first = records && records.length ? records[0][0] : '';
    var last = records && records.length ? records[records.length - 1][0] : '';
    var focus = state.focusBucket;
    return [
      state.mode,
      state.dimension,
      state.compare ? 1 : 0,
      focus ? focus.from : '',
      records ? records.length : -1,
      first,
      last,
      state.priceRevision,
      Math.floor(state.now.getTime() / 60000)
    ].join('|');
  }

  function render() {
    // The control must respond to a range click even while the archive is
    // unreadable, so the pressed state is committed before any data check.
    buttons.forEach(function (button) {
      var active = button.dataset.range === state.mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    if (!state.data) {
      state.renderSignature = null;
      syncSegmentThumb();
      return;
    }

    var signature = renderSignature();
    if (signature === state.renderSignature) return;
    state.renderSignature = signature;
    // Measured only when something is about to change: offsetWidth reads
    // force layout, and a silent refresh usually changes nothing.
    syncSegmentThumb();

    var bounds = boundsFor(state.mode, state.now, state.data.records);
    var focus = state.focusBucket;
    var focusBounds = focus ? { from: focus.from, to: focus.to } : null;
    var prices = displayPrices();
    var result = aggregate(state.data, state.mode, state.now, focusBounds || bounds, prices);
    var previous = state.compare
      ? aggregate(
        state.data,
        state.mode,
        state.now,
        previousBounds(focusBounds || bounds),
        prices
      )
      : null;
    state.lastResult = result;
    var trendTotals = bucketTotals(
      state.data.records,
      bucketsFor(state.mode, bounds, state.now)
    );
    var hasData = result.requests > 0;
    var cachedLabel = '含缓存前缀';
    var rateLabel = '缓存读 ÷ 总输入';
    var removedItems = result.strategies.reduce(function (total, strategy) {
      return total + strategy.removedItems;
    }, 0);

    setMetric('mInput', hasData ? formatCompact(result.input) : '—');
    setMetric('mOutput', hasData ? formatCompact(result.output) : '—');
    setMetric('mRate', hasData && result.input > 0 ? formatPercent(result.cached / result.input) : '—');
    setMetric('mRemoved', hasData ? formatCompact(result.removed) : '—');
    setExactTitle('mInput', result.input, hasData);
    setExactTitle('mOutput', result.output, hasData);
    setExactTitle('mRemoved', result.removed, hasData, '估算');
    renderRhythm(result, hasData);

    if (hasData) {
      cachedLabel = result.cached > 0 ? '含缓存 ' + formatCompact(result.cached) : '无缓存命中';
    }
    if (hasData && result.input > 0) {
      rateLabel = result.cached > 0
        ? '缓存 ' + formatCompact(result.cached) + ' / 输入 ' + formatCompact(result.input)
        : '无缓存命中';
    }
    setNote(inputNote, cachedLabel);
    setNote(rateNote, rateLabel);
    var bill = billWeighted(result);
    if (!hasData) {
      setNote(removedNote, '估算值，不等于账单节省');
    } else if (result.removed > 0) {
      // Token 口径与账单口径分开：前缀节省大多落在缓存读，按 0.1× 折价后才接近账单。
      setNote(removedNote, '缓存加权 ≈ ' + formatCompact(bill));
      if (removedNote) {
        removedNote.title =
          'token 口径为未加权估算；缓存加权按缓存读 ' + CACHE_READ_RATIO +
          '× 折算（本区间缓存读 ÷ 输入 = ' +
          formatPercent(result.input > 0 ? result.cached / result.input : 0) + '）。' +
          '占输入 ' + formatPercent(result.input > 0 ? result.removed / result.input : 0) + '，仍是估算。';
      }
    } else {
      setNote(removedNote, '本区间无估算裁剪');
      if (removedNote) removedNote.removeAttribute('title');
    }

    if (caption) {
      caption.textContent = hasData
        ? formatTime(result.from) + ' → ' + formatTime(result.to) + ' · ' + result.requests + ' 次请求'
        : '该区间没有记录';
    }

    if (strategyTotal) {
      // Split by prompt region instead of one misleading sum: the prefix value
      // is a constant per-request discount, the rest are event-driven cuts.
      var prefixTokens = result.scopes.tool_schema || 0;
      var messageTokens = result.scopes.messages || 0;
      var otherTokens =
        (result.scopes.tool_result || 0) + (result.scopes.model_output || 0);
      strategyTotal.textContent = hasData
        ? '前缀 ' + formatCompact(prefixTokens) + ' · 消息 ' + formatCompact(messageTokens) +
          ' · 其他 ' + formatCompact(otherTokens) + ' · 裁剪 ' + removedItems + ' 项'
        : '';
      strategyTotal.title = hasData
        ? '按提示词区域拆分估算节省（前缀=tool schema，每请求重复；消息=消息数组裁剪；其他=工具结果与输出侧）。' +
          '各域不可直接比较。'
        : '';
    }

    if (hasData) {
      renderStrategies(result);
    } else {
      renderEmptyState('该区间没有记录', '切换统计维度，或发一次请求后再回来。');
    }

    renderTrend(trendTotals);
    renderBreakdown(result);
    renderDeltas(result, previous);
    if (trendFocus) {
      trendFocus.hidden = !focus;
      if (focus && trendFocusText) {
        trendFocusText.textContent =
          '已聚焦 ' + focus.label + ' · ' + result.requests + ' 次请求；指标与拆分已切到该时段。';
      }
    }

    if (strategyHint) strategyHint.hidden = !(hasData && result.removed === 0 && removedItems === 0);

    // 抽屉开着时只刷新命中次数与未定价模型，不重建输入框（会抢焦点）。
    if (pricePanel && !pricePanel.hidden) {
      updatePriceCounts();
      renderPriceUnpriced();
    }
  }

  /* 有外币价目时统一说明折算口径，没有则不提。 */
  function fxTitleNote() {
    var hasForeign = (state.prices || []).some(function (entry) {
      return currencyOf(entry) !== state.displayCurrency;
    });
    if (!hasForeign) return '全部价目与计算币种一致，未做汇率折算。';
    return '外币价目按 1 美元 = ' + state.fxRate + ' 元折算成' +
      (state.displayCurrency === 'CNY' ? '人民币' : '美元') + '计算。';
  }

  /* 花费口径提示：把缓存命中与未命中输入分开列出来，方便核对单价。 */
  function costBreakdownTitle(result) {
    var parts = ['未命中输入 × 输入价 + 缓存命中 × 缓存价 + 输出 × 输出价。'];
    if (hasMoney(result.peakCost) || hasMoney(result.offPeakCost)) {
      parts.push('分时模型 高峰：未命中 ' + formatCompact(result.peakUncached) +
        ' / 缓存 ' + formatCompact(result.peakCached) +
        ' / 输出 ' + formatCompact(result.peakOutput) + '；' +
        ' 低谷：未命中 ' + formatCompact(result.offPeakUncached) +
        ' / 缓存 ' + formatCompact(result.offPeakCached) +
        ' / 输出 ' + formatCompact(result.offPeakOutput) + '。');
    }
    if (hasMoney(result.flatCost)) {
      parts.push('统一价模型不分时段，按单一价目结算。');
    }
    parts.push(fxTitleNote());
    return parts.join('');
  }

  /* 第二组指标：对话次数、最早/最晚工作时间、预估花费。 */
  function renderRhythm(result, hasData) {
    var windowWord = state.mode === 'today'
      ? '当天'
      : state.mode === 'yesterday'
        ? '昨天'
        : state.mode === 'all' ? '全部记录' : '最近 7 天';
    var unpriced = result.unpricedRequests;
    var costText = '—';
    var costTextNote = '按官方价目估算';
    var costNode;
    var costParts;

    if (hasData) {
      if (result.requests > 0 && unpriced === result.requests) costText = '未定价';
      else costText = formatMoneySum(result.cost);
      if (unpriced > 0 && unpriced < result.requests) {
        costTextNote = '按价格设置估算 · ' + unpriced + ' 次未定价';
      } else if (unpriced > 0) {
        costTextNote = '点「调整价格」补全单价';
      } else {
        costParts = [];
        if (hasMoney(result.peakCost) || hasMoney(result.offPeakCost)) {
          costParts.push('高峰 ' + formatMoneySum(result.peakCost) +
            ' · 低谷 ' + formatMoneySum(result.offPeakCost));
        }
        if (hasMoney(result.flatCost)) {
          costParts.push('统一价 ' + formatMoneySum(result.flatCost));
        }
        if (costParts.length) costTextNote = costParts.join(' · ');
        costTextNote += ' · ' + fxTitleNote();
      }
    }

    setMetric('mSessions', hasData ? String(result.sessionCount) : '—');
    setMetric('mFirst', hasData && result.firstAt ? formatHour(result.firstAt) : '—');
    setMetric('mLast', hasData && result.lastAt ? formatHour(result.lastAt) : '—');
    setMetric('mCost', costText);
    costNode = document.getElementById('mCost');
    if (costNode) {
      // 多币种金额更长，单独收小字号避免撑破指标格。
      costNode.classList.toggle('is-long', costText.length > 7);
      if (hasData) costNode.title = costBreakdownTitle(result);
      else costNode.removeAttribute('title');
    }
    setNote(sessionsNote, hasData ? '区间 ' + result.requests + ' 次请求' : '独立会话数');
    setNote(firstNote, windowWord + '最早请求时刻');
    setNote(lastNote, windowWord + '最晚请求时刻');
    setNote(costNote, costTextNote);
    setClockTitle('mFirst', result.firstAt, hasData);
    setClockTitle('mLast', result.lastAt, hasData);
  }

  /* 最早/最晚只显示时分；悬停给出完整日期时间，跨天窗口才不会看错。 */
  function setClockTitle(id, ms, enabled) {
    var node = document.getElementById(id);
    if (!node) return;
    if (!enabled || !ms) {
      node.removeAttribute('title');
      return;
    }
    node.title = formatDateClock(ms);
  }

  function setRefreshing(refreshing) {
    if (!refreshButton) return;
    refreshButton.disabled = refreshing;
    refreshButton.setAttribute('aria-busy', String(refreshing));
    refreshButton.setAttribute('aria-label', refreshing ? '正在刷新数据' : '刷新数据');
    refreshButton.title = refreshing ? '正在刷新…' : '刷新数据';
    refreshButton.classList.toggle('is-loading', refreshing);
  }

  async function refresh(options) {
    if (state.loading) return;
    const initial = options && options.initial === true;
    const silent = options && options.silent === true;
    state.loading = true;
    if (initial) setSkeleton(true);
    if (!initial && !silent) {
      setRefreshing(true);
      // 手动刷新只闪指标（不整页重排），静默刷新完全不闪。
      setMetricsLoading(true);
    }
    try {
      const result = await loadData();
      if (result.ok) {
        state.data = result.data;
        state.source = result.source;
        state.loadedAt = new Date();
        // Keep the "today"/"last 7 days" windows anchored to the fetch time,
        // otherwise an auto-refresh would exclude records newer than page load.
        state.now = new Date();
        setNotice(false);
        // 先填内容再摘骨架：反序会闪一帧空指标 / 空表格。
        render();
        setSkeleton(false);
        updateSnapshot();
      } else {
        state.data = null;
        state.source = 'none';
        state.renderSignature = null;
        setNotice(true);
        if (caption) caption.textContent = '无法读取数据';
        setMetric('mInput', '—');
        setMetric('mOutput', '—');
        setMetric('mRate', '—');
        setMetric('mRemoved', '—');
        setMetric('mSessions', '—');
        setMetric('mFirst', '—');
        setMetric('mLast', '—');
        setMetric('mCost', '—');
        state.lastResult = null;
        setExactTitle('mInput', 0, false);
        setExactTitle('mOutput', 0, false);
        setExactTitle('mRemoved', 0, false);
        setNote(inputNote, '含缓存前缀');
        setNote(rateNote, '缓存读 ÷ 总输入');
        setNote(removedNote, '估算值，不等于账单节省');
        setNote(sessionsNote, '独立会话数');
        setNote(firstNote, '当天首次请求');
        setNote(lastNote, '当天最后一次请求');
        setNote(costNote, '按价格设置估算');
        if (strategyTotal) strategyTotal.textContent = '';
        if (strategyHint) strategyHint.hidden = true;
        renderEmptyState('暂无可展示的策略数据', '启动本地服务后点击刷新。');
        if (snapshot) {
          snapshot.textContent = '';
          delete snapshot.dataset.source;
        }
        setSkeleton(false);
        if (trendSvg) {
          trendSvg.textContent = '';
          trendSvg.classList.add('is-empty');
        }
        if (trendEmpty) trendEmpty.hidden = true;
        if (trendCaption) trendCaption.textContent = '';
        if (breakdownRows) breakdownRows.textContent = '';
        if (breakdownEmpty) breakdownEmpty.hidden = true;
        if (trendFocus) trendFocus.hidden = true;
        renderDeltas({ input: 0, output: 0, cached: 0, removed: 0 }, null);
      }
    } finally {
      state.loading = false;
      if (!initial && !silent) {
        setRefreshing(false);
        setMetricsLoading(false);
      }
    }
  }

  function syncDimensionThumb() {
    var thumbEl;
    var activeEl;
    if (!dimensionTabs) return;
    thumbEl = dimensionTabs.querySelector('.segmented-thumb');
    activeEl = dimensionTabs.querySelector('[data-dim].is-active');
    if (!thumbEl || !activeEl || !activeEl.offsetWidth) {
      dimensionTabs.classList.remove('has-thumb');
      return;
    }
    thumbEl.style.width = activeEl.offsetWidth + 'px';
    thumbEl.style.transform = 'translateX(' + activeEl.offsetLeft + 'px)';
    dimensionTabs.classList.add('has-thumb');
  }

  function setDimension(dimension) {
    state.dimension = dimension;
    dimensionButtons.forEach(function (button) {
      var active = button.dataset.dim === dimension;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    });
    syncDimensionThumb();
  }

  buttons.forEach(function (button) {
    button.addEventListener('click', function () {
      if (state.mode === button.dataset.range) return;
      state.mode = button.dataset.range;
      state.now = new Date();
      state.focusBucket = null;
      render();
    });
  });

  dimensionButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      if (state.dimension === button.dataset.dim) return;
      setDimension(button.dataset.dim);
      render();
    });
  });

  if (compareToggle) {
    compareToggle.addEventListener('click', function () {
      state.compare = !state.compare;
      compareToggle.classList.toggle('is-active', state.compare);
      compareToggle.setAttribute('aria-pressed', String(state.compare));
      render();
    });
  }

  if (healthButton) {
    healthButton.addEventListener('click', toggleHealth);
  }

  if (priceButton) {
    priceButton.addEventListener('click', function () {
      if (pricePanel && pricePanel.hidden) openPrice();
      else closePrice();
    });
  }
  if (costSettings) {
    costSettings.addEventListener('click', openPrice);
  }
  if (priceClose) priceClose.addEventListener('click', closePrice);
  if (priceBackdrop) priceBackdrop.addEventListener('click', closePrice);
  if (priceAdd) {
    priceAdd.addEventListener('click', function () {
      state.prices.push({
        id: 'model-' + Date.now(),
        match: '',
        currency: 'CNY',
        flat: { input: 0, cacheRead: 0, output: 0 }
      });
      commitPrices();
      renderPriceRows();
      var inputs = priceRows ? priceRows.querySelectorAll('.price-name') : [];
      if (inputs.length) inputs[inputs.length - 1].focus();
    });
  }
  if (priceReset) {
    priceReset.addEventListener('click', function () {
      state.prices = defaultPrices();
      savePrices(state.prices);
      state.priceRevision += 1;
      renderPriceRows();
      renderPriceUnpriced();
      render();
    });
  }
  if (priceCurrency) {
    priceCurrency.addEventListener('change', function () {
      state.displayCurrency = priceCurrency.value === 'USD' ? 'USD' : 'CNY';
      saveCurrencyPreference(state.displayCurrency, state.fxRate);
      commitPrices();
    });
  }
  if (priceFx) {
    priceFx.addEventListener('input', function () {
      var next = Number(priceFx.value);
      // 空值或 0 视为还没填好，沿用旧汇率，不触发重算。
      if (!isFinite(next) || next <= 0) return;
      state.fxRate = next;
      saveCurrencyPreference(state.displayCurrency, state.fxRate);
      commitPrices();
    });
  }
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') closePrice();
  });
  document.addEventListener('click', function (event) {
    if (!healthPopover || healthPopover.hidden) return;
    if (event.target === healthButton) return;
    var wrap = healthPopover.parentElement;
    if (wrap && wrap.contains(event.target)) return;
    closeHealth();
  });

  if (trendClearButton) {
    trendClearButton.addEventListener('click', function () {
      state.focusBucket = null;
      render();
    });
  }

  if (trendSvg) {
    trendSvg.addEventListener('click', function (event) {
      var index = trendHitIndex(event);
      var totals = state.trendTotals || [];
      if (index >= 0 && totals[index]) toggleFocusBucket(totals[index]);
    });
    trendSvg.addEventListener('pointermove', function (event) {
      var index = trendHitIndex(event);
      var totals = state.trendTotals || [];
      if (index >= 0 && totals[index]) showTrendTip(totals[index], index);
      else hideTrendTip();
    });
    trendSvg.addEventListener('pointerleave', hideTrendTip);
  }

  if (refreshButton) {
    refreshButton.addEventListener('click', function () {
      state.now = new Date();
      refresh();
    });
  }

  // The pill has to be measured after layout, and re-measured when the control
  // reflows (viewport change) or when the system font finishes loading.
  syncSegmentThumb(true);
  syncDimensionThumb();
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready
      .then(function () {
        syncSegmentThumb(true);
        syncDimensionThumb();
      })
      .catch(function () {});
  }
  var resizeFrame = 0;
  global.addEventListener('resize', function () {
    if (resizeFrame) return;
    var schedule = global.requestAnimationFrame || function (task) {
      return global.setTimeout(task, 16);
    };
    resizeFrame = schedule(function () {
      resizeFrame = 0;
      syncSegmentThumb(true);
      syncDimensionThumb();
    });
  });

  // 视图第一次显示时才测量分段控件并读取数据（隐藏容器宽度为 0）。
  document.addEventListener('vibe:view', function (event) {
    if (!event.detail || event.detail.view !== 'usage') {
      closePrice();
      return;
    }
    syncSegmentThumb(true);
    syncDimensionThumb();
    refresh({ silent: true });
  });

  refresh({ initial: true });
  state.timer = global.setInterval(function () {
    if (!document.hidden && isUsageActive()) refresh({ silent: true });
  }, REFRESH_MS);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && isUsageActive()) refresh({ silent: true });
  });
})(typeof window !== 'undefined' ? window : globalThis);
