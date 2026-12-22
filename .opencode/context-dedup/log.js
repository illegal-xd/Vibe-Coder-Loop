/**
 * Aggregate-only JSONL logging: counters, reasons, durations and token
 * estimates. Tool inputs/outputs, file paths, session ids and credentials are
 * never recorded. Writes are serialized in-process so rotation cannot race.
 */

import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isTruthy } from "./config.js";
import { DEDUP_RULES_REVISION } from "./core.js";

const expandHome = (value) => {
  if (typeof value !== "string") return value;
  if (value === "~") return os.homedir();
  return value.startsWith("~/") || value.startsWith("~\\")
    ? path.join(os.homedir(), value.slice(2))
    : value;
};

function resolveLogPath(config, directory) {
  const configured = config?.log?.path;
  if (typeof configured === "string" && configured.trim().length > 0) return path.resolve(directory, expandHome(configured.trim()));
  return path.join(os.homedir(), ".vibe-loop", "context-dedup", "events.jsonl");
}

function compactReasons(reasons) {
  const result = {};
  if (!reasons || typeof reasons !== "object") return result;
  for (const [key, value] of Object.entries(reasons)) if (Number.isFinite(value) && value > 0) result[key] = value;
  return result;
}

function sanitizeError(value) {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").trim().slice(0, 240)
    : "unknown_error";
}

const num = (value) => Number(value) || 0;

function copyCounts(out, stats, keys) {
  for (const key of keys) out[key] = num(stats[key]);
  return out;
}

const BASE_COUNT_KEYS = [
  "recordsTotal", "candidateCount", "eligibleCount", "markedCount", "changedCount",
  "plannedPruneCount", "wouldPruneCount", "prunedCount", "preservedCount",
  "highConfidencePruneCount",
];

function sanitizeBaseStrategyStats(stats) {
  const out = {
    enabled: stats.enabled === true,
    preview: stats.preview === true,
    changed: stats.changed === true,
  };
  copyCounts(out, stats, BASE_COUNT_KEYS);
  out.decisionKinds = compactReasons(stats.decisionKinds);
  out.skippedReasons = compactReasons(stats.skippedReasons);
  out.durationMs = Number.isFinite(stats.durationMs) ? stats.durationMs : null;
  out.tokenSavingsEstimated = num(stats.tokenSavingsEstimated);
  out.tokenSavingsEstimatedIfApplied = num(stats.tokenSavingsEstimatedIfApplied);
  out.tokenCounting = typeof stats.tokenCounting === "string" ? stats.tokenCounting : "unknown";
  out.actualTokenSavings = null;
  out.outputBytesRemovedActual = num(stats.outputBytesRemovedActual);
  out.error = typeof stats.error === "string" ? sanitizeError(stats.error) : undefined;
  return out;
}

const ERROR_PURGE_COUNT_KEYS = [
  "confirmedErrorCount", "ambiguousResultCount", "unverifiedShellCount",
  "shellFailureCount", "potentialSupersedeCount", "mediumConfidencePruneCount",
  "inputRedactedCount",
];

function sanitizeErrorPurgeStats(stats) {
  if (!stats || typeof stats !== "object") return null;
  const out = { ...sanitizeBaseStrategyStats(stats) };
  copyCounts(out, stats, ERROR_PURGE_COUNT_KEYS);
  out.shellExitReliable = stats.shellExitReliable === true;
  out.shellFailureDetection =
    typeof stats.shellFailureDetection === "string" ? stats.shellFailureDetection : "unknown";
  return out;
}

const SUPERSEDE_COUNT_KEYS = [
  "confirmedWriteCount", "ambiguousResultCount", "observedReadCount",
  "readCandidateCount", "confirmedReadCount", "fullReadCount",
  "ambiguousWriteCount", "fileMatchCount", "writeChainMatchCount",
  "writeChainOrderFallbackCount", "versionVerifiedCount", "orderFallbackAvailableCount",
];

function sanitizeSupersedeWritesStats(stats) {
  if (!stats || typeof stats !== "object") return null;
  const out = { ...sanitizeBaseStrategyStats(stats) };
  copyCounts(out, stats, SUPERSEDE_COUNT_KEYS);
  out.readRejectedReasons = compactReasons(stats.readRejectedReasons);
  return out;
}

const STATS_COUNT_KEYS = [
  "recordsTotal", "candidateCount", "eligibleCount", "duplicateGroupCount",
  "duplicateCandidateCount", "uniqueSignatureCount", "sameSignatureDifferentOutputCount",
  "sameSignatureDifferentOutputGroups", "readWindowCandidateCount",
  "readWindowCollapseCount", "markedCount", "changedCount", "plannedPruneCount",
  "wouldPruneCount", "prunedCount", "tokenSavingsEstimated",
  "tokenSavingsEstimatedIfApplied", "outputBytesRemovedActual",
];

