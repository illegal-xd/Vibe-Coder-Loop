"""Verify 门禁：执行项目声明的验证命令，产出可核验证据。

事实源：``skills/vibe-coder-loop/engine/transition.md`` S9 出口
+ ``references/verify-profile.md``（画像格式）。

设计原则：
- **机器执行**：Agent 不能自报「测试通过」；证据由本模块跑命令产生。
- **声明即承诺**：项目声明了 verify 画像 → S9 出口必须全绿；未声明 → 记录
  ``unverified: no_profile`` 并告警（不阻断，避免无测试仓库被锁死）。
- **纯函数**：``run_profile`` 只返回证据 dict，不写状态；落盘由 transition 负责。
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Mapping

from runtime.exec.policy import parse_command_string
from runtime.exec.redact import redact_output
from runtime.exec.runner import ExecRequest, run as run_command

PROFILE_REL = Path(".vibe-kernel") / "verify.json"
CHECK_ORDER = ("typecheck", "lint", "test", "build")
DEFAULT_TIMEOUT_MS = 600_000
MAX_TAIL = 320
EVIDENCE_SCHEMA = 1


class ProfileError(ValueError):
    """画像不可用（缺失/结构非法）。"""


@dataclass(frozen=True)
class VerifyProfile:
    commands: dict[str, str]
    source: str
    timeout_ms: int = DEFAULT_TIMEOUT_MS
    cwd: str = "."
    fail_fast: bool = True

    @property
    def names(self) -> tuple[str, ...]:
        return tuple(name for name in CHECK_ORDER if name in self.commands)


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def parse_profile(raw: Any, *, source: str) -> VerifyProfile:
    if not isinstance(raw, Mapping):
        raise ProfileError(f"verify 画像必须是对象（来源: {source}）")
    commands_raw = raw.get("commands", raw)
    if not isinstance(commands_raw, Mapping):
        raise ProfileError(f"commands 必须是对象（来源: {source}）")
    commands: dict[str, str] = {}
    for name, cmd in commands_raw.items():
        if name.startswith("_") or name in ("timeout_seconds", "timeout_ms", "cwd", "fail_fast"):
            continue
        if not isinstance(cmd, str) or not cmd.strip():
            raise ProfileError(f"命令 {name} 必须是非空字符串（来源: {source}）")
        commands[str(name)] = cmd.strip()
    if not commands:
        raise ProfileError(f"verify 画像没有任何命令（来源: {source}）")
    unknown = sorted(set(commands) - set(CHECK_ORDER))
    if unknown:
        raise ProfileError(f"未知命令名 {unknown}；只接受 {list(CHECK_ORDER)}（来源: {source}）")

    timeout_ms = DEFAULT_TIMEOUT_MS
    seconds = raw.get("timeout_seconds")
    millis = raw.get("timeout_ms")
    if isinstance(seconds, bool) or isinstance(millis, bool):
        raise ProfileError("timeout_seconds / timeout_ms 必须是数字（布尔值不算）")
    if isinstance(seconds, (int, float)) and seconds > 0:
        timeout_ms = int(seconds * 1000)
    elif isinstance(millis, (int, float)) and millis > 0:
        timeout_ms = int(millis)
    cwd = raw.get("cwd", ".")
    if not isinstance(cwd, str) or not cwd:
        raise ProfileError("cwd 必须是相对路径字符串")
    # Windows: ntpath.isabs("/etc") is False, so a POSIX-style absolute path
    # would otherwise slip past the project-relative gate. Reject both forms.
    if os.path.isabs(cwd) or cwd.startswith(("/", "\\")) or ".." in Path(cwd).parts:
        raise ProfileError(f"cwd 必须是项目内相对路径（禁止绝对路径/..）: {cwd!r}")
    fail_fast = raw.get("fail_fast", True)
    if not isinstance(fail_fast, bool):
        raise ProfileError("fail_fast 必须是布尔值")
    return VerifyProfile(
        commands=commands,
        source=source,
        timeout_ms=timeout_ms,
        cwd=cwd,
        fail_fast=fail_fast,
    )


def load_profile_file(path: str | Path) -> VerifyProfile:
    file_path = Path(path)
    try:
        raw = json.loads(file_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ProfileError(f"无法读取 verify 画像 {file_path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ProfileError(f"verify 画像不是合法 JSON {file_path}: {exc}") from exc
    return parse_profile(raw, source=str(file_path))


def parse_profile_json(text: str) -> VerifyProfile:
    try:
        raw = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ProfileError(f"--profile 不是合法 JSON: {exc}") from exc
    return parse_profile(raw, source="--profile")


def repo_name(cwd: str | Path) -> str:
    """项目名：优先 git 顶层目录名，退化到 cwd 名。"""
    base = Path(cwd).resolve()
    try:
        proc = subprocess.run(
            ["git", "-C", str(base), "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            timeout=5,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return Path(proc.stdout.strip()).name
    except (OSError, subprocess.SubprocessError):
        pass
    return base.name


def resolve_profile(
    cwd: str | Path,
    *,
    explicit_file: str | Path | None = None,
    explicit_json: str | None = None,
    memory_value: str | None = None,
) -> VerifyProfile | None:
    """解析优先级：显式文件 > 显式 JSON > 项目 .vibe-kernel/verify.json > 记忆条目。"""
    base = Path(cwd).resolve()
    if explicit_file:
        return load_profile_file(explicit_file)
    if explicit_json:
        return parse_profile_json(explicit_json)
    project_file = base / PROFILE_REL
    if project_file.is_file():
        return load_profile_file(project_file)
    if memory_value and memory_value.strip():
        try:
            raw = json.loads(memory_value)
        except json.JSONDecodeError as exc:
            raise ProfileError(f"记忆条目 project:verify:{repo_name(base)} 不是合法 JSON: {exc}") from exc
        return parse_profile(raw, source=f"memory:project:verify:{repo_name(base)}")
    return None


def _tail(text: str) -> str:
    if not text:
        return ""
    redacted = redact_output(text).text
    redacted = " ".join(redacted.split())
    return redacted[-MAX_TAIL:]


def _digest(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:16]


def run_profile(
    profile: VerifyProfile,
    *,
    cwd: str | Path,
    loop: int = 0,
    stage: str = "S9",
    timeout_override_ms: int | None = None,
) -> dict[str, Any]:
    """顺序执行画像命令，返回证据 dict（不写状态）。"""
    base = Path(cwd).resolve() / profile.cwd
    started = _now_iso()
    checks: list[dict[str, Any]] = []
    failed: list[str] = []
    skipped: list[str] = []
    for name in profile.names:
        if failed and profile.fail_fast:
            skipped.append(name)
            continue
        cmd_text = profile.commands[name]
        entry: dict[str, Any] = {"name": name, "cmd": cmd_text, "ok": False, "exit_code": None}
        try:
            argv = parse_command_string(cmd_text)
        except ValueError as exc:
            entry["error"] = f"命令无法解析: {exc}"
            checks.append(entry)
            failed.append(name)
            continue
        if not argv:
            entry["error"] = "命令为空"
            checks.append(entry)
            failed.append(name)
            continue
        timeout_ms = timeout_override_ms or profile.timeout_ms
        try:
            result = run_command(
                ExecRequest(
                    cmd=argv,
                    cwd=str(base),
                    timeout_ms=timeout_ms,
                    stage=stage,
                    extra_allowlist=[argv[0]],
                )
            )
        except (OSError, ValueError) as exc:
            entry["error"] = str(exc)
            checks.append(entry)
            failed.append(name)
            continue
        combined = (result.stdout_head or "") + "\n" + (result.stderr_head or "")
        entry.update(
            {
                "ok": bool(result.ok),
                "exit_code": int(result.exit_code),
                "duration_ms": int(result.duration_ms),
                "fingerprint": result.fingerprint,
                "digest": _digest(combined),
                "output_tail": _tail(combined),
            }
        )
        if result.vc_code:
            entry["code"] = result.vc_code
        checks.append(entry)
        if not result.ok:
            failed.append(name)

    evidence: dict[str, Any] = {
        "schema": EVIDENCE_SCHEMA,
        "ok": not failed,
        "loop": int(loop),
        "project": str(Path(cwd).resolve()),
        "stage": stage,
        "profile_source": profile.source,
        "started_at": started,
        "finished_at": _now_iso(),
        "checks": checks,
        "failed": failed,
        "skipped": skipped,
    }
    return evidence


def validate_evidence(raw: Any) -> dict[str, Any]:
    """结构校验：手写 `{"ok": true}` 不得冒充机器证据。"""
    if not isinstance(raw, dict):
        raise ProfileError("验证证据必须是 JSON 对象")
    schema = raw.get("schema")
    if isinstance(schema, bool) or not isinstance(schema, int) or schema != EVIDENCE_SCHEMA:
        raise ProfileError(f"验证证据 schema 非法: {schema!r}（期望 {EVIDENCE_SCHEMA}）")
    if raw.get("ok") is not True:
        raise ProfileError("验证证据 ok 必须是布尔 true（不能是字符串/真值）")
    project = raw.get("project")
    if not isinstance(project, str) or not project:
        raise ProfileError("验证证据缺少 project")
    loop = raw.get("loop")
    if isinstance(loop, bool) or not isinstance(loop, int):
        raise ProfileError("验证证据缺少合法 loop")
    source = raw.get("profile_source")
    if not isinstance(source, str) or not source.strip():
        raise ProfileError("验证证据缺少 profile_source")
    checks = raw.get("checks")
    if not isinstance(checks, list) or not checks:
        raise ProfileError("验证证据 checks 必须是非空数组")
    for index, item in enumerate(checks):
        if not isinstance(item, dict):
            raise ProfileError(f"checks[{index}] 必须是对象")
        if not isinstance(item.get("name"), str) or not item["name"].strip():
            raise ProfileError(f"checks[{index}] 缺少 name")
        if item.get("ok") is not True:
            raise ProfileError(f"checks[{index}] ok 必须是布尔 true")
        exit_code = item.get("exit_code")
        if isinstance(exit_code, bool) or not isinstance(exit_code, int):
            raise ProfileError(f"checks[{index}] exit_code 必须是整数")
    if raw.get("failed"):
        raise ProfileError(f"验证证据 failed 非空: {raw.get('failed')!r}")
    return raw


def evidence_from_file(path: str | Path) -> dict[str, Any]:
    file_path = Path(path)
    try:
        raw = json.loads(file_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ProfileError(f"无法读取验证证据 {file_path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ProfileError(f"验证证据不是合法 JSON {file_path}: {exc}") from exc
    return validate_evidence(raw)


def summarize(evidence: Mapping[str, Any]) -> str:
    checks = evidence.get("checks") or []
    parts = []
    for item in checks:
        if not isinstance(item, Mapping):
            continue
        name = item.get("name", "?")
        code = item.get("exit_code")
        parts.append(f"{name}={'ok' if item.get('ok') else 'FAIL'}(exit {code})")
    status = "ok" if evidence.get("ok") else "FAILED"
    return f"verify {status}: " + ", ".join(parts)


@dataclass
class VerifyOutcome:
    evidence: dict[str, Any] = field(default_factory=dict)
    error: str = ""

    @property
    def ok(self) -> bool:
        return bool(self.evidence.get("ok")) and not self.error
