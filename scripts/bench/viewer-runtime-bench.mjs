#!/usr/bin/env node
/**
 * Viewer runtime benchmark: Node `node:http` vs Bun `Bun.serve`.
 *
 * Seeds a temporary archive (injection + token usage JSONL, optional SQLite),
 * starts the same `tools/viewer/server.mjs` under each runtime, and reports:
 * cold start (spawn → listening), idle RSS, per-endpoint latency, throughput.
 *
 * Usage:
 *   node scripts/bench/viewer-runtime-bench.mjs
 *   node scripts/bench/viewer-runtime-bench.mjs --records 5000 --requests 400
 *
 * The payloads are synthetic. Numbers are only comparable on the same machine
 * and with the same `--records` value; this is a regression guard, not an SLA.
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "..", "tools", "viewer", "server.mjs");
const DAY = "2026-01-15";
const ENDPOINTS = ["/api/health", "/", "/api/injections", "/api/usage", "/api/memory"];

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : Number(process.argv[index + 1]) || fallback;
}

const RECORDS = flag("records", 2000);
const REQUESTS = flag("requests", 200);
const CONCURRENCY = flag("concurrency", 20);

function has(command) {
  try {
    execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const RUNS = [
  { name: "node · node:http", command: "node", args: [] },
  { name: "bun · Bun.serve", command: "bun", args: [] },
  { name: "bun · node:http adapter", command: "bun", args: ["--runtime", "node"] },
].filter((run) => has(run.command));

function injectionRecord(index) {
  return {
    schema_version: 1,
    event: "prompt_injection",
    category: "injection",
    timestamp: `${DAY}T10:00:00.000Z`,
    session_id: `ses_${index % 40}`,
    source: "vibe-bridge",
    hook: "experimental.chat.system.transform",
    kind: "context_block",
    trigger: "hot_pointer",
    target: "system",
    project: `/tmp/project-${index % 5}`,
    model: { provider_id: "bench", model_id: "v1" },
    content: `context block ${index} `.repeat(12).trim(),
    content_chars: 200,
    content_bytes: 200,
    sequence: index,
  };
}

function usageRecord(index) {
  return {
    schema_version: 3,
    event_type: "token_usage",
    timestamp: `${DAY}T10:00:00.000Z`,
    session_id: `ses_${index % 40}`,
    project: `/tmp/project-${index % 5}`,
    model: { provider_id: "bench", model_id: "v1" },
    input_tokens: { value: 1200 + (index % 800) },
    output_tokens: { value: 300 + (index % 200) },
    cached_input_tokens: { value: index % 500 },
    pruning: {
      order: ["deduplication"],
      total_removed_tokens: { value: index % 100 },
      deduplication: {
        removed_tokens: { value: index % 100 },
        scanned_records: index,
        candidate_items: 10,
        removed_items: 2,
      },
    },
  };
}

async function seed(dir) {
  const injectionHome = path.join(dir, "injection");
  const usageHome = path.join(dir, "usage");
  await mkdir(injectionHome, { recursive: true });
  await mkdir(usageHome, { recursive: true });
  await writeFile(
    path.join(injectionHome, `prompt-injection-${DAY}.jsonl`),
    Array.from({ length: RECORDS }, (_, i) => JSON.stringify(injectionRecord(i))).join("\n") + "\n"
  );
  await writeFile(
    path.join(usageHome, `token-usage-${DAY}.jsonl`),
    Array.from({ length: RECORDS }, (_, i) => JSON.stringify(usageRecord(i))).join("\n") + "\n"
  );

  const dbPath = path.join(dir, "memory.sqlite");
  const create = [
    "create table memory (key text primary key, value text, tags text, metadata text,",
    " created_at integer, updated_at integer, ttl_expires_at integer)",
  ].join("");
  const row = "['bench:entry', JSON.stringify('x'.repeat(400)), ',bench,', JSON.stringify({layer:'bench'}), 1, 2, null]";
  if (has("bun")) {
    const script = [
      'const { Database } = await import("bun:sqlite");',
      "const db = new Database(process.argv[1]);",
      `db.run(${JSON.stringify(create)});`,
      `db.run('insert into memory values (?,?,?,?,?,?,?)', ${row});`,
      "db.close();",
    ].join("\n");
    execFileSync("bun", ["-e", script, dbPath], { stdio: "ignore" });
  } else {
    const script = [
      'const { DatabaseSync } = await import(["node", "sqlite"].join(":"));',
      "const db = new DatabaseSync(process.argv[1]);",
      `db.exec(${JSON.stringify(create)});`,
      `db.prepare('insert into memory values (?,?,?,?,?,?,?)').run(...${row});`,
      "db.close();",
    ].join("\n");
    execFileSync(process.execPath, ["-e", script, dbPath], { stdio: "ignore" });
  }
  return { injectionHome, usageHome, dbPath };
}

function rssKb(pid) {
  try {
    return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString().trim()) || 0;
  } catch {
    return 0;
  }
}

function startServer(run, paths) {
  const startedAt = performance.now();
  const child = spawn(
    run.command,
    [SERVER, ...run.args, "--port", "0", "--injection-dir", paths.injectionHome,
     "--usage-dir", paths.usageHome, "--memory-db", paths.dbPath],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let output = "";
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${run.name}: no URL in 10s\n${output}`)), 10000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/Viewer\s+→ (http:\/\/\S+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({ child, url: match[1].replace(/\/$/, ""), startupMs: performance.now() - startedAt });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${run.name}: exited with ${code}\n${output}`));
    });
  });
}

async function timed(fn, iterations) {
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  const pick = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))];
  return { p50: pick(0.5), p95: pick(0.95) };
}

async function measure(url) {
  const get = (endpoint) => fetch(url + endpoint);

  for (const endpoint of ENDPOINTS) for (let i = 0; i < 5; i += 1) await get(endpoint);

  const latency = {};
  for (const endpoint of ENDPOINTS) latency[endpoint] = await timed(() => get(endpoint), 40);

  const throughputStart = performance.now();
  const batches = Math.ceil(REQUESTS / CONCURRENCY);
  for (let batch = 0; batch < batches; batch += 1) {
    await Promise.all(Array.from({ length: CONCURRENCY }, () => get("/api/injections")));
  }
  const throughputSeconds = (performance.now() - throughputStart) / 1000;
  return { latency, rps: Math.round((batches * CONCURRENCY) / throughputSeconds) };
}

const dir = await mkdtemp(path.join(os.tmpdir(), "viewer-bench-"));
let failed = false;
try {
  const paths = await seed(dir);
  console.log(`# viewer runtime bench · ${RECORDS} records · ${REQUESTS} requests · c=${CONCURRENCY}\n`);
  console.log("| runtime | start ms | idle RSS MB | health p50 ms | static p50 ms | injections p50 ms | usage p50 ms | memory p50 ms | req/s |");
  console.log("|---|---|---|---|---|---|---|---|---|");

  for (const run of RUNS) {
    const { child, url, startupMs } = await startServer(run, paths);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const idle = rssKb(child.pid);
      const result = await measure(url);
      const mb = (idle / 1024).toFixed(1);
      const p = (endpoint) => result.latency[endpoint].p50.toFixed(2);
      console.log(
        `| ${run.name} | ${startupMs.toFixed(0)} | ${mb} | ${p("/api/health")} | ${p("/")} | ` +
          `${p("/api/injections")} | ${p("/api/usage")} | ${p("/api/memory")} | ${result.rps} |`
      );
    } catch (error) {
      failed = true;
      console.error(`[bench] ${run.name} failed: ${error.message}`);
    } finally {
      child.kill("SIGTERM");
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
