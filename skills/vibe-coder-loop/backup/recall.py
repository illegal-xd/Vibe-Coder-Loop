"""混合召回（Recall）：把「关键词命中」升级为「按任务相关性排序」。

动机（用户约束）：记忆系统的目标不是存得少，而是**需要的时候能准确找到**。
``search`` 只按 FTS5 bm25 返回 key 列表；本模块在其上加四层信号：

1. FTS 排名（bm25）——内容相关性
2. key / tag 词元命中——结构化相关性（``lesson:test-timeout`` 对「测试超时」）
3. 类型先验——rule/lesson/pattern 比 reference/agent 更该被复用
4. 时效与使用——近期更新、被消费过的条目优先；``stale`` 降权

输出带 ``reasons``，让 Agent 能判断「为什么召回它」，而不是盲信一个分数。
纯标准库；不写库。
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Mapping

# 领域同义词：中文任务词 ↔ 英文 key 词元（两个方向都注入，解决跨语言 key 命中）
SYNONYMS: dict[str, tuple[str, ...]] = {
    "测试": ("test", "spec"),
    "单测": ("test", "unit"),
    "用例": ("test", "case"),
    "调试": ("debug", "fix"),
    "修复": ("fix", "bug"),
    "缺陷": ("bug", "defect"),
    "样式": ("style", "css", "scss"),
    "变量": ("variable", "var", "token"),
    "注释": ("comment", "doc"),
    "规范": ("convention", "rule", "lint"),
    "约定": ("convention", "rule"),
    "性能": ("perf", "performance", "bench"),
    "记忆": ("memory", "recall"),
    "召回": ("recall", "retrieval"),
    "回写": ("writeback", "touch"),
    "检索": ("search", "retrieval"),
    "缓存": ("cache", "caching"),
    "离线": ("offline", "cache"),
    "接口": ("api", "interface", "contract"),
    "数据": ("data", "schema"),
    "迁移": ("migration", "migrate"),
    "安全": ("safety", "security"),
    "审查": ("review", "critic"),
    "设计": ("design", "architecture"),
    "重构": ("refactor", "restructure"),
    "构建": ("build", "compile"),
    "依赖": ("dependency", "deps"),
    "版本": ("version", "semver"),
    "提交": ("commit", "git"),
    "状态": ("state", "status"),
    "流程": ("workflow", "process"),
    "阶段": ("stage", "phase"),
    "规则": ("rule", "policy"),
    "经验": ("lesson", "experience"),
    "模式": ("pattern", "mode"),
    "原则": ("principle",),
    "验证": ("verify", "validation", "check"),
    "画像": ("profile", "config"),
    "指标": ("metrics", "metric"),
}
_REVERSE_SYNONYMS: dict[str, tuple[str, ...]] = {}
for _zh, _ens in SYNONYMS.items():
    for _en in _ens:
        _REVERSE_SYNONYMS.setdefault(_en, ())
        if _zh not in _REVERSE_SYNONYMS[_en]:
            _REVERSE_SYNONYMS[_en] = _REVERSE_SYNONYMS[_en] + (_zh,)

TYPE_PRIOR = {
    "rule": 0.90,
    "lesson": 0.75,
    "pattern": 0.65,
    "principle": 0.55,
    "project": 0.45,
    "skill": 0.45,
    "reference": 0.30,
    "agent": 0.30,
    "signal": 0.10,
}

_LATIN_RE = re.compile(r"[A-Za-z][A-Za-z0-9_./-]*")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]{2,}")
_FRAGMENT_TAG = "fragment"
_HALF_LIFE_DAYS = 90.0


@dataclass
class Candidate:
    key: str
    value: str
    tags: tuple[str, ...]
    updated_at: int
    ttl_expires_at: int | None
    access_count: int
    status: str
    score: float = 0.0
    reasons: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "score": round(self.score, 4),
            "reasons": list(self.reasons),
            "title": _title(self.value),
            "updated_at": self.updated_at,
            "access_count": self.access_count,
        }


def _title(value: str) -> str:
    for line in value.splitlines():
        text = line.strip().lstrip("#").strip()
        if text and not text.startswith("---"):
            return text[:80]
    return value.strip()[:80]


def tokenize(query: str) -> tuple[str, ...]:
    """拉丁词 + 中文整段；中文同义词展开到英文词元（跨语言 key 命中）。"""
    low = query.lower()
    tokens: list[str] = []
    for match in _LATIN_RE.finditer(low):
        tokens.append(match.group(0).strip("._/-"))
    for match in _CJK_RE.finditer(query):
        tokens.append(match.group(0))
    for zh, ens in SYNONYMS.items():
        if zh in query:
            tokens.extend(ens)
    for en in list(tokens):
        if en in _REVERSE_SYNONYMS:
            tokens.extend(_REVERSE_SYNONYMS[en])
    seen: set[str] = set()
    out: list[str] = []
    for token in tokens:
        token = token.strip()[:64]  # 防超长 token 污染 FTS/SQL
        if len(token) < 2 or token in seen:
            continue
        seen.add(token)
        out.append(token)
        if len(out) >= 24:  # 控制 FTS/LIKE 规模（SQL 变量上限 & 评分成本）
            break
    return tuple(out)


def _fts_query(tokens: Iterable[str]) -> str:
    parts = []
    for token in tokens:
        clean = token.replace('"', "").replace("*", "")
        if clean:
            parts.append(f'"{clean}"*')
    return " OR ".join(parts)


def _parse_tags(raw: str | None) -> tuple[str, ...]:
    if not raw:
        return ()
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return tuple(str(item) for item in parsed)
    except (TypeError, ValueError):
        pass
    return tuple(item for item in str(raw).split(",") if item)


def _access_count(metadata: str | None) -> int:
    if not metadata:
        return 0
    try:
        raw = json.loads(metadata)
        return int(raw.get("access_count") or 0)
    except (TypeError, ValueError, AttributeError):
        return 0


def _status(metadata: str | None) -> str:
    if not metadata:
        return "active"
    try:
        raw = json.loads(metadata)
        return str(raw.get("status") or "active")
    except (TypeError, ValueError, AttributeError):
        return "active"


def _like_pattern(token: str) -> str:
    escaped = token.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _load_candidates(conn: sqlite3.Connection, tokens: tuple[str, ...], now_ms: int) -> list[Candidate]:
    fts = _fts_query(tokens)
    rows: list[tuple] = []
    ranked = False
    if fts:
        try:
            rows = conn.execute(
                "SELECT m.key, m.value, m.tags, m.updated_at, m.ttl_expires_at, m.metadata"
                " FROM memory_fts f JOIN memory m ON m.rowid = f.rowid"
                " WHERE memory_fts MATCH ? ORDER BY rank LIMIT 200",
                (fts,),
            ).fetchall()
            ranked = bool(rows)
        except sqlite3.OperationalError:
            rows = []
    if not rows:
        # FTS 无命中（或表不存在）时只做词元子串兜底；不做全表扫描，
        # 也不给合成排名分（没有 bm25 rank 就不该拿 rank bonus）。
        fallback_tokens = tokens[:12]
        clauses = " OR ".join(
            ["(lower(key) LIKE ? ESCAPE '\\' OR lower(value) LIKE ? ESCAPE '\\' OR lower(tags) LIKE ? ESCAPE '\\')"]
            * len(fallback_tokens)
        )
        params: list[str] = []
        for token in fallback_tokens:
            like = _like_pattern(token.lower())
            params.extend([like, like, like])
        try:
            rows = conn.execute(
                "SELECT key, value, tags, updated_at, ttl_expires_at, metadata"
                f" FROM memory WHERE {clauses} ORDER BY updated_at DESC LIMIT 200",
                params,
            ).fetchall()
        except sqlite3.OperationalError:
            return []
    candidates: list[Candidate] = []
    for index, row in enumerate(rows):
        key, value, tags, updated, ttl, metadata = row[:6]
        if ttl and ttl <= now_ms:
            continue
        parsed_tags = _parse_tags(tags)
        candidates.append(
            Candidate(
                key=str(key),
                value=str(value or ""),
                tags=parsed_tags,
                updated_at=int(updated or 0),
                ttl_expires_at=int(ttl) if ttl else None,
                access_count=_access_count(metadata),
                status=_status(metadata),
            )
        )
        if ranked:
            candidates[-1].reasons.append(f"fts#{index + 1}")
    return candidates


def _key_tokens(key: str) -> set[str]:
    return {part for part in re.split(r"[:/._\-#]+", key.lower()) if part}


def _score(candidate: Candidate, tokens: tuple[str, ...], now_ms: int) -> float:
    key_low = candidate.key.lower()
    key_parts = _key_tokens(candidate.key)
    tag_low = " ".join(candidate.tags).lower()
    value_low = candidate.value.lower()

    key_hits = sum(1 for t in tokens if t in key_parts or t in key_low)
    tag_hits = sum(1 for t in tokens if t in tag_low)
    value_hits = sum(min(value_low.count(t), 3) for t in tokens)
    total = max(1, len(tokens))

    score = 0.0
    score += 2.4 * (key_hits / total)
    score += 1.2 * (tag_hits / total)
    score += 0.6 * min(value_hits, 3) / 3
    if candidate.reasons:
        # FTS 名次信号：第 1 名 1.0，线性衰减到第 200 名 ~0
        rank = int(candidate.reasons[0].split("#")[1]) if "#" in candidate.reasons[0] else 200
        score += 1.5 * max(0.0, 1.0 - (rank - 1) / 200)
    prefix = candidate.key.split(":", 1)[0]
    score += TYPE_PRIOR.get(prefix, 0.2)

    age_days = max(0.0, (now_ms - candidate.updated_at) / 86_400_000)
    score += 0.25 * math.exp(-age_days / _HALF_LIFE_DAYS)
    score += 0.25 * min(1.0, math.log1p(candidate.access_count) / math.log1p(20))

    if "stale" in candidate.tags or candidate.status not in ("active", ""):
        score *= 0.45
        candidate.reasons.append("stale×0.45")
    if "pending_review" in candidate.tags:
        score *= 0.9
        candidate.reasons.append("pending_review×0.9")

    if key_hits:
        candidate.reasons.append(f"key:{key_hits}/{total}")
    if tag_hits:
        candidate.reasons.append(f"tag:{tag_hits}")
    if value_hits:
        candidate.reasons.append(f"value:{value_hits}")
    if candidate.access_count:
        candidate.reasons.append(f"used:{candidate.access_count}")
    return score


def recall(
    db_path: str | Path,
    query: str,
    *,
    limit: int = 5,
    types: Iterable[str] | None = None,
    include_fragments: bool = False,
    now_ms: int | None = None,
) -> list[dict[str, Any]]:
    """返回按相关性排序的候选（key + 分数 + 理由 + 标题），不返回全文。"""
    tokens = tokenize(query)
    if not tokens:
        return []
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    try:
        conn = sqlite3.connect(str(db_path))
    except sqlite3.Error:
        return []
    conn.execute("PRAGMA busy_timeout = 5000")
    try:
        candidates = _load_candidates(conn, tokens, now)
    except sqlite3.Error:
        candidates = []
    finally:
        conn.close()
    allowed = {str(t) for t in types} if types else None
    scored: list[Candidate] = []
    for candidate in candidates:
        prefix = candidate.key.split(":", 1)[0]
        if allowed and prefix not in allowed:
            continue
        if not include_fragments and (
            _FRAGMENT_TAG in candidate.tags or "#" in candidate.key
        ):
            continue
        candidate.score = _score(candidate, tokens, now)
        if candidate.score <= 0.05:
            continue
        scored.append(candidate)
    scored.sort(key=lambda item: (-item.score, item.key))
    return [item.to_dict() for item in scored[: max(1, limit)]]
