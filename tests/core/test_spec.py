"""Requirement Card 校验（runtime.core.spec / CLI spec-check）。

关键约束回归：**每条标准只要有验证方式即可，不要求每条都是测试代码**。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from runtime.core.spec import SpecError, check, parse_card_text

REPO = Path(__file__).resolve().parents[2]

CARD = """# 需求卡

## 目标
离线时仍可打开最近访问的页面。

## 验收标准
AC1 [test] 离线打开上次缓存页面 → tests/e2e/test_offline.py::test_cached_open
AC2 [command] 生产构建无错误 → npm run build
AC3 [inspection] 归档旧组件带可溯源版本 → 检查 diff 中 @Iteration 注释
AC4 [metric] 首屏 LCP 不超过 2.5s → lighthouse --preset=perf
AC5 [review] 新接口命名与既有模块一致 → 比对 src/api/*
AC6 [demo] 设置页可关闭同步 → 操作步骤见附录

## 假设
- A1 缓存层可复用 → 验证：读 src/cache/*.ts → 状态：pending
"""


def _write(tmp: str, name: str, text: str) -> Path:
    path = Path(tmp) / name
    path.write_text(text, encoding="utf-8")
    return path


class ParseTests(unittest.TestCase):
    def test_mixed_kinds_are_valid(self) -> None:
        criteria, invalid, warnings = parse_card_text(CARD)
        self.assertEqual(invalid, ())
        self.assertEqual([c.id for c in criteria], ["AC1", "AC2", "AC3", "AC4", "AC5", "AC6"])
        self.assertEqual({c.kind for c in criteria}, {"test", "command", "inspection", "metric", "review", "demo"})
        self.assertEqual(warnings, ())

    def test_non_test_criteria_only_is_valid(self) -> None:
        # 用户约束：不强制每条验收标准变成测试代码
        text = """## 验收标准
AC1 [inspection] 注释风格与页面一致 → 对照 src/pages/a.vue
AC2 [demo] 用户可完成支付 → 演示步骤见附录
AC3 [review] 分层符合现有结构 → S10 逐条比对
"""
        criteria, invalid, _ = parse_card_text(text)
        self.assertEqual(invalid, ())
        self.assertEqual(len(criteria), 3)
        self.assertTrue(all(c.kind != "test" for c in criteria))

    def test_missing_criteria_is_invalid(self) -> None:
        _, invalid, _ = parse_card_text("## 目标\n做一个页面\n")
        self.assertTrue(any("没有任何验收标准" in item for item in invalid))

    def test_unknown_kind_is_invalid(self) -> None:
        _, invalid, _ = parse_card_text("AC1 [vibes] 感觉符合预期 → 看一下\n")
        self.assertTrue(any("不在" in item for item in invalid))

    def test_vague_target_is_invalid(self) -> None:
        _, invalid, _ = parse_card_text("AC1 [test] 功能正常 → 见测试\n")
        self.assertTrue(any("空话" in item for item in invalid))

    def test_metric_without_threshold_is_invalid(self) -> None:
        _, invalid, _ = parse_card_text("AC1 [metric] 首屏性能达标 → lighthouse 跑一下\n")
        self.assertTrue(any("数值阈值" in item for item in invalid))

    def test_duplicate_id_first_invalid_does_not_block_valid_second(self) -> None:
        # 评审发现：先登记 ID 再校验 kind，会把「首个非法、第二个合法」误报成重复
        text = "AC1 [bogus] 非法类型 → tests/a.py::t\nAC1 [test] 合法项 → tests/b.py::t\n"
        criteria, invalid, _ = parse_card_text(text)
        self.assertEqual(len(criteria), 1)
        self.assertFalse(any("重复" in item for item in invalid))
        self.assertTrue(any("不在" in item for item in invalid))

    def test_duplicate_id_is_invalid(self) -> None:
        text = "AC1 [test] 验收甲项 → tests/a.py::t\nAC1 [test] 验收乙项 → tests/b.py::t\n"
        _, invalid, _ = parse_card_text(text)
        self.assertTrue(any("重复" in item for item in invalid))

    def test_malformed_ac_line_is_reported(self) -> None:
        _, invalid, _ = parse_card_text("AC1 测试一下\n")
        self.assertTrue(any("无法解析" in item for item in invalid))

    def test_too_many_criteria_warns(self) -> None:
        lines = "\n".join(f"AC{i} [test] 验收项 {i} 的行为 → tests/t.py::t{i}" for i in range(1, 15))
        _, invalid, warnings = parse_card_text(lines)
        self.assertEqual(invalid, ())
        self.assertTrue(any("偏多" in w for w in warnings))


class EvidenceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.card = self.dir / "card.md"
        self.card.write_text(CARD, encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _evidence(self, data: dict) -> Path:
        path = self.dir / "evidence.json"
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return path

    def test_full_evidence_passes(self) -> None:
        ev = self._evidence(
            {
                "AC1": "pytest ... → exit 0",
                "AC2": "npm run build → exit 0",
                "AC3": "diff src/old.vue:12 有 @Iteration: [v3]",
                "AC4": "lighthouse LCP=2.1s",
                "AC5": "S10 记录：命名与 user.ts 一致",
                "AC6": "demo/settings.mov",
            }
        )
        result = check(self.card, evidence_path=ev)
        self.assertTrue(result.report.ok, result.to_dict())

    def test_missing_evidence_is_reported(self) -> None:
        ev = self._evidence({"AC1": "exit 0"})
        result = check(self.card, evidence_path=ev)
        self.assertFalse(result.report.ok)
        self.assertIn("AC2", result.report.missing_evidence)

    def test_failed_with_exit_one_is_rejected(self) -> None:
        # 评审实测：旧正则把 "failed, exit code 1" 当通过
        ev = self._evidence(
            {
                "AC1": "pytest failed, exit code 1",
                "AC2": "exit 0",
                "AC3": "ok",
                "AC4": "LCP=2.1s",
                "AC5": "ok",
                "AC6": "ok",
            }
        )
        result = check(self.card, evidence_path=ev)
        self.assertFalse(result.report.ok)
        self.assertTrue(any("AC1" in p for p in result.evidence_problems))

    def test_passed_zero_failed_is_accepted(self) -> None:
        ev = self._evidence(
            {
                "AC1": "5 passed, 0 failed",
                "AC2": "exit 0",
                "AC3": "diff 第 12 行符合",
                "AC4": "LCP=2.1s",
                "AC5": "S10 记录：命名一致",
                "AC6": "demo/settings.mov",
            }
        )
        result = check(self.card, evidence_path=ev)
        self.assertTrue(result.report.ok, result.to_dict())

    def test_extra_evidence_ids_warn(self) -> None:
        ev = self._evidence(
            {
                "AC1": "exit 0",
                "AC2": "exit 0",
                "AC3": "diff 第 12 行符合",
                "AC4": "LCP=2.1s",
                "AC5": "S10 记录：命名一致",
                "AC6": "demo/settings.mov",
                "AC9": "多余",
            }
        )
        result = check(self.card, evidence_path=ev)
        self.assertTrue(result.report.ok)
        self.assertTrue(any("AC9" in w for w in result.report.warnings))

    def test_test_evidence_requires_pass_semantics(self) -> None:
        ev = self._evidence(
            {
                "AC1": "跑过了",
                "AC2": "exit 0",
                "AC3": "ok",
                "AC4": "LCP=2.1s",
                "AC5": "ok",
                "AC6": "ok",
            }
        )
        result = check(self.card, evidence_path=ev)
        self.assertFalse(result.report.ok)
        self.assertTrue(any("AC1" in p for p in result.evidence_problems))

    def test_metric_evidence_requires_number(self) -> None:
        ev = self._evidence(
            {
                "AC1": "exit 0",
                "AC2": "exit 0",
                "AC3": "ok",
                "AC4": "很快",
                "AC5": "ok",
                "AC6": "ok",
            }
        )
        result = check(self.card, evidence_path=ev)
        self.assertFalse(result.report.ok)
        self.assertTrue(any("AC4" in p for p in result.evidence_problems))


class CliTests(unittest.TestCase):
    def _run(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-m", "runtime.core", *args],
            cwd=REPO,
            capture_output=True,
            text=True,
            env={**os.environ},
        )

    def test_cli_valid_card_exit_zero(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            card = _write(tmp, "card.md", CARD)
            proc = self._run(["spec-check", "--file", str(card)])
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            payload = json.loads(proc.stdout)
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["counts_by_kind"]["test"], 1)

    def test_cli_invalid_card_exit_three(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            card = _write(tmp, "card.md", "AC1 [test] 功能正常 → 见测试\n")
            proc = self._run(["spec-check", "--file", str(card)])
            self.assertEqual(proc.returncode, 3)
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["code"], "SPEC_CARD_INVALID")

    def test_cli_missing_card_exit_four(self) -> None:
        proc = self._run(["spec-check", "--file", "/nonexistent/card.md"])
        self.assertEqual(proc.returncode, 4)

    def test_cli_evidence_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            card = _write(tmp, "card.md", "AC1 [inspection] 注释符合规范 → 检查 diff\n")
            ev = _write(tmp, "ev.json", json.dumps({"AC1": "diff 第 12 行符合"}, ensure_ascii=False))
            proc = self._run(["spec-check", "--file", str(card), "--evidence-file", str(ev)])
            self.assertEqual(proc.returncode, 0, proc.stdout)


if __name__ == "__main__":
    unittest.main()
