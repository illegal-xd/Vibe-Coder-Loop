"""Requirement Card 解析与校验（S5 出口 / S9 证据覆盖）。

事实源：``skills/vibe-coder-loop/references/spec-card.md``。

核心约束（用户明确）：**每条验收标准必须有一种验证方式，但不要求每条都是测试代码**。
因此校验只保证「标准可复核」，不强制 kind=test；六类 kind 同等合法。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

KINDS = ("test", "command", "inspection", "demo", "review", "metric")

# `AC1 [test] 陈述 → 目标`
_CRITERION_RE = re.compile(
    r"^\s*(?:[-*]\s*)?(AC\d+)\s*\[([A-Za-z_]+)\]\s*(.+?)\s*(?:→|->)\s*(.+?)\s*$"
)
_VAGUE_TARGETS = frozenset(
    {"见测试", "见用例", "待定", "tbd", "n/a", "na", "无", "同上", "略", "todo"}
)
_MIN_TEXT = 4


class SpecError(ValueError):
    """卡片文件不可读/不可解析（输入问题，不是内容问题）。"""


@dataclass(frozen=True)
class Criterion:
    id: str
    kind: str
    statement: str
    target: str

    def to_dict(self) -> dict[str, str]:
        return {"id": self.id, "kind": self.kind, "statement": self.statement, "target": self.target}


@dataclass(frozen=True)
class SpecReport:
    ok: bool
    card: str
    criteria: tuple[Criterion, ...] = ()
    invalid: tuple[str, ...] = ()
    missing_evidence: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()

    @property
    def counts_by_kind(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for item in self.criteria:
            counts[item.kind] = counts.get(item.kind, 0) + 1
        return counts

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "card": self.card,
            "criteria": [c.to_dict() for c in self.criteria],
            "counts_by_kind": self.counts_by_kind,
            "invalid": list(self.invalid),
            "missing_evidence": list(self.missing_evidence),
            "warnings": list(self.warnings),
        }


def parse_card_text(text: str, *, source: str = "<memory>") -> tuple[tuple[Criterion, ...], tuple[str, ...], tuple[str, ...]]:
    """返回 (criteria, invalid, warnings)。invalid 非空即不可用。"""
    criteria: list[Criterion] = []
    invalid: list[str] = []
    warnings: list[str] = []
    valid_ids: set[str] = set()

    for lineno, line in enumerate(text.splitlines(), 1):
        if "AC" not in line:
            continue
        match = _CRITERION_RE.match(line)
        if not match:
            # 看起来像验收标准但格式不合法 → 明确报错，不静默忽略
            if re.search(r"AC\d+", line):
                invalid.append(f"L{lineno}: 无法解析的验收标准行（需 `AC<n> [kind] 陈述 → 目标`）: {line.strip()[:80]}")
            continue
        ident, kind, statement, target = match.groups()
        kind = kind.strip().lower()
        statement = statement.strip()
        target = target.strip()
        if ident in valid_ids:
            invalid.append(f"L{lineno}: 验收标准 ID 重复: {ident}")
            continue
        if kind not in KINDS:
            invalid.append(f"L{lineno}: {ident} 的验证方式 `{kind}` 不在 {list(KINDS)} 内")
            continue
        if len(statement) < _MIN_TEXT:
            invalid.append(f"L{lineno}: {ident} 的陈述过短（<{_MIN_TEXT} 字）")
        if target.lower().strip(" .。") in _VAGUE_TARGETS:
            invalid.append(f"L{lineno}: {ident} 的目标是空话 `{target}`，必须具体到文件/命令/判据")
        elif len(target) < _MIN_TEXT:
            invalid.append(f"L{lineno}: {ident} 缺少可执行/可复核的目标")
        if kind == "metric" and not re.search(r"\d", statement + target):
            invalid.append(f"L{lineno}: {ident} 是 metric 类型但没有数值阈值: {target}")
        valid_ids.add(ident)
        criteria.append(Criterion(id=ident, kind=kind, statement=statement, target=target))

    if not criteria and not invalid:
        invalid.append("卡片没有任何验收标准（至少 1 条 `AC<n> [kind] 陈述 → 目标`）")
    if len(criteria) > 12:
        warnings.append(f"验收标准 {len(criteria)} 条偏多：建议合并同类项，避免把实现细节写成验收标准")
    if criteria and all(c.kind == "test" for c in criteria):
        warnings.append("全部标准都是 test：确认没有更适合 inspection/review/demo 的验收项")
    return tuple(criteria), tuple(invalid), tuple(warnings)


MAX_CARD_BYTES = 512 * 1024
MAX_EVIDENCE_BYTES = 1024 * 1024


def read_card(path: str | Path) -> tuple[tuple[Criterion, ...], tuple[str, ...], tuple[str, ...]]:
    file_path = Path(path)
    try:
        size = file_path.stat().st_size
    except OSError as exc:
        raise SpecError(f"无法读取需求卡 {file_path}: {exc}") from exc
    if size > MAX_CARD_BYTES:
        raise SpecError(f"需求卡超过 {MAX_CARD_BYTES // 1024}KB: {file_path}")
    try:
        text = file_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise SpecError(f"无法读取需求卡 {file_path}: {exc}") from exc
    return parse_card_text(text, source=str(file_path))


def _evidence_text(value: Any) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, Mapping):
        for key in ("evidence", "result", "note", "output"):
            inner = value.get(key)
            if isinstance(inner, str) and inner.strip():
                return inner.strip()
    return ""


def _test_evidence_problem(text: str) -> str:
    """test 类证据：必须能读出「通过」，且不得同时给出非零退出码或失败语义。"""
    low = text.lower()
    codes = [int(code) for code in re.findall(r"exit(?:\s*code)?\s*[:=]?\s*(-?\d+)", low)]
    if any(code != 0 for code in codes):
        return "test 证据含非零退出码（须 exit 0）"
    zero_failed = bool(re.search(r"\b0\s+(failed|failures?|errors?)\b", low))
    positive = bool(re.search(r"\bpassed\b|\bpass\b|通过|✓|\bok\b", low))
    negative = bool(re.search(r"\bfailed\b|\bfailure\b|\berror\b|✗|失败", low))
    if codes and codes[0] == 0:
        return ""
    if positive and (zero_failed or not negative):
        return ""
    if zero_failed and negative:
        # "0 failed" 单独出现不足以证明跑过；要求同时有 passed
        return "test 证据须含 passed / exit 0"
    return "test 证据须含退出码或通过语义（如 `exit 0` / `passed`）"


def check_evidence(
    criteria: tuple[Criterion, ...],
    evidence: Mapping[str, Any],
) -> tuple[bool, tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
    """证据覆盖校验：每条标准一条证据；test 类须含退出码/通过语义，metric 类须含数值。"""
    missing: list[str] = []
    problems: list[str] = []
    warnings: list[str] = []
    ids = {c.id for c in criteria}
    for criterion in criteria:
        text = _evidence_text(evidence.get(criterion.id))
        if not text:
            missing.append(criterion.id)
            continue
        if len(text) < 3:
            problems.append(f"{criterion.id}: 证据过短 `{text}`")
            continue
        if criterion.kind == "test":
            problem = _test_evidence_problem(text)
            if problem:
                problems.append(f"{criterion.id}: {problem}")
        if criterion.kind == "metric" and not re.search(r"\d", text):
            problems.append(f"{criterion.id}: metric 证据须含实测数值")
    extra = sorted(set(evidence) - ids)
    if extra:
        warnings.append(f"证据里出现卡片外的 ID: {extra}")
    return (not missing and not problems), tuple(missing), tuple(problems), tuple(warnings)


def load_evidence(path: str | Path) -> dict[str, Any]:
    file_path = Path(path)
    try:
        size = file_path.stat().st_size
    except OSError as exc:
        raise SpecError(f"无法读取证据文件 {file_path}: {exc}") from exc
    if size > MAX_EVIDENCE_BYTES:
        raise SpecError(f"证据文件超过 {MAX_EVIDENCE_BYTES // 1024}KB: {file_path}")
    try:
        raw = json.loads(file_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise SpecError(f"无法读取证据文件 {file_path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise SpecError(f"证据文件不是合法 JSON {file_path}: {exc}") from exc
    if not isinstance(raw, dict):
        raise SpecError("证据文件必须是 {AC<n>: 证据} 对象")
    return {str(k): v for k, v in raw.items()}


@dataclass
class SpecCheck:
    report: SpecReport
    evidence_problems: tuple[str, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict[str, Any]:
        data = self.report.to_dict()
        if self.evidence_problems:
            data["evidence_problems"] = list(self.evidence_problems)
            data["ok"] = False
        return data


def check(
    card_path: str | Path,
    *,
    evidence_path: str | Path | None = None,
) -> SpecCheck:
    criteria, invalid, warnings = read_card(card_path)
    missing: tuple[str, ...] = ()
    evidence_problems: tuple[str, ...] = ()
    merged_warnings = list(warnings)
    if evidence_path is not None and not invalid:
        evidence = load_evidence(evidence_path)
        _ok, missing, evidence_problems, extra_warnings = check_evidence(criteria, evidence)
        merged_warnings.extend(extra_warnings)
    report = SpecReport(
        ok=not invalid and not missing and not evidence_problems,
        card=str(card_path),
        criteria=criteria,
        invalid=tuple(invalid),
        missing_evidence=missing,
        warnings=tuple(merged_warnings),
    )
    return SpecCheck(report=report, evidence_problems=evidence_problems)
