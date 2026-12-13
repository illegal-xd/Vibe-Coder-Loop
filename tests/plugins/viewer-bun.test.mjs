/**
 * Bun runtime: the same `server.mjs` must boot under Bun and read the memory
 * database through `bun:sqlite` (Bun cannot resolve `node:sqlite`). The test is
 * skipped when Bun is not installed, so `node --test` stays green everywhere.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "..", "tools", "viewer", "server.mjs");
const BUN = process.env.BUN || "bun";

function hasBun() {
  try {
    execFileSync(BUN, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function seedMemoryDb(dbPath) {
  const script = [
    'const { DatabaseSync } = await import("node:sqlite");',
    "const db = new DatabaseSync(process.argv[1]);",
    "db.exec('create table memory (key text primary key, value text, tags text, metadata text, created_at integer, updated_at integer, ttl_expires_at integer)');",
    "const insert = db.prepare('insert into memory values (?,?,?,?,?,?,?)');",
    "insert.run('rule:beta', JSON.stringify('bun 记忆'), ',core,', JSON.stringify({layer:'rule'}), 1, 5, null);",
    "db.close();",
  ].join("\n");
  execFileSync(process.execPath, ["-e", script, dbPath], { stdio: "ignore" });
}

function startBun(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(BUN, [SERVER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const onData = (chunk) => {
      output += chunk;
      const match = output.match(/Viewer\s+→ (http:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, url: match[1].replace(/\/$/, "") });
      }
    };
    const timer = setTimeout(() => reject(new Error(`bun viewer did not start:\n${output}`)), 10000);
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`bun viewer exited with ${code}:\n${output}`));
    });
  });
}

test("Bun runtime boots and serves the memory view through bun:sqlite", { skip: !hasBun() }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "viewer-bun-"));
  const dbPath = path.join(dir, "memory.sqlite");
  seedMemoryDb(dbPath);

  const { child, url } = await startBun([
    "--port", "0",
    "--injection-dir", dir,
    "--usage-dir", dir,
    "--memory-db", dbPath,
  ]);
  try {
    const health = await fetch(`${url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const memory = await fetch(`${url}/api/memory`);
    assert.equal(memory.status, 200);
    const body = await memory.json();
    assert.equal(body.available, true);
    assert.equal(body.error, null);
    assert.equal(body.total, 1);
    assert.equal(body.entries[0].key, "rule:beta");
    assert.equal(body.entries[0].value, "bun 记忆");
  } finally {
    child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }
});
