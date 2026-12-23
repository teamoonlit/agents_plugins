/**
 * opencode-compact-lite — server part.
 *
 * Schedules OpenCode's native compaction in three ways:
 *   F1 early: threshold check between model steps or before a new user turn.
 *   F2 idle: once after a session has stayed idle for a configured delay.
 *   F3 model-requested: a minimal compact_context tool.
 *
 * The plugin never writes summaries or modifies native compaction settings;
 * every compaction goes through ctx.session.compact().
 */

import { Plugin } from "@opencode/plugin";
import { CompactLiteRpc } from "./rpc.js";
import {
  DEFAULT_CONFIG,
  cloneConfig,
  computeUsage,
  isRecentlyActive,
  isSessionBusy,
  minutesToMilliseconds,
  normalizeConfig,
  secondsToMilliseconds,
  shouldTriggerByIdleRatio,
  shouldTriggerEarly,
} from "./helpers.js";

const STORAGE_KEY = "config";
const TOOL_NAME = "compact_context";
const TOOL_DESCRIPTION = "Request native context compaction.";

const EVENT_TYPES = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.ended",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.inbox.cancelled",
  "session.deleted",
];

function warn(message, error) {
  if (error === undefined) console.warn(`[compact-lite] ${message}`);
  else console.warn(`[compact-lite] ${message}: ${error instanceof Error ? error.message : String(error)}`);
}

function createState() {
  return {
    idleTimer: undefined,
    pendingTimer: undefined,
    pending: false,
    pendingFired: false,
    compactionInFlight: false,
    dirtySinceCompaction: false,
    f1Queued: false,
    f1QueuedId: undefined,
    f1AwaitingBaseline: false,
    f1BaselineTokens: undefined,
    f1BaselineSeq: 0,
  };
}

function clearTimer(state, key) {
  const timer = state[key];
  if (timer !== undefined) {
    clearTimeout(timer);
    state[key] = undefined;
  }
}

function clearTimers(state) {
  clearTimer(state, "idleTimer");
  clearTimer(state, "pendingTimer");
}

