/**
 * OpenCode local plugin: request-scoped deduplication of read-only tool
 * results plus append-only token-usage measurement and Slim Edit hooks. Never
 * writes the session store; only edits the request copy. Measurement is
 * one-way: logging failures can never fail a request.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_CONFIG, isTruthy, resolveConfig } from "../context-dedup/config.js";
import { appendStats } from "../context-dedup/log.js";
import { transformMessages } from "../context-dedup/opencode.js";
import {
  compactReadOutput,
  createSlimEditStore,
  expandLineRangeEdit,
  hasSlimActivity,
  mergeSlimStats,
  slimDescriptionEstimates,
  slimToolDefinition,
} from "../context-dedup/slim-edit.js";
import {
  buildUsageRecord,
  createPendingPruneStore,
  createSeenIdSet,
  estimateFromUnits,
  estimateMessagesTokens,
  extractProviderUsage,
  summarizePruning,
} from "../context-dedup/token-usage.js";
import { createUsageLogger } from "../context-dedup/token-usage-log.js";

const USAGE_FAILURE_MIN_INTERVAL_MS = 5 * 60 * 1000;
const USAGE_TRANSPORT = "opencode_provider";

function sanitizeError(error, directory = "") {
  let text = error && typeof error.message === "string" ? error.message : String(error);
  if (directory) text = text.split(directory).join("<project>");
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

async function loadConfig(directory, env = process.env) {
  if (isTruthy(env.VIBE_CONTEXT_DEDUP_DISABLED)) return { ...DEFAULT_CONFIG, enabled: false };
  const explicit = env.VIBE_CONTEXT_DEDUP_CONFIG;
  const explicitPath = typeof explicit === "string" && explicit.trim().length > 0;
  const configPath = explicitPath
    ? path.resolve(directory, explicit.trim())
    : path.join(directory, ".opencode", "context-dedup.json");
  let raw = {};
  try {
    raw = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    if (!(error && error.code === "ENOENT" && !explicitPath)) throw error;
  }
  return resolveConfig(raw, env);
}

function sessionIdOf(messages) {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const info = messages[index] && messages[index].info;
    if (info && typeof info.sessionID === "string" && info.sessionID.length > 0) return info.sessionID;
  }
  return null;
}

// Named export only: the OpenCode loader must not mistake a helper for a plugin.
export const VibeContextDedupPlugin = async (input = {}) => {
  const directory =
    typeof input.directory === "string" && input.directory.length > 0
      ? input.directory
      : process.cwd();
  const env = input.env && typeof input.env === "object" ? input.env : process.env;
  let config;
  let configError = "";
  try {
    config = await loadConfig(directory, env);
  } catch (error) {
    config = { ...DEFAULT_CONFIG, enabled: false };
    configError = error && error.name === "ConfigError" ? "invalid_config" : "config_unreadable";
  }
  let configErrorLogged = false;
  const logError = (stats, extra = {}) =>
    appendStats({ directory, config, env, ...extra }, stats);
  const logDiagnostic = (extra = {}) =>
    logError({
      enabled: config.enabled,
      preview: config.preview === true,
      changed: false,
      candidateCount: 0,
      ...extra,
    });
  const usageLogger = createUsageLogger({
    directory,
    config,
    env,
    onFailure: (reason) => void reportUsageFailure(reason),
  });
  const measuring = usageLogger.enabled;
  const pendingPrune = createPendingPruneStore();
  const slimStore = createSlimEditStore(config.slimEdit);
  const loggedMessages = createSeenIdSet();
  // Retry attempt per assistant message id; bounded Map.
  const attempts = new Map();
  const MAX_TRACKED_ATTEMPTS = 2048;
  let lastUsageFailureAt = 0;
  function rememberAttempt(messageID, attempt) {
    if (typeof messageID !== "string" || messageID.length === 0) return;
    if (!Number.isInteger(attempt) || attempt < 1) return;
    attempts.set(messageID, attempt);
    while (attempts.size > MAX_TRACKED_ATTEMPTS) {
      const oldest = attempts.keys().next();
      if (oldest.done) break;
      attempts.delete(oldest.value);
    }
  }
  async function reportUsageFailure(reason) {
    const at = Date.now();
    if (at - lastUsageFailureAt < USAGE_FAILURE_MIN_INTERVAL_MS) return;
    lastUsageFailureAt = at;
    await logDiagnostic({
      enabled: true,
      preview: false,
      error: `token_usage_log_failed:${reason}`.slice(0, 240),
    });
  }
  function resetStrategySummary(stats) {
    stats.changed = false;
    stats.prunedCount = 0;
    stats.changedCount = 0;
    stats.tokenSavingsEstimated = 0;
    stats.outputBytesRemovedActual = 0;
  }
  async function applyTransform(output) {
    if (!output || !Array.isArray(output.messages)) return null;
    if (!config.enabled) {
      if (configError && !configErrorLogged) {
        configErrorLogged = true;
        await logError(
          {
            enabled: false,
            preview: false,
            changed: false,
            candidateCount: 0,
            error: "config_error",
          },
          { configError },
        );
      }
      return null;
    }
    let result;
    try {
      result = transformMessages(output.messages, { ...config, measureContext: measuring });
    } catch (error) {
      await logDiagnostic({ enabled: true, error: sanitizeError(error, directory) });
      return null;
    }
    if (result.changed) {
      const original = output.messages.slice();
      try {
        // Hook contract modifies output.messages in place; transformed messages
        // are already cloned by transformMessages.
        output.messages.length = 0;
        for (const message of result.messages) output.messages.push(message);
        if (
          output.messages.length !== result.messages.length ||
          output.messages.some((message, index) => message !== result.messages[index])
        ) {
          throw new Error("hook output did not accept the transformed messages");
        }
      } catch {
        try {
          output.messages.length = 0;
          for (const message of original) output.messages.push(message);
        } catch {
          // Frozen/read-only hook output: leave it untouched.
        }
        resetStrategySummary(result.stats);
        for (const strategy of ["errorPurge", "supersedeWrites"]) if (result.stats[strategy]) resetStrategySummary(result.stats[strategy]);
        result.stats.error = "apply_array_mutation_failed";
        result.stats.skippedReasons = {
          ...result.stats.skippedReasons,
          apply_validation_failed: (result.stats.skippedReasons?.apply_validation_failed ?? 0) + 1,
        };
        await logError(result.stats);
        return { stats: result.stats, contextUnits: result.contextUnits ?? null };
      }
    }
    await logError(result.stats);
    return { stats: result.stats, contextUnits: result.contextUnits ?? null };
  }
  /** One JSONL record per terminal assistant-message attempt; retries are separate. */
  async function recordUsageEvent(event) {
    if (!event || typeof event !== "object" || event.type !== "message.updated") return;
    const info = event.properties && event.properties.info;
    if (!info || typeof info !== "object" || info.role !== "assistant") return;
    if (typeof info.id !== "string" || info.id.length === 0) return;
    const completed =
      info.time && typeof info.time === "object" && Number.isFinite(info.time.completed);
    const failed = Boolean(info.error);
    if (!completed && !failed) return;
    // A failed update may already carry `retry` for the next attempt.
    const retry = info.retry && typeof info.retry === "object" ? info.retry : null;
    const retryAttempt =
      failed && retry && Number.isInteger(retry.attempt) && retry.attempt > 0
        ? retry.attempt
        : null;
    if (retryAttempt !== null) rememberAttempt(info.id, retryAttempt);
    const attempt =
      retryAttempt !== null ? Math.max(1, retryAttempt - 1) : (attempts.get(info.id) ?? 1);
    const seenKey = `${info.id}:${attempt}`;
    if (loggedMessages.has(seenKey)) return;
    const sessionID =
      typeof info.sessionID === "string" && info.sessionID.length > 0 ? info.sessionID : null;
    const pending = sessionID ? pendingPrune.take(sessionID) : null;
    const slim = sessionID ? slimStore.takeSession(sessionID) : null;
    const slimActive = hasSlimActivity(slim);
    const baseStats = pending?.stats ?? null;
    const usage = extractProviderUsage(info, {
      transport: USAGE_TRANSPORT,
      terminal: completed === true,
    });
    const pruning =
      baseStats || slimActive
        ? summarizePruning(
            baseStats ?? { deduplicationEnabled: false, preview: config.preview },
            slimActive ? slim : null,
          )
        : null;
    const errors = [...usage.errors];
    if (!pruning) errors.push("pruning_unavailable");
    const schemaEstimates = slimActive ? slimDescriptionEstimates(slim) : null;
    const record = buildUsageRecord({
      session_id: sessionID,
      request_id: info.id,
      attempt,
      project: directory,
      usage,
      context_estimates: pending ? pending.context_estimates : null,
      schema_estimates: schemaEstimates,
      pruning,
      errors,
    });
    // Mark logged only after a successful append so transient failures can retry.
    const outcome = await usageLogger.append(record);
    if (outcome.ok) {
      loggedMessages.add(seenKey);
      if (!failed) attempts.delete(info.id);
    }
  }
  function contextEstimatesFrom(outcome, messages) {
    if (outcome && outcome.contextUnits) {
      return {
        before_pruning: estimateFromUnits(outcome.contextUnits.before),
        after_pruning: estimateFromUnits(outcome.contextUnits.after),
      };
    }
    const estimate = estimateMessagesTokens(messages);
    return { before_pruning: estimate, after_pruning: estimate };
  }
  const slimHook = (handler) => async (hookInput, output) => {
    if (!config.enabled || !config.slimEdit.enabled) return;
    try {
      await handler(hookInput, output);
    } catch {
      // Slim hooks are best-effort and never fail a request.
    }
  };
  return {
    "experimental.chat.messages.transform": async (_hookInput, output) => {
      if (!output || !Array.isArray(output.messages)) return;
      const sessionID = measuring ? sessionIdOf(output.messages) : null;
      let outcome = null;
      try {
        outcome = await applyTransform(output);
      } finally {
        if (sessionID) {
          mergeSlimStats(slimStore.session(sessionID), slimStore.definitions());
          slimStore.resetDefinitions();
        }
        if (measuring && sessionID) {
          pendingPrune.set(sessionID, {
            context_estimates: contextEstimatesFrom(outcome, output.messages),
            stats: outcome?.stats ?? null,
          });
        }
      }
    },
    "tool.definition": slimHook((input, output) =>
      slimToolDefinition(input, output, slimStore.definitions(), config.slimEdit),
    ),
    "tool.execute.after": slimHook((input, output) =>
      compactReadOutput(directory, input, output, slimStore.session(input?.sessionID), config.slimEdit),
    ),
    "tool.execute.before": slimHook((input, output) =>
      expandLineRangeEdit(directory, input, output, slimStore.session(input?.sessionID), config.slimEdit),
    ),
    event: async ({ event } = {}) => {
      if (!usageLogger.enabled) return;
      try {
        if (event?.type === "session.retry.scheduled") {
          rememberAttempt(event.properties?.assistantMessageID, event.properties?.attempt);
          return;
        }
        await recordUsageEvent(event);
      } catch {
        // Never propagate into the runtime event bus.
      }
    },
  };
};
