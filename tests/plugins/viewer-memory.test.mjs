/**
 * Unified viewer · memory payload: SQLite decoding (value JSON string, comma
 * tags, metadata JSON), fragment relations, read-only loading and HTTP route.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildMemoryPayload,
  loadMemoryPayload,
  startViewerServer,
} from "../../tools/viewer/server.mjs";

const NOW = new Date("2026-11-23T12:00:00.000Z");
const SERVER = fileURLToPath(new URL("../../tools/viewer/server.mjs", import.meta.url));

function startNodeViewer(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`node viewer did not start:\n${stdout}${stderr}`));
    }, 10000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const match = stdout.match(/Viewer\s+→ (http:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, url: match[1].replace(/\/$/, ""), readStderr: () => stderr });
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`node viewer exited with ${code}:\n${stdout}${stderr}`));
    });
  });
}

function row(overrides = {}) {
  return {
    key: "lesson:example",
    value: JSON.stringify("正文内容"),
    tags: ",lesson,p_high,",
    metadata: JSON.stringify({ status: "active", layer: "L1" }),
    created_at: 1000,
    updated_at: 2000,
    ttl_expires_at: null,
    ...overrides,
  };
}

test("buildMemoryPayload decodes rows, tags, metadata and fragment relations", () => {
  const payload = buildMemoryPayload(
    [
      row(),
      row({
        key: "lesson:example#1",
        value: JSON.stringify("分片正文"),
        tags: ",fragment,,",
        metadata: JSON.stringify({ status: "active", fragments: ["lesson:example#1"] }),
        updated_at: 3000,
      }),
    ],
    { source: "/tmp/db.sqlite", now: NOW }
  );

  assert.equal(payload.available, true);
  assert.equal(payload.source, "/tmp/db.sqlite");
  assert.equal(payload.total, 2);
  assert.equal(payload.total_chars, Array.from("正文内容").length + Array.from("分片正文").length);
  assert.deepEqual(payload.types, { lesson: 2 });
  assert.equal(payload.generated_at, NOW.getTime());

  // sorted by updated_at desc: the fragment is newest.
  assert.equal(payload.entries[0].key, "lesson:example#1");
  const fragment = payload.entries[0];
  assert.equal(fragment.type, "lesson");
  assert.equal(fragment.fragment, true);
  assert.equal(fragment.parent, "lesson:example");
  assert.equal(fragment.value, "分片正文");
  assert.deepEqual(fragment.tags, ["fragment"]);
  assert.equal(fragment.status, "active");

  const parent = payload.entries[1];
  assert.equal(parent.fragment, false);
  assert.equal(parent.parent, null);
  assert.equal(parent.value, "正文内容");
  assert.deepEqual(parent.tags, ["lesson", "p_high"]);
  assert.equal(parent.weight, "p_high");
  assert.equal(parent.layer, "L1");
  assert.equal(parent.size, Array.from("正文内容").length);
});

test("buildMemoryPayload tolerates malformed value/metadata and empty input", () => {
  const payload = buildMemoryPayload(
    [
      row({ key: "note:raw", value: "plain text", metadata: "{not json" }),
      row({ key: "", value: "ignored" }),
    ],
    { now: NOW }
  );
  assert.equal(payload.total, 1);
  const entry = payload.entries[0];
  assert.equal(entry.key, "note:raw");
  assert.equal(entry.value, "plain text");
  assert.deepEqual(entry.metadata, {});
  assert.equal(entry.status, null);

  const empty = buildMemoryPayload([], { now: NOW });
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(empty.types, {});
  assert.equal(empty.total, 0);
});

test("loadMemoryPayload reads a real SQLite database read-only", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "viewer-memory-"));
  try {
    const dbPath = path.join(dir, "db.sqlite");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "create table memory (key text primary key, value text, tags text, metadata text, " +
        "created_at integer, updated_at integer, ttl_expires_at integer)"
    );
    const insert = db.prepare(
      "insert into memory (key,value,tags,metadata,created_at,updated_at,ttl_expires_at) " +
        "values (?,?,?,?,?,?,?)"
    );
    insert.run(
      "rule:alpha",
      JSON.stringify("规则正文"),
      ",rule,L0,",
      JSON.stringify({ status: "active", layer: "L0" }),
      1000,
      2000,
      null
    );
    insert.run(
      "rule:alpha#1",
      JSON.stringify("分片"),
      ",fragment,",
      JSON.stringify({ fragments: ["rule:alpha#1"] }),
      1000,
      3000,
      null
    );
    db.close();

    const payload = await loadMemoryPayload({ dbPath, now: NOW });
    assert.equal(payload.available, true);
    assert.equal(payload.error, null);
    assert.equal(payload.source, dbPath);
    assert.equal(payload.total, 2);
    assert.equal(payload.entries[0].key, "rule:alpha#1");
    assert.equal(payload.entries[1].value, "规则正文");

    const started = await startViewerServer({
      port: 0,
      host: "127.0.0.1",
      memoryDb: dbPath,
    });
    try {
      const response = await fetch(new URL("api/memory", started.url));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = await response.json();
      assert.equal(body.total, 2);
      assert.equal(body.entries[1].key, "rule:alpha");
    } finally {
      await new Promise((resolve) => started.server.close(resolve));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing database degrades to an empty payload", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "viewer-memory-missing-"));
  try {
    const payload = await loadMemoryPayload({
      dbPath: path.join(dir, "does-not-exist.sqlite"),
      now: NOW,
    });
    assert.equal(payload.available, false);
    assert.equal(payload.error, "database_missing");
    assert.deepEqual(payload.entries, []);
    assert.equal(payload.total, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Node runtime loads node:sqlite without leaking its ExperimentalWarning", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "viewer-node-warning-"));
  const dbPath = path.join(dir, "db.sqlite");
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "create table memory (key text primary key, value text, tags text, metadata text, " +
        "created_at integer, updated_at integer, ttl_expires_at integer)"
    );
    db.prepare("insert into memory values (?,?,?,?,?,?,?)").run(
      "rule:gamma",
      JSON.stringify("node 记忆"),
      ",rule,",
      JSON.stringify({ status: "active" }),
      1,
      2,
      null
    );
    db.close();

    const { child, url, readStderr } = await startNodeViewer([
      "--port", "0",
      "--injection-dir", dir,
      "--usage-dir", dir,
      "--memory-db", dbPath,
    ]);
    let body;
    try {
      const response = await fetch(`${url}/api/memory`);
      assert.equal(response.status, 200);
      body = await response.json();
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("close", resolve);
      });
    }
    assert.equal(body.available, true);
    assert.equal(body.total, 1);
    assert.equal(body.entries[0].key, "rule:gamma");
    assert.doesNotMatch(readStderr(), /ExperimentalWarning|SQLite is an experimental feature/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
