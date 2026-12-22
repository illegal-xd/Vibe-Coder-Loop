import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveConfig } from "../../.opencode/context-dedup/config.js";
import { transformMessages } from "../../.opencode/context-dedup/opencode.js";
import {
  DEFAULT_SLIM_EDIT,
  createSlimEditState,
  expandLineRangeEdit,
} from "../../.opencode/context-dedup/slim-edit.js";
import { assistantMessage, toolPart } from "./helpers.mjs";

test("tool-name aliases are normalized for dedup, error purge, and supersede writes", () => {
  const config = resolveConfig({}, {});
  const output = "same output ".repeat(40);

  const dedup = transformMessages(
    [
      assistantMessage({ id: "m1", parts: [toolPart({ callID: "r1", tool: "Read", output })] }),
      assistantMessage({ id: "m2", parts: [toolPart({ callID: "r2", tool: "read", output })] }),
    ],
    config,
  );
  assert.equal(dedup.decisions.length, 1);
  assert.equal(dedup.decisions[0].tool, "read");

  const error = transformMessages(
    [
      assistantMessage({
        id: "m3",
        parts: [
          toolPart({
            callID: "b1",
            tool: "Bash",
            status: "error",
            input: { command: "npm test" },
            error: "failed ".repeat(120),
          }),
        ],
      }),
      assistantMessage({
        id: "m4",
        parts: [
          toolPart({
            callID: "b2",
            tool: "bash",
            input: { command: "npm test" },
            output: "all tests passed",
          }),
        ],
      }),
    ],
    config,
  );
  assert.equal(error.errorPurgeDecisions.length, 1);
  assert.equal(error.stats.errorPurge.changedCount, 1);

  const supersede = transformMessages(
    [
      assistantMessage({
        id: "m5",
        parts: [
          toolPart({
            callID: "w1",
            tool: "Write",
            input: { filePath: "a.txt", content: "content ".repeat(120) },
            output: "written",
            time: { start: 1, end: 2 },
          }),
        ],
      }),
      assistantMessage({
        id: "m6",
        parts: [
          toolPart({
            callID: "rd1",
            tool: "Read",
            input: { filePath: "a.txt" },
            output: "1: hello\n2: world",
            metadata: { truncated: false },
            time: { start: 3, end: 4 },
          }),
        ],
      }),
    ],
    config,
  );
  assert.equal(supersede.supersedeWritesDecisions.length, 1);
  assert.equal(supersede.supersedeWritesDecisions[0].tool, "write");
  assert.equal(supersede.stats.supersedeWrites.changedCount, 1);
});

test("line-range edit aliases expand through canonical edit detection", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vibe-alias-edit-"));
  try {
    const filePath = path.join(directory, "a.txt");
    await writeFile(filePath, "alpha\nbeta\ngamma\n", "utf8");
    const args = { filePath, oldString: "1-2" };
    expandLineRangeEdit(
      directory,
      { tool: "Edit", sessionID: "s" },
      { args },
      createSlimEditState(),
      DEFAULT_SLIM_EDIT,
      { readFileSync },
    );
    assert.equal(args.oldString, "alpha\nbeta");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
