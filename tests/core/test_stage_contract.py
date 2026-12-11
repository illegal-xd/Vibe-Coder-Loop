"""阶段价值契约审计（runtime.core.stages / CLI stage-audit）。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from runtime.core.stages import (
    Contract,
    ContractError,
    StageSpec,
    audit,
    load_contract,
    reachable_stages,
)

REPO = Path(__file__).resolve().parents[2]
SKILL = REPO / "skills" / "vibe-coder-loop"
CONTRACT = SKILL / "stage_contract.json"


def _load() -> Contract:
    return load_contract(CONTRACT)


def _spec(code: str, produces: list[str], consumed_by: list[str]) -> StageSpec:
    return StageSpec(code=code, label=code, purpose="t", produces=tuple(produces), consumed_by=tuple(consumed_by))


class ContractShapeTests(unittest.TestCase):
    def test_repository_contract_is_valid(self) -> None:
        contract = _load()
        report = audit(contract)
        self.assertTrue(report.ok, [d.to_dict() for d in report.drifts])
        self.assertGreaterEqual(report.checks, 6)
        self.assertEqual(len(report.matrix), 15)

    def test_contract_rejects_unknown_stage_code(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "c.json"
            path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "stages": [
                            {
                                "code": "S99",
                                "label": "x",
                                "purpose": "x",
                                "produces": [],
                                "consumed_by": [],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(ContractError):
                load_contract(path)

    def test_contract_rejects_missing_field(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "c.json"
            path.write_text(
                json.dumps({"version": 1, "stages": [{"code": "S1", "label": "x"}]}),
                encoding="utf-8",
            )
            with self.assertRaises(ContractError):
                load_contract(path)


class AuditRuleTests(unittest.TestCase):
    def _base(self) -> Contract:
        return Contract(
            path=CONTRACT,
            version=1,
            stages=(
                _spec("S0", [], []),
                _spec("S1", ["goal"], ["S2"]),
                _spec("S2", ["facts"], ["S13"]),
                _spec("S13", ["summary"], ["USER"]),
            ),
            resolutions={},
        )

    def test_missing_consumer_detected(self) -> None:
        contract = self._base()
        stages = list(contract.stages)
        stages[1] = replace(stages[1], consumed_by=())
        report = audit(replace(contract, stages=tuple(stages)), require_all_stages=False)
        self.assertFalse(report.ok)
        self.assertTrue(any(d.kind == "no-consumer" and "S1" in d.detail for d in report.drifts))

    def test_duplicate_work_without_resolution_detected(self) -> None:
        contract = self._base()
        stages = list(contract.stages)
        stages[2] = replace(stages[2], produces=("goal", "facts"))
        report = audit(replace(contract, stages=tuple(stages)), require_all_stages=False)
        self.assertFalse(report.ok)
        self.assertTrue(any(d.kind == "duplicate-work" and "goal" in d.detail for d in report.drifts))

    def test_duplicate_work_with_resolution_is_accepted(self) -> None:
        contract = self._base()
        stages = list(contract.stages)
        stages[2] = replace(stages[2], produces=("goal", "facts"))
        report = audit(replace(contract, stages=tuple(stages), resolutions={"goal": "S1"}), require_all_stages=False)
        self.assertTrue(report.ok, [d.to_dict() for d in report.drifts])

    def test_artifact_repeated_inside_one_stage_is_not_duplicate_work(self) -> None:
        contract = self._base()
        stages = list(contract.stages)
        stages[1] = replace(stages[1], produces=("goal", "goal"))
        report = audit(replace(contract, stages=tuple(stages)), require_all_stages=False)
        self.assertTrue(report.ok, [d.to_dict() for d in report.drifts])

    def test_label_must_be_string(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "c.json"
            path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "stages": [
                            {
                                "code": "S1",
                                "label": {"nested": 1},
                                "purpose": "x",
                                "produces": [],
                                "consumed_by": [],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(ContractError):
                load_contract(path)

    def test_resolution_owner_must_be_producer(self) -> None:
        contract = self._base()
        stages = list(contract.stages)
        stages[2] = replace(stages[2], produces=("goal", "facts"))
        report = audit(replace(contract, stages=tuple(stages), resolutions={"goal": "S13"}), require_all_stages=False)
        self.assertFalse(report.ok)
        self.assertTrue(any(d.kind == "duplicate-work" for d in report.drifts))

    def test_unreachable_stage_detected(self) -> None:
        contract = self._base()
        legal = {"S0": {"S1"}, "S1": {"S2"}, "S2": {"S13"}}
        report = audit(contract, legal_transitions=legal, require_all_stages=False)
        # S13 可达；人为加一个无边阶段验证检出
        stages = list(contract.stages) + [_spec("S3", ["card"], ["S13"])]
        report = audit(replace(contract, stages=tuple(stages)), legal_transitions=legal, require_all_stages=False)
        self.assertFalse(report.ok)
        self.assertTrue(any(d.kind == "unreachable" and "S3" in d.detail for d in report.drifts))

    def test_external_consumer_is_allowed(self) -> None:
        report = audit(self._base(), require_all_stages=False)
        self.assertTrue(report.ok, [d.to_dict() for d in report.drifts])

    def test_level_stage_set_must_be_subset(self) -> None:
        report = audit(self._base(), level_stages=["S1", "S9"], require_all_stages=False)
        self.assertFalse(report.ok)
        self.assertTrue(any(d.kind == "level-unknown" and "S9" in d.detail for d in report.drifts))

    def test_reachability_ignores_pause_targets(self) -> None:
        seen = reachable_stages({"S0": {"S1"}, "S1": {"PAUSE", "S2"}, "S2": set()})
        self.assertEqual(seen, {"S0", "S1", "S2"})


class CliTests(unittest.TestCase):
    def _run(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-m", "runtime.core", *args],
            cwd=REPO,
            capture_output=True,
            text=True,
            env={**os.environ},
        )

    def test_cli_stage_audit_ok(self) -> None:
        proc = self._run(["stage-audit"])
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["ok"])

    def test_cli_stage_audit_bad_file_exit_three(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.json"
            bad.write_text("{not json", encoding="utf-8")
            proc = self._run(["stage-audit", "--file", str(bad)])
            self.assertEqual(proc.returncode, 3)
            payload = json.loads(proc.stdout)
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["code"], "STAGE_CONTRACT_DRIFT")


if __name__ == "__main__":
    unittest.main()