function sanitizeStats(stats) {
  const out = {
    event: "transform",
    rulesRevision: DEDUP_RULES_REVISION,
    enabled: stats.enabled === true,
    deduplicationEnabled: stats.deduplicationEnabled === true,
    preview: stats.preview === true,
    changed: stats.changed === true,
    turnFallback: stats.turnFallback === true,
  };
  copyCounts(out, stats, STATS_COUNT_KEYS);
  out.repeatedTargets = Array.isArray(stats.repeatedTargets)
    ? stats.repeatedTargets.slice(0, 5).map((item) => ({
        target: typeof item?.target === "string" ? item.target.slice(0, 240) : "",
        count: num(item?.count),
      }))
    : [];
  out.skippedReasons = compactReasons(stats.skippedReasons);
  out.durationMs = Number.isFinite(stats.durationMs) ? stats.durationMs : null;
  out.tokenCounting = typeof stats.tokenCounting === "string" ? stats.tokenCounting : "unknown";
  out.actualTokenSavings = null;
  out.error = typeof stats.error === "string" ? sanitizeError(stats.error) : undefined;
  out.errorPurge = sanitizeErrorPurgeStats(stats.errorPurge);
  out.supersedeWrites = sanitizeSupersedeWritesStats(stats.supersedeWrites);
  return out;
}

// Process-local caches: directoryReady avoids one mkdir per request; fileSizes
// avoids one stat per request by tracking appended bytes.
const directoryReady = new Set();
const fileSizes = new Map();
const rotationExhausted = new Set();
const MAX_ARCHIVES = 3;

async function currentSize(file) {
  const known = fileSizes.get(file);
  if (Number.isFinite(known)) return known;
  let size = 0;
  try {
    size = (await stat(file)).size;
  } catch {
    size = 0;
  }
  fileSizes.set(file, size);
  return size;
}

async function ensureDirectory(dir) {
  if (directoryReady.has(dir)) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  directoryReady.add(dir);
}

async function rotateIfNeeded(file, maxBytes, incomingBytes) {
  if ((await currentSize(file)) + incomingBytes <= maxBytes) return;
  if (rotationExhausted.has(file)) return;
  for (let index = 1; index <= MAX_ARCHIVES; index += 1) {
    const archive = `${file}.${index}`;
    try {
      await stat(archive);
      continue; // slot taken by a user-owned file; never overwrite
    } catch {
      // free slot
    }
    try {
      await rename(file, archive);
      fileSizes.set(file, 0);
    } catch {
      // rename failed; keep appending instead of dropping diagnostics
    }
    return;
  }
  // Every archive slot exists: keep appending to the active file.
  rotationExhausted.add(file);
}

async function appendStatsInner({ directory, config, configError, env = process.env }, stats) {
  try {
    if (isTruthy(env.VIBE_CONTEXT_DEDUP_LOG_DISABLED)) return;
    if (!config?.log?.enabled) return;
    if (
      config.log.onlyWhenActive &&
      !stats?.changed &&
      !stats?.candidateCount &&
      !stats?.error &&
      !stats?.errorPurge?.candidateCount &&
      !stats?.errorPurge?.error &&
      !stats?.supersedeWrites?.candidateCount &&
      !stats?.supersedeWrites?.error
    ) {
      return;
    }
    const file = resolveLogPath(config, directory);
    const maxBytes = Number.isInteger(config.log.maxBytes) ? config.log.maxBytes : 512 * 1024;
    const record = {
      ts: new Date().toISOString(),
      plugin: "vibe-context-dedup",
      ...sanitizeStats(stats ?? {}),
    };
    if (configError) record.configError = sanitizeError(configError);
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    await ensureDirectory(path.dirname(file));
    await rotateIfNeeded(file, maxBytes, lineBytes);
    await appendFile(file, line, { encoding: "utf8", mode: 0o600 });
    fileSizes.set(file, (fileSizes.get(file) ?? 0) + lineBytes);
  } catch {
    // Fail-open for observability: a broken log path must not affect chat.
  }
}

let appendChain = Promise.resolve();

/** Append one aggregate record; serialized per process and never throws. */
export function appendStats(input, stats) {
  const task = appendChain.then(() => appendStatsInner(input, stats));
  appendChain = task.catch(() => undefined);
  return task;
}
