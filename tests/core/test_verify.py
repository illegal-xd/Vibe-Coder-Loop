"""Verify 门禁：画像解析 + 机器执行 + S9→S10 证据门禁。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from runtime.core import WorkflowCore
from runtime.core.verify import (
    ProfileError,
    parse_profile,
    parse_profile_json,
    resolve_profile,
    run_profile,
)

REPO = Path(__file__).resolve().parents[2]


def _run(args: list[str], *, env: dict[str, str] | None = None, cwd: Path | None = None):
    return subprocess.run(
        [sys.executable, "-m", "runtime.core", *args],
        cwd=cwd or REPO,
        capture_output=True,
        text=True,
        env=env or {**os.environ},
    )


class ProfileTests(unittest.TestCase):
    def test_flat_and_nested_form_are_equivalent(self) -> None:
        flat = parse_profile({"test": "pytest -q"}, source="flat")
        nested = parse_profile({"commands": {"test": "pytest -q"}}, source="nested")
        self.assertEqual(flat.commands, nested.commands)

    def test_unknown_command_name_is_rejected(self) -> None:
        with self.assertRaises(ProfileError):
            parse_profile({"commands": {"deploy": "make deploy"}}, source="x")

    def test_empty_commands_is_rejected(self) -> None:
        with self.assertRaises(ProfileError):
            parse_profile({"commands": {}}, source="x")

    def test_timeout_and_cwd(self) -> None:
        profile = parse_profile(
            {"commands": {"test": "pytest"}, "timeout_seconds": 3, "cwd": "sub", "fail_fast": False},
            source="x",
        )
        self.assertEqual(profile.timeout_ms, 3000)
        self.assertEqual(profile.cwd, "sub")
        self.assertFalse(profile.fail_fast)

    def test_cwd_must_stay_inside_project(self) -> None:
        with self.assertRaises(ProfileError):
            parse_profile({"commands": {"test": "pytest"}, "cwd": "../outside"}, source="x")
        with self.assertRaises(ProfileError):
            parse_profile({"commands": {"test": "pytest"}, "cwd": "/etc"}, source="x")

    def test_resolve_priority_project_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".vibe-kernel").mkdir()
            (root / ".vibe-kernel" / "verify.json").write_text(
                json.dumps({"commands": {"test": "python3 -c \"print(1)\""}}), encoding="utf-8"
            )
            profile = resolve_profile(root)
            self.assertIsNotNone(profile)
            self.assertIn("test", profile.commands)  # type: ignore[union-attr]

    def test_resolve_memory_value(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            profile = resolve_profile(
                tmp, memory_value=json.dumps({"commands": {"lint": "python3 -c \"print(1)\""}})
            )
            self.assertIsNotNone(profile)
            self.assertEqual(profile.source, f"memory:project:verify:{Path(tmp).name}")  # type: ignore[union-attr]


class RunProfileTests(unittest.TestCase):
    def _profile(self, cmd: str):
        return parse_profile({"commands": {"test": cmd}}, source="test")

    def test_passing_command_produces_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            evidence = run_profile(self._profile("python3 -c \"print('ok')\""), cwd=tmp, loop=2)
        self.assertTrue(evidence["ok"])
        self.assertEqual(evidence["loop"], 2)
        self.assertEqual(evidence["checks"][0]["exit_code"], 0)
        self.assertTrue(evidence["checks"][0]["digest"].startswith("sha256:"))

    def test_failing_command_marks_failed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            evidence = run_profile(
                self._profile("python3 -c \"import sys; sys.exit(3)\""), cwd=tmp, loop=1
            )
        self.assertFalse(evidence["ok"])
        self.assertEqual(evidence["failed"], ["test"])
        self.assertEqual(evidence["checks"][0]["exit_code"], 3)

    def test_fail_fast_skips_remaining(self) -> None:
        profile = parse_profile(
            {
                "commands": {
                    "lint": "python3 -c \"import sys; sys.exit(1)\"",
                    "test": "python3 -c \"print(2)\"",
                }
            },
            source="test",
        )
        with tempfile.TemporaryDirectory() as tmp:
            evidence = run_profile(profile, cwd=tmp)
        self.assertEqual(evidence["failed"], ["lint"])
        self.assertEqual(evidence["skipped"], ["test"])


class EvidenceValidationTests(unittest.TestCase):
    def test_missing_schema_rejected(self) -> None:
        from runtime.core.verify import validate_evidence

        with self.assertRaises(ProfileError):
            validate_evidence({"ok": True})

    def test_valid_evidence_accepted(self) -> None:
        from runtime.core.verify import validate_evidence

        raw = {
            "schema": 1,
            "ok": True,
            "loop": 2,
            "project": "/tmp/x",
            "profile_source": ".vibe-kernel/verify.json",
            "checks": [{"name": "test", "ok": True, "exit_code": 0}],
        }
        self.assertIs(validate_evidence(raw), raw)

    def test_failed_entry_rejected(self) -> None:
        from runtime.core.verify import validate_evidence

        raw = {
            "schema": 1,
            "ok": True,
            "loop": 2,
            "project": "/tmp/x",
            "profile_source": "x",
            "checks": [{"name": "test", "ok": False, "exit_code": 1}],
        }
        with self.assertRaises(ProfileError):
            validate_evidence(raw)


class TransitionGateTests(unittest.TestCase):
    """S9→S10：声明了画像就必须有机器证据，且证据必须属于当前 Loop。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name) / "proj"
        self.root.mkdir()
        (self.root / ".git").mkdir()
        self.home = Path(self._tmp.name) / "home"
        self.home.mkdir()
        self.env = {**os.environ, "HOME": str(self.home)}
        self._seed_to_s9()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _t(self, to: str, *extra: str) -> subprocess.CompletedProcess[str]:
        return _run(["transition", "--cwd", str(self.root), "--to", to, *extra], env=self.env)

    def _seed_to_s9(self) -> None:
        steps = [
            ("S1", []),
            ("S2", []),
            ("S4", []),
            ("S5", ["--level", "2"]),
            ("S6", []),
            ("S7", []),
            ("S8", []),
            ("S9", []),
        ]
        for target, extra in steps:
            proc = self._t(target, *extra)
            self.assertEqual(proc.returncode, 0, f"{target}: {proc.stdout}{proc.stderr}")
        # 项目声明 verify 画像
        (self.root / ".vibe-kernel").mkdir()
        (self.root / ".vibe-kernel" / "verify.json").write_text(
            json.dumps({"commands": {"test": "python3 -c \"print('ok')\""}}), encoding="utf-8"
        )

    def test_cli_auto_runs_verify_when_profile_present(self) -> None:
        # CLI 在 S9→S10 自动执行画像：Agent 不需要记得传 --verify
        proc = self._t("S10")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["verify"]["ok"])

    def test_core_gate_rejects_missing_evidence(self) -> None:
        # 绕过 CLI 直接调 API：声明了画像却没有证据 → fail-closed
        core = WorkflowCore(self.root, env=self.env)
        result = core.transition("S10", verify_required=True)
        self.assertFalse(result.ok)
        self.assertEqual(result.code, "VERIFY_FAILED")

    def test_s9_to_s10_with_verify_runs_and_passes(self) -> None:
        proc = self._t("S10", "--verify")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["verify"]["ok"])
        state = json.loads(_run(["get-state", "--cwd", str(self.root)], env=self.env).stdout)
        self.assertEqual(state["phase"], "S10 Review")

    def test_failing_verify_blocks_transition(self) -> None:
        (self.root / ".vibe-kernel" / "verify.json").write_text(
            json.dumps({"commands": {"test": "python3 -c \"import sys; sys.exit(9)\""}}),
            encoding="utf-8",
        )
        proc = self._t("S10", "--verify")
        self.assertEqual(proc.returncode, 4)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["code"], "VERIFY_FAILED")
        state = json.loads(_run(["get-state", "--cwd", str(self.root)], env=self.env).stdout)
        self.assertEqual(state["phase"], "S9 Test")

    def test_no_profile_allows_transition(self) -> None:
        (self.root / ".vibe-kernel" / "verify.json").unlink()
        proc = self._t("S10")
        self.assertEqual(proc.returncode, 0, proc.stdout)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["ok"])

    def _evidence(self, **overrides):
        evidence = {
            "schema": 1,
            "ok": True,
            "loop": 1,
            "project": str(self.root.resolve()),
            "profile_source": str(self.root / ".vibe-kernel" / "verify.json"),
            "checks": [{"name": "test", "ok": True, "exit_code": 0}],
            "failed": [],
        }
        evidence.update(overrides)
        path = Path(self._tmp.name) / "ev.json"
        path.write_text(json.dumps(evidence), encoding="utf-8")
        return path

    def test_foreign_project_evidence_is_rejected(self) -> None:
        path = self._evidence(project="/tmp/some-other-project")
        proc = self._t("S10", "--verify-file", str(path))
        self.assertEqual(proc.returncode, 4)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["code"], "VERIFY_FAILED")
        self.assertIn("其他项目", payload.get("message", ""))

    def test_stale_evidence_from_previous_loop_is_rejected(self) -> None:
        path = self._evidence(loop=0)
        proc = self._t("S10", "--verify-file", str(path))
        self.assertEqual(proc.returncode, 4)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["code"], "VERIFY_FAILED")
        self.assertIn("Loop", payload.get("message", ""))

    def test_hand_written_evidence_is_rejected(self) -> None:
        # 回归：评审实测的绕过载荷（ok 为字符串 + 空 check）
        path = Path(self._tmp.name) / "hand.json"
        path.write_text(json.dumps({"ok": "false", "checks": [{}]}), encoding="utf-8")
        proc = self._t("S10", "--verify-file", str(path))
        self.assertEqual(proc.returncode, 4)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["code"], "VERIFY_FAILED")

    def test_failed_check_entry_is_rejected(self) -> None:
        path = self._evidence(checks=[{"name": "test", "ok": True, "exit_code": 1}])
        proc = self._t("S10", "--verify-file", str(path))
        self.assertEqual(proc.returncode, 4)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["code"], "VERIFY_FAILED")

    def test_non_bool_ok_is_rejected(self) -> None:
        path = self._evidence(ok="true")
        proc = self._t("S10", "--verify-file", str(path))
        self.assertEqual(proc.returncode, 4)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["code"], "VERIFY_FAILED")


if __name__ == "__main__":
    unittest.main()
