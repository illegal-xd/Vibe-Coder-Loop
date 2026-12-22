"""召回质量基准：不是「能搜到」，而是「该找的那条排在前面」。

用固定黄金集测 recall@3 / MRR；数据全部在临时库里构造，不依赖本机记忆。
"""

from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "skills" / "vibe-coder-loop" / "backup"))

import recall as recall_mod  # noqa: E402

SCHEMA = """
CREATE TABLE memory (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ttl_expires_at INTEGER,
  tags TEXT,
  metadata TEXT
);
CREATE VIRTUAL TABLE memory_fts USING fts5(key, value, tags, content='memory', content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2');
CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory BEGIN
  INSERT INTO memory_fts(rowid, key, value, tags) VALUES (new.rowid, new.key, new.value, COALESCE(new.tags,''));
END;
CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, key, value, tags) VALUES ('delete', old.rowid, old.key, old.value, COALESCE(old.tags,''));
END;
CREATE TRIGGER memory_fts_au AFTER UPDATE ON memory BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, key, value, tags) VALUES ('delete', old.rowid, old.key, old.value, COALESCE(old.tags,''));
  INSERT INTO memory_fts(rowid, key, value, tags) VALUES (new.rowid, new.key, new.value, COALESCE(new.tags,''));
END;
"""

NOW = 1_796_000_000_000
DAY = 86_400_000

ENTRIES = [
    # key, value, tags, metadata, age_days
    ("rule:style-variable", "样式变量统一走 theme token，禁止硬编码颜色值。", ["rule", "style", "convention"], {"access_count": 8}, 5),
    ("rule:api-contract", "接口契约先行：先定类型与错误码，再写实现。", ["rule", "api", "contract"], {"access_count": 3}, 20),
    ("lesson:test-timeout", "测试超时排查：先确认 mock 是否真的返回数据，再看超时阈值。", ["lesson", "test", "timeout"], {"access_count": 6}, 10),
    ("pattern:memory-writeback-integrity", "记忆回写必须整条回传 value+tags+metadata，否则三列被清空。", ["pattern", "memory", "writeback"], {"access_count": 12}, 40),
    ("project:offline-cache", "离线缓存策略：localStorage 保留最近 20 页，过期 7 天。", ["project", "offline", "cache"], {"access_count": 2}, 60),
    ("project:verify:demo", "验证命令：npm run typecheck && npm test；lint 默认 --fix 会写盘。", ["project", "verify", "config"], {"access_count": 4}, 15),
    ("reference:output-format", "输出格式参考：阶段标签与清单模板。", ["reference", "format"], {"access_count": 1}, 200),
    ("agent:vc_constraints", "子 agent 约束兜底包。", ["agent", "constraints"], {"access_count": 30}, 100),
    # 噪声：关键词沾边但类型/场景不符
    ("lesson:test-fixture-noise", "测试数据噪声：fixture 里不要放大文件。", ["lesson", "test"], {"access_count": 0}, 300),
    ("project:style-guide-old", "旧样式规范（已废弃）。", ["project", "style", "stale"], {"access_count": 0, "status": "stale"}, 500),
    ("lesson:style-variable-stale", "样式变量旧做法（已过时）。", ["lesson", "style", "stale"], {"access_count": 0, "status": "stale"}, 400),
    ("reference:memory-navigation", "记忆导航索引。", ["reference", "memory"], {"access_count": 2}, 30),
]


class RecallQualityTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db = Path(self._tmp.name) / "db.sqlite"
        conn = sqlite3.connect(str(self.db))
        conn.executescript(SCHEMA)
        for key, value, tags, meta, age in ENTRIES:
            updated = NOW - age * DAY
            conn.execute(
                "INSERT INTO memory(key, value, created_at, updated_at, ttl_expires_at, tags, metadata)"
                " VALUES (?,?,?,?,?,?,?)",
                (
                    key,
                    f"# {key}\n\n{value}",
                    updated,
                    updated,
                    None,
                    json.dumps(tags, ensure_ascii=False),
                    json.dumps(meta, ensure_ascii=False),
                ),
            )
        conn.commit()
        conn.close()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _recall(self, query: str, limit: int = 5):
        return recall_mod.recall(self.db, query, limit=limit, now_ms=NOW)

    def test_golden_queries_hit_expected_key(self) -> None:
        golden = {
            "样式变量怎么统一": "rule:style-variable",
            "测试超时了": "lesson:test-timeout",
            "memory writeback 三列被清空": "pattern:memory-writeback-integrity",
            "离线缓存保留多久": "project:offline-cache",
            "验证命令是什么": "project:verify:demo",
            "接口契约先行": "rule:api-contract",
        }
        misses = []
        for query, expected in golden.items():
            hits = self._recall(query, limit=3)
            keys = [h["key"] for h in hits]
            if expected not in keys:
                misses.append((query, expected, keys))
        self.assertEqual(misses, [], f"未进 top3: {misses}")

    def test_recall_at_three_and_mrr(self) -> None:
        queries = ["样式变量", "测试超时", "memory writeback", "离线缓存", "验证命令", "接口契约"]
        expected = [
            "rule:style-variable",
            "lesson:test-timeout",
            "pattern:memory-writeback-integrity",
            "project:offline-cache",
            "project:verify:demo",
            "rule:api-contract",
        ]
        rr = []
        for query, want in zip(queries, expected):
            keys = [h["key"] for h in self._recall(query, limit=3)]
            rank = keys.index(want) + 1 if want in keys else None
            rr.append(1.0 / rank if rank else 0.0)
        self.assertGreaterEqual(sum(rr) / len(rr), 0.8)

    def test_stale_duplicate_ranks_below_active(self) -> None:
        hits = self._recall("样式变量", limit=5)
        keys = [h["key"] for h in hits]
        self.assertIn("rule:style-variable", keys)
        active_rank = keys.index("rule:style-variable")
        for stale_key in ("lesson:style-variable-stale", "project:style-guide-old"):
            if stale_key in keys:
                self.assertLess(active_rank, keys.index(stale_key))

    def test_fragments_are_excluded_by_default(self) -> None:
        conn = sqlite3.connect(str(self.db))
        conn.execute(
            "INSERT INTO memory(key, value, created_at, updated_at, ttl_expires_at, tags, metadata)"
            " VALUES (?,?,?,?,?,?,?)",
            (
                "lesson:test-timeout#1-触发",
                "测试超时 分片",
                NOW,
                NOW,
                None,
                json.dumps(["lesson", "fragment"], ensure_ascii=False),
                "{}",
            ),
        )
        conn.commit()
        conn.close()
        hits = self._recall("测试超时", limit=10)
        self.assertFalse(any("#" in h["key"] for h in hits))

    def test_empty_or_noise_query_returns_low_scores(self) -> None:
        hits = self._recall("zzz 无关词", limit=5)
        self.assertTrue(all(h["score"] < 1.0 for h in hits))
        self.assertEqual(self._recall("...", limit=5), [])

    def test_missing_tables_returns_empty(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            empty = Path(tmp) / "empty.sqlite"
            sqlite3.connect(str(empty)).close()
            self.assertEqual(recall_mod.recall(empty, "测试", now_ms=NOW), [])

    def test_no_fts_table_uses_like_without_rank_bonus(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "nofts.sqlite"
            conn = sqlite3.connect(str(db))
            conn.execute(
                "CREATE TABLE memory (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER,"
                " updated_at INTEGER, ttl_expires_at INTEGER, tags TEXT, metadata TEXT)"
            )
            conn.execute(
                "INSERT INTO memory VALUES (?,?,?,?,?,?,?)",
                ("rule:style-variable", "样式变量统一", NOW, NOW, None, '["rule","style"]', "{}"),
            )
            conn.commit()
            conn.close()
            hits = recall_mod.recall(db, "样式变量", now_ms=NOW)
            self.assertTrue(hits)
            self.assertEqual(hits[0]["key"], "rule:style-variable")
            self.assertFalse(any(r.startswith("fts#") for r in hits[0]["reasons"]))

    def test_like_fallback_escapes_underscore(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "escape.sqlite"
            conn = sqlite3.connect(str(db))
            conn.execute(
                "CREATE TABLE memory (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER,"
                " updated_at INTEGER, ttl_expires_at INTEGER, tags TEXT, metadata TEXT)"
            )
            for key in ("rule:a_b", "rule:axb"):
                conn.execute(
                    "INSERT INTO memory VALUES (?,?,?,?,?,?,?)",
                    (key, key, NOW, NOW, None, "[]", "{}"),
                )
            conn.commit()
            conn.close()
            hits = recall_mod.recall(db, "a_b", now_ms=NOW)
            self.assertEqual([h["key"] for h in hits], ["rule:a_b"])

    def test_types_filter(self) -> None:
        hits = recall_mod.recall(self.db, "测试超时", limit=10, types=["lesson"], now_ms=NOW)
        self.assertTrue(hits)
        self.assertTrue(all(h["key"].startswith("lesson:") for h in hits))


if __name__ == "__main__":
    unittest.main()