export default Plugin.define({
  id: "compact-lite",

  async setup(ctx) {
    let config = cloneConfig(DEFAULT_CONFIG);
    try {
      const stored = await ctx.storage.get(STORAGE_KEY);
      if (stored !== undefined) config = normalizeConfig(stored);
    } catch (error) {
      warn("stored configuration is invalid; using defaults", error);
    }

    const states = new Map();
    let stopped = false;
    let configQueue = Promise.resolve();
    let rpcRegistration;
    let toolRegistration;
    const hookRegistrations = [];

    function stateFor(sessionID) {
      let state = states.get(sessionID);
      if (state === undefined) {
        state = createState();
        states.set(sessionID, state);
      }
      return state;
    }

    function removeState(sessionID) {
      const state = states.get(sessionID);
      if (state === undefined) return;
      clearTimers(state);
      states.delete(sessionID);
    }

    async function safeGetSession(sessionID) {
      try {
        return await ctx.session.get({ sessionID });
      } catch {
        return undefined;
      }
    }

    async function listModels() {
      try {
        const result = await ctx.model.list();
        if (Array.isArray(result)) return result;
        if (result && Array.isArray(result.data)) return result.data;
        return [];
      } catch (error) {
        warn("could not list models", error);
        return [];
      }
    }

    async function computeSessionUsage(sessionID) {
      try {
        const [session, messages, models] = await Promise.all([
          ctx.session.get({ sessionID }),
          ctx.session.context({ sessionID }),
          listModels(),
        ]);
        return computeUsage(session, messages, models);
      } catch (error) {
        warn(`could not compute context usage for ${sessionID}`, error);
        return undefined;
      }
    }

    async function admitNativeCompaction(sessionID, state, source, { markInFlight = false } = {}) {
      if (markInFlight) state.compactionInFlight = true;
      try {
        const admitted = await ctx.session.compact({ sessionID, delivery: "steer" });
        return admitted;
      } catch (error) {
        if (markInFlight) state.compactionInFlight = false;
        warn(`${source} compaction request failed for ${sessionID}`, error);
        return undefined;
      }
    }

    // ---------------------------------------------------------------------
    // F1: early compaction
    // ---------------------------------------------------------------------

    async function maybeEarlyCompact(sessionID, origin) {
      const state = states.get(sessionID) ?? stateFor(sessionID);
      const current = config;
      if (stopped || !current.early.enabled) return;
      const expectedMode = origin === "prompt" ? "beforeTurn" : "betweenSteps";
      if (current.early.mode !== expectedMode) return;
      if (state.compactionInFlight || state.f1Queued || state.f1AwaitingBaseline) return;

      const usage = await computeSessionUsage(sessionID);
      if (stopped || states.get(sessionID) !== state) return;
      if (!shouldTriggerEarly(usage, current.early.thresholdRatio, state.f1BaselineTokens)) return;
      if (state.compactionInFlight || state.f1Queued || state.f1AwaitingBaseline) return;

      // Lock synchronously before awaiting so concurrent hooks cannot queue twice.
      state.f1Queued = true;
      try {
        const admitted = await ctx.session.compact({ sessionID, delivery: "steer" });
        state.f1QueuedId = admitted?.id;
      } catch (error) {
        state.f1Queued = false;
        state.f1QueuedId = undefined;
        warn(`early compaction request failed for ${sessionID}`, error);
      }
    }

    // ---------------------------------------------------------------------
    // F2: idle delay compaction
    // ---------------------------------------------------------------------

    function scheduleIdleCheck(sessionID, state) {
      clearTimer(state, "idleTimer");
      if (stopped || !config.idle.enabled) return;
      if (!state.dirtySinceCompaction) return;
      if (state.compactionInFlight || state.pending || state.pendingFired) return;

      const delay = minutesToMilliseconds(config.idle.delayMinutes);
      state.idleTimer = setTimeout(() => {
        state.idleTimer = undefined;
        void runIdleCheck(sessionID);
      }, delay);
    }

    async function runIdleCheck(sessionID) {
      const state = states.get(sessionID);
      if (state === undefined || stopped || !config.idle.enabled) return;
      if (state.compactionInFlight || state.pending || state.pendingFired) return;

      const session = await safeGetSession(sessionID);
      if (session === undefined) return;
      if (states.get(sessionID) !== state || stopped || !config.idle.enabled) return;
      if (state.compactionInFlight || state.pending || state.pendingFired) return;
      if (isSessionBusy(session)) return;
      if (session.revert !== undefined) return;
      if (session.time && session.time.archived !== undefined) return;
      if (!isRecentlyActive(session, config.idle.recentActiveMinutes)) return;

      const usage = await computeSessionUsage(sessionID);
      if (states.get(sessionID) !== state || stopped || !config.idle.enabled) return;
      if (state.compactionInFlight || state.pending || state.pendingFired) return;
      if (!shouldTriggerByIdleRatio(usage, config.idle.thresholdRatio)) return;

      await admitNativeCompaction(sessionID, state, "idle", { markInFlight: true });
    }

    function rearmIdleTimers() {
      for (const [sessionID, state] of states) {
        if (state.idleTimer !== undefined) {
          clearTimer(state, "idleTimer");
          scheduleIdleCheck(sessionID, state);
        }
      }
    }

    function clearAllIdleTimers() {
      for (const state of states.values()) clearTimer(state, "idleTimer");
    }

    // ---------------------------------------------------------------------
    // F3: model-requested compaction
    // ---------------------------------------------------------------------

    function schedulePendingCheck(sessionID, state) {
      clearTimer(state, "pendingTimer");
      if (stopped || !config.selfTool.enabled || config.selfTool.mode !== "afterTurn" || !state.pending) return;

      const delay = secondsToMilliseconds(config.selfTool.delaySeconds);
      state.pendingTimer = setTimeout(() => {
        state.pendingTimer = undefined;
        void runPendingCheck(sessionID);
      }, delay);
    }

    async function runPendingCheck(sessionID) {
      const state = states.get(sessionID);
      if (state === undefined || stopped) return;
      if (!state.pending) return;
      if (!config.selfTool.enabled || config.selfTool.mode !== "afterTurn") {
        state.pending = false;
        return;
      }
      if (state.compactionInFlight) return;

      const session = await safeGetSession(sessionID);
      if (states.get(sessionID) !== state || stopped) return;
      if (!state.pending) return;
      if (!config.selfTool.enabled || config.selfTool.mode !== "afterTurn") {
        state.pending = false;
        return;
      }
      if (state.compactionInFlight) return;
      if (session === undefined) {
        state.pending = false;
        return;
      }
      if (isSessionBusy(session)) return; // re-scheduled by the next terminal event

      state.pending = false;
      state.pendingFired = true;
      const admitted = await admitNativeCompaction(sessionID, state, "pending tool", { markInFlight: true });
      if (admitted === undefined) {
        state.pendingFired = false;
        state.compactionInFlight = false;
      }
    }

    function clearAllPending() {
      for (const state of states.values()) {
        clearTimer(state, "pendingTimer");
        state.pending = false;
        state.pendingFired = false;
      }
    }

    // ---------------------------------------------------------------------
    // Event handling
    // ---------------------------------------------------------------------

    async function trackEarlyBaseline(sessionID, state, seq) {
      const usage = await computeSessionUsage(sessionID);
      if (stopped || states.get(sessionID) !== state || state.f1BaselineSeq !== seq) return;
      state.f1BaselineTokens = usage?.tokens;
      state.f1AwaitingBaseline = false;
    }

    async function handleEvent(event) {
      const type = event?.type;
      const data = event?.data;
      const sessionID = data?.sessionID;
      if (typeof sessionID !== "string" || sessionID === "") return;

      if (type === "session.deleted") {
        removeState(sessionID);
        return;
      }

      const state = stateFor(sessionID);

      switch (type) {
        case "session.execution.started": {
          clearTimer(state, "idleTimer");
          clearTimer(state, "pendingTimer");
          // New user/system activity while a deferred tool compaction waits cancels that request.
          if (state.pending) state.pending = false;
          return;
        }
        case "session.step.ended": {
          state.dirtySinceCompaction = true;
          return;
        }
        case "session.compaction.started": {
          clearTimer(state, "idleTimer");
          state.compactionInFlight = true;
          state.f1Queued = false;
          state.f1QueuedId = undefined;
          state.dirtySinceCompaction = false;
          return;
        }
        case "session.compaction.ended": {
          state.compactionInFlight = false;
          state.f1Queued = false;
          state.f1QueuedId = undefined;
          state.pendingFired = false;
          state.dirtySinceCompaction = false;
          if (state.pending) {
            // Any successful native compaction while a tool request is pending satisfies it.
            state.pending = false;
            clearTimer(state, "pendingTimer");
          }
          state.f1AwaitingBaseline = true;
          state.f1BaselineSeq += 1;
          void trackEarlyBaseline(sessionID, state, state.f1BaselineSeq);
          return;
        }
        case "session.compaction.failed": {
          state.compactionInFlight = false;
          state.f1Queued = false;
          state.f1QueuedId = undefined;
          state.pendingFired = false;
          state.pending = false;
          state.dirtySinceCompaction = false;
          clearTimer(state, "pendingTimer");
          return;
        }
        case "session.inbox.cancelled": {
          if (state.f1QueuedId !== undefined && data.inboxID === state.f1QueuedId) {
            state.f1Queued = false;
            state.f1QueuedId = undefined;
          }
          return;
        }
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted": {
          if (type === "session.execution.interrupted" && data.reason === "shutdown") return;
          clearTimer(state, "idleTimer");
          clearTimer(state, "pendingTimer");
          if (config.selfTool.enabled && config.selfTool.mode === "afterTurn" && state.pending) {
            schedulePendingCheck(sessionID, state);
          }
          scheduleIdleCheck(sessionID, state);
          return;
        }
        default:
          return;
      }
    }

    // ---------------------------------------------------------------------
    // Configuration application
    // ---------------------------------------------------------------------

    async function applyConfigChange(previous, next) {
      if (!next.idle.enabled) {
        clearAllIdleTimers();
      } else if (previous.idle.enabled && previous.idle.delayMinutes !== next.idle.delayMinutes) {
        rearmIdleTimers();
      }

      if (!next.selfTool.enabled || next.selfTool.mode !== "afterTurn") {
        clearAllPending();
      }

      if (previous.selfTool.enabled !== next.selfTool.enabled || previous.selfTool.mode !== next.selfTool.mode) {
        try {
          await ctx.tool.reload();
        } catch (error) {
          warn("could not reload tools", error);
        }
      }
    }

    async function updateConfig(configInput) {
      let next;
      try {
        next = normalizeConfig(configInput);
      } catch (error) {
        throw new Error(`Invalid configuration: ${error instanceof Error ? error.message : String(error)}`);
      }
      const previous = config;
      const saved = cloneConfig(next);
      await ctx.storage.set(STORAGE_KEY, saved);
      config = saved;
      await applyConfigChange(previous, saved);
      if (rpcRegistration !== undefined) {
        try {
          await rpcRegistration.events.emit("changed", {});
        } catch (error) {
          warn("could not emit config change event", error);
        }
      }
      return cloneConfig(config);
    }

    rpcRegistration = await ctx.rpc.register(CompactLiteRpc, {
      getConfig: async () => cloneConfig(config),
      updateConfig: (input) => {
        const run = configQueue.then(() => updateConfig(input?.config));
        configQueue = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
    });

    toolRegistration = await ctx.tool.transform((editor) => {
      if (!config.selfTool.enabled) return;
      editor.add({
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, toolContext) => {
          const sessionID = toolContext.sessionID;
          if (!config.selfTool.enabled) {
            return { content: "Context compaction is disabled." };
          }
          if (config.selfTool.mode === "betweenSteps") {
            const admitted = await admitNativeCompaction(sessionID, stateFor(sessionID), "tool between-steps");
            if (admitted === undefined) return { content: "Context compaction could not be requested." };
            return { content: "Context compaction requested; it runs natively before your next step." };
          }
          const state = stateFor(sessionID);
          state.pending = true;
          return { content: "Context compaction scheduled for after this turn." };
        },
      });
    });

    hookRegistrations.push(
      await ctx.session.hook("prompt", async (event) => {
        try {
          await maybeEarlyCompact(event.sessionID, "prompt");
        } catch (error) {
          warn(`early compaction check before turn failed for ${event.sessionID}`, error);
        }
      }),
    );

    hookRegistrations.push(
      await ctx.session.hook("experimental.step", async (event) => {
        try {
          await maybeEarlyCompact(event.sessionID, "step");
        } catch (error) {
          warn(`early compaction check between steps failed for ${event.sessionID}`, error);
        }
      }),
    );

    const abort = new AbortController();
    const eventLoop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: EVENT_TYPES, signal: abort.signal })) {
          try {
            await handleEvent(event);
          } catch (error) {
            warn("event handler failed", error);
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) warn("event subscription failed", error);
      }
    })();
    void eventLoop;

    return async () => {
      stopped = true;
      abort.abort();
      for (const state of states.values()) clearTimers(state);
      states.clear();
      for (const registration of hookRegistrations) {
        try {
          await registration?.dispose?.();
        } catch (error) {
          warn("could not dispose session hook", error);
        }
      }
      try {
        await toolRegistration?.dispose?.();
      } catch (error) {
        warn("could not dispose tool registration", error);
      }
      try {
        await rpcRegistration?.dispose?.();
      } catch (error) {
        warn("could not dispose RPC registration", error);
      }
    };
  },
});
