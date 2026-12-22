/**
 * Append-only writer and reader for the token-usage JSONL archive. Storage:
 * `<usage home>/token-usage-YYYY-MM-DD.jsonl`, with the day taken from the
 * record's own zoned timestamp. Legacy single-file `token-usage.jsonl` stays
 * readable and is never rewritten. Appends are serialized per logger instance
 * and errors never escape to the caller.
 */

import { createReadStream } from "node:fs";
import { access, appendFile, mkdir, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { isTruthy } from "./config.js";
import { serializeUsageRecord } from "./token-usage.js";

const JSONL_EXTENSION = ".jsonl";
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_INVALID_DIAGNOSTICS = 200;
const ZONE_SUFFIX_PATTERN = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;

const expandHome = (value) => {
  if (typeof value !== "string") return value;
  if (value === "~") return os.homedir();
  return value.startsWith("~/") || value.startsWith("~\\")
    ? path.join(os.homedir(), value.slice(2))
    : value;
};

/** Default central archive directory, shared by every project. */
export function resolveUsageHome(env = process.env) {
  const configured = env?.VIBE_TOKEN_USAGE_HOME;
  if (typeof configured === "string" && configured.trim().length > 0) return path.resolve(expandHome(configured.trim()));
  return path.join(os.homedir(), ".config", "opencode", "token-usage");
}

export function resolveUsageLogPath(config, directory, env = process.env) {
  const configured = config?.tokenUsage?.path;
  if (typeof configured === "string" && configured.trim().length > 0) return path.resolve(directory, expandHome(configured.trim()));
  return path.join(resolveUsageHome(env), "token-usage.jsonl");
}

/** UTC day of a zoned ISO timestamp, or null when missing/unparsable/zone-less. */
export function usageLogDateKey(timestamp) {
  if (typeof timestamp !== "string") return null;
  const text = timestamp.trim();
  if (text.length === 0) return null;
  if (!DATE_KEY_PATTERN.test(text) && !ZONE_SUFFIX_PATTERN.test(text)) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : null;
}

function isValidDateKey(value) {
  if (typeof value !== "string" || !DATE_KEY_PATTERN.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

function dateKeyToBase(basePath, dateKey) {
  const name = path.basename(basePath);
  const stem = name.toLowerCase().endsWith(JSONL_EXTENSION)
    ? name.slice(0, -JSONL_EXTENSION.length)
    : name;
  return path.join(path.dirname(basePath), `${stem}-${dateKey}${JSONL_EXTENSION}`);
}

export function resolveUsageLogFile(config, directory, dateKey, env = process.env) {
  if (!isValidDateKey(dateKey)) throw new TypeError("dateKey must be a valid YYYY-MM-DD date");
  return dateKeyToBase(resolveUsageLogPath(config, directory, env), dateKey);
}

export function isUsageLogEnabled(config, env = process.env) {
  if (isTruthy(env?.VIBE_TOKEN_USAGE_LOG_DISABLED)) return false;
  return config?.tokenUsage?.enabled !== false;
}

function sanitizeError(error) {
  const text =
    error && typeof error.message === "string" ? error.message : String(error ?? "unknown_error");
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

/** One writer instance per plugin load so writes stay ordered. */
export function createUsageLogger({ directory, config, env = process.env, onFailure = null } = {}) {
  let chain = Promise.resolve();
  let directoryReady = false;
  let failureCount = 0;
  let lastError = null;
  const enabled = isUsageLogEnabled(config, env);
  async function writeRecord(record) {
    const dateKey = usageLogDateKey(record?.timestamp);
    if (dateKey === null) throw new Error("record_timestamp_invalid");
    const line = serializeUsageRecord(record);
    if (line === null) throw new Error("record_serialization_failed");
    const file = resolveUsageLogFile(config, directory, dateKey, env);
    if (!directoryReady) {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      directoryReady = true;
    }
    await appendFile(file, line, { encoding: "utf8", mode: 0o600 });
  }
  return {
    enabled,
    path: enabled ? resolveUsageLogPath(config, directory, env) : null,
    pathFor(dateKey) {
      return resolveUsageLogFile(config, directory, dateKey, env);
    },
    append(record) {
      if (!enabled) return Promise.resolve({ ok: false, error: "disabled" });
      const next = chain.then(() => writeRecord(record));
      chain = next.then(() => undefined, () => undefined);
      return next.then(
        () => ({ ok: true }),
        (error) => {
          failureCount += 1;
          lastError = sanitizeError(error);
          if (typeof onFailure === "function") {
            try {
              onFailure(lastError);
            } catch {
              // Diagnostics must not affect logging or the model request.
            }
          }
          return { ok: false, error: lastError };
        },
      );
    },
    idle: () => chain,
    stats: () => ({ failureCount, lastError }),
  };
}

// ------------------------------------------------------------------ reading

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function dailyFilePattern(basePath) {
  const name = path.basename(basePath);
  const stem = name.toLowerCase().endsWith(JSONL_EXTENSION)
    ? name.slice(0, -JSONL_EXTENSION.length)
    : name;
  return new RegExp(`^${escapeRegExp(stem)}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
}

async function readLines(file, onLine) {
  let stream;
  try {
    stream = createReadStream(file, { encoding: "utf8" });
  } catch {
    return false;
  }
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const line of reader) {
      lineNumber += 1;
      onLine(line, lineNumber);
    }
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  } finally {
    reader.close();
    stream.destroy();
  }
  return true;
}

async function listDailyFiles(basePath, from, to) {
  const directory = path.dirname(basePath);
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
  const pattern = dailyFilePattern(basePath);
  const files = [];
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const date = match[1];
    if (!isValidDateKey(date)) continue;
    if (from && date < from) continue;
    if (to && date > to) continue;
    files.push({ date, file: path.join(directory, name) });
  }
  files.sort((left, right) => left.date.localeCompare(right.date));
  return files;
}

/** Read usage records from daily files plus the legacy single file (deduped). */
export async function readUsageLog(
  config,
  directory,
  { from = null, to = null, env = process.env } = {},
) {
  for (const [label, value] of [
    ["from", from],
    ["to", to],
  ]) {
    if (value !== null && value !== undefined && !isValidDateKey(value)) {
      throw new TypeError(`${label} must be a YYYY-MM-DD date`);
    }
  }
  if (from && to && from > to) return { records: [], files: [], invalid: [] };
  const basePath = resolveUsageLogPath(config, directory, env);
  const dailyFiles = await listDailyFiles(basePath, from, to);
  const records = [];
  const files = [];
  const invalid = [];
  // Dedupe lines only when the legacy single file still exists.
  let legacyExists = false;
  try {
    await access(basePath);
    legacyExists = true;
  } catch {
    legacyExists = false;
  }
  const seenLines = legacyExists ? new Set() : null;
  async function scan(file, fileDate) {
    const read = await readLines(file, (line, lineNumber) => {
      const text = line.trim();
      if (text.length === 0) return;
      const pushInvalid = (reason) => {
        if (invalid.length < MAX_INVALID_DIAGNOSTICS) {
          invalid.push({ file, line: lineNumber, reason });
        }
      };
      let record;
      try {
        record = JSON.parse(text);
      } catch {
        pushInvalid("invalid_json");
        return;
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        pushInvalid("invalid_record");
        return;
      }
      const dateKey = usageLogDateKey(record.timestamp);
      if (dateKey === null) {
        pushInvalid("invalid_timestamp");
        return;
      }
      if (fileDate !== null && dateKey !== fileDate) {
        pushInvalid("file_date_mismatch");
        return;
      }
      if (from && dateKey < from) return;
      if (to && dateKey > to) return;
      if (seenLines) {
        if (seenLines.has(text)) return;
        seenLines.add(text);
      }
      records.push(record);
    });
    if (read) files.push(file);
  }
  if (legacyExists) await scan(basePath, null);
  for (const entry of dailyFiles) await scan(entry.file, entry.date);
  return { records, files, invalid };
}
