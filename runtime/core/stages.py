"""阶段价值契约：每个阶段产出什么、被谁消费、哪些产物是重复劳动。

事实源：
- 人读：``docs/audits/stage-value-2026-12-11.md``（审计结论与取舍理由）
- 机器：``skills/vibe-coder-loop/stage_contract.json``（本模块的输入）

设计约束（用户四条约束之一）：**不靠减少阶段解决问题**，而是回答
「这个阶段有没有产出被下游消费的东西」与「两个阶段是不是在做同一件事」。
审计只做机械判定：产物有没有消费者、同一产物是否被多个阶段生产、
重复产物的归属是否声明、阶段是否可达。不评价阶段内容的写作质量。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Mapping

STAGE_CODES = tuple(f"S{i}" for i in range(15))
# 非阶段消费者：S13 的产物交给用户/下一轮，S0 无下游。审计时视为合法消费者。
EXTERNAL_CONSUMERS = frozenset({"USER", "NEXT_LOOP"})
_REQUIRED_STAGE_KEYS = ("code", "label", "purpose", "produces", "consumed_by")


class ContractError(ValueError):
    """契约文件本身不可解析/结构非法（fail-closed）。"""


@dataclass(frozen=True)
class StageSpec:
    code: str
    label: str
    purpose: str
    produces: tuple[str, ...]
    consumed_by: tuple[str, ...]
    skip_when: str | None = None
    value: str = "medium"
    duplicates: tuple[str, ...] = ()


@dataclass(frozen=True)
class Contract:
    path: Path
    version: int
    stages: tuple[StageSpec, ...]
    resolutions: Mapping[str, str] = field(default_factory=dict)

    def stage(self, code: str) -> StageSpec | None:
        for item in self.stages:
            if item.code == code:
                return item
        return None

    @property
    def codes(self) -> tuple[str, ...]:
        return tuple(item.code for item in self.stages)


@dataclass(frozen=True)
class AuditDrift:
    kind: str
    detail: str

    def to_dict(self) -> dict[str, str]:
        return {"kind": self.kind, "detail": self.detail}


@dataclass(frozen=True)
class AuditReport:
    ok: bool
    checks: int
    drifts: tuple[AuditDrift, ...] = ()
    warnings: tuple[str, ...] = ()
    matrix: tuple[dict[str, Any], ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "checks": self.checks,
            "drifts": [d.to_dict() for d in self.drifts],
            "warnings": list(self.warnings),
            "matrix": [dict(row) for row in self.matrix],
        }


def _expect_mapping(value: Any, where: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        raise ContractError(f"{where} 必须是对象，得到 {type(value).__name__}")
    return value


def _expect_str_list(value: Any, where: str, *, allow_empty: bool = True) -> tuple[str, ...]:
    if not isinstance(value, list):
        raise ContractError(f"{where} 必须是数组")
    out: list[str] = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise ContractError(f"{where} 含非法项: {item!r}")
        out.append(item.strip())
    if not out and not allow_empty:
        raise ContractError(f"{where} 不得为空")
    # 同一阶段内重复声明同一产物不算「跨阶段重复劳动」；去重保序。
    return tuple(dict.fromkeys(out))


def _expect_text(value: Any, where: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ContractError(f"{where} 必须是非空字符串")
    return value


def load_contract(path: str | Path) -> Contract:
    """读取并做结构校验（不判断语义）。结构非法 → ContractError（fail-closed）。"""
    file_path = Path(path)
    try:
        raw = json.loads(file_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ContractError(f"无法读取契约文件 {file_path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError(f"契约文件不是合法 JSON {file_path}: {exc}") from exc

    data = _expect_mapping(raw, "根对象")
    version = data.get("version", 1)
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise ContractError(f"version 必须是正整数，得到 {version!r}")
    stages_raw = data.get("stages")
    if not isinstance(stages_raw, list) or not stages_raw:
        raise ContractError("stages 必须是非空数组")

    stages: list[StageSpec] = []
    for index, item in enumerate(stages_raw):
        where = f"stages[{index}]"
        spec = _expect_mapping(item, where)
        for key in _REQUIRED_STAGE_KEYS:
            if key not in spec:
                raise ContractError(f"{where} 缺少字段 {key}")
        code = spec["code"]
        if not isinstance(code, str) or code not in STAGE_CODES:
            raise ContractError(f"{where}.code 非法: {code!r}")
        label = _expect_text(spec["label"], f"{where}.label")
        purpose = _expect_text(spec["purpose"], f"{where}.purpose")
        produces = _expect_str_list(spec["produces"], f"{where}.produces")
        consumed_by = _expect_str_list(spec["consumed_by"], f"{where}.consumed_by")
        skip_when = spec.get("skip_when")
        if skip_when is not None and not isinstance(skip_when, str):
            raise ContractError(f"{where}.skip_when 必须是字符串或 null")
        value = spec.get("value", "medium")
        if value not in ("high", "medium", "low"):
            raise ContractError(f"{where}.value 必须是 high/medium/low，得到 {value!r}")
        duplicates = _expect_str_list(spec.get("duplicates", []), f"{where}.duplicates")
        stages.append(
            StageSpec(
                code=code,
                label=label,
                purpose=purpose,
                produces=produces,
                consumed_by=consumed_by,
                skip_when=skip_when,
                value=str(value),
                duplicates=duplicates,
            )
        )

    resolutions_raw = data.get("resolutions", {})
    resolutions = _expect_mapping(resolutions_raw, "resolutions")
    cleaned: dict[str, str] = {}
    for artifact, owner in resolutions.items():
        if not isinstance(artifact, str) or not isinstance(owner, str):
            raise ContractError("resolutions 的键与值都必须是字符串")
        cleaned[artifact.strip()] = owner.strip()

    return Contract(path=file_path, version=version, stages=tuple(stages), resolutions=cleaned)


def reachable_stages(legal_transitions: Mapping[str, Iterable[str]]) -> set[str]:
    """从 S0 出发按合法后继做可达性遍历（PAUSE/RESUME/非阶段目标忽略）。"""
    seen: set[str] = set()
    stack = ["S0"]
    while stack:
        code = stack.pop()
        if code in seen:
            continue
        seen.add(code)
        for nxt in legal_transitions.get(code, ()):
            if isinstance(nxt, str) and nxt in STAGE_CODES and nxt not in seen:
                stack.append(nxt)
    return seen


def audit(
    contract: Contract,
    *,
    legal_transitions: Mapping[str, Iterable[str]] | None = None,
    level_stages: Iterable[str] | None = None,
    require_all_stages: bool = True,
) -> AuditReport:
    """机械审计：产物消费者 / 重复产物归属 / 阶段可达 / 分级阶段集合法。"""
    checks = 0
    drifts: list[AuditDrift] = []
    warnings: list[str] = []

    # 1. 阶段码唯一且覆盖 S0–S14
    checks += 1
    codes = contract.codes
    if len(set(codes)) != len(codes):
        duplicated = sorted({c for c in codes if codes.count(c) > 1})
        drifts.append(AuditDrift("duplicate-stage", f"阶段码重复: {duplicated}"))
    if require_all_stages:
        missing = [code for code in STAGE_CODES if code not in codes]
        if missing:
            drifts.append(AuditDrift("missing-stage", f"契约缺少阶段: {missing}"))

    # 2. 消费者必须是已知阶段（或 USER / NEXT_LOOP）
    checks += 1
    known = set(codes)
    for spec in contract.stages:
        for consumer in spec.consumed_by:
            if consumer not in known and consumer not in EXTERNAL_CONSUMERS:
                drifts.append(
                    AuditDrift("unknown-consumer", f"{spec.code}.consumed_by 含未知阶段 {consumer}")
                )

    # 3. 产物必须有消费者（S0/S14 面向用户，允许无下游）
    checks += 1
    for spec in contract.stages:
        if spec.code in ("S0", "S14"):
            continue
        if not spec.produces:
            drifts.append(AuditDrift("no-artifact", f"{spec.code} 未声明任何产物（死阶段候选）"))
        if not spec.consumed_by:
            drifts.append(
                AuditDrift("no-consumer", f"{spec.code} 的产物没有下游消费者（价值无法证明）")
            )

    # 4. 同一产物被多个阶段生产 → 必须显式声明归属
    checks += 1
    producers: dict[str, list[str]] = {}
    for spec in contract.stages:
        for artifact in dict.fromkeys(spec.produces):
            producers.setdefault(artifact, []).append(spec.code)
    for artifact, owners in producers.items():
        if len(owners) > 1:
            owner = contract.resolutions.get(artifact)
            if owner is None:
                drifts.append(
                    AuditDrift(
                        "duplicate-work",
                        f"产物 {artifact} 由多个阶段生产 {owners}，且未在 resolutions 声明归属",
                    )
                )
            elif owner not in owners:
                drifts.append(
                    AuditDrift(
                        "duplicate-work",
                        f"产物 {artifact} 的归属 {owner} 不在生产者 {owners} 中",
                    )
                )
    for artifact, owner in contract.resolutions.items():
        if artifact not in producers:
            warnings.append(f"resolutions 声明了未出现的产物 {artifact}（可能已下线）")
        elif len(producers[artifact]) == 1 and producers[artifact][0] != owner:
            warnings.append(
                f"产物 {artifact} 只有一个生产者 {producers[artifact][0]}，归属声明 {owner} 未生效"
            )

    # 5. 阶段可达性（E 类 Investigation 那类「有定义无入边」的机器兜底）
    checks += 1
    if legal_transitions is not None:
        reachable = reachable_stages(legal_transitions)
        unreachable = [code for code in codes if code not in reachable]
        if unreachable:
            drifts.append(AuditDrift("unreachable", f"从 S0 不可达的阶段: {unreachable}"))

    # 6. 分级阶段集必须是契约阶段子集
    checks += 1
    if level_stages is not None:
        extra = sorted({code for code in level_stages if code not in known})
        if extra:
            drifts.append(AuditDrift("level-unknown", f"分级阶段集含契约外阶段: {extra}"))

    matrix = tuple(
        {
            "code": spec.code,
            "label": spec.label,
            "value": spec.value,
            "produces": list(spec.produces),
            "consumed_by": list(spec.consumed_by),
            "skip_when": spec.skip_when,
            "duplicates": list(spec.duplicates),
        }
        for spec in contract.stages
    )
    return AuditReport(
        ok=not drifts,
        checks=checks,
        drifts=tuple(drifts),
        warnings=tuple(warnings),
        matrix=matrix,
    )
