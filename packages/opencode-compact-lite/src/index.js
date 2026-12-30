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
const INSTANCES_KEY = Symbol.for("opencode-compact-lite.instances.v1");

function liveInstances() {
  const store = globalThis;
  if (!(store[INSTANCES_KEY] instanceof Set)) store[INSTANCES_KEY] = new Set();
  return store[INSTANCES_KEY];
}

function configsEqual(a, b) {
  return (
    a.version === b.version &&
    a.early.enabled === b.early.enabled &&
    a.early.thresholdRatio === b.early.thresholdRatio &&
    a.early.mode === b.early.mode &&
    a.idle.enabled === b.idle.enabled &&
    a.idle.delayMinutes === b.idle.delayMinutes &&
    a.idle.thresholdRatio === b.idle.thresholdRatio &&
    a.idle.recentActiveMinutes === b.idle.recentActiveMinutes &&
    a.selfTool.enabled === b.selfTool.enabled &&
    a.selfTool.mode === b.selfTool.mode &&
    a.selfTool.delaySeconds === b.selfTool.delaySeconds
  );
}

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

    function enqueueConfig(task) {
      const run = configQueue.then(task);
      configQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }

    async function readStoredConfig() {
      try {
        const stored = await ctx.storage.get(STORAGE_KEY);
        if (stored === undefined) return cloneConfig(DEFAULT_CONFIG);
        return normalizeConfig(stored);
      } catch (error) {
        warn("stored configuration is invalid; using defaults", error);
        return cloneConfig(DEFAULT_CONFIG);
      }
    }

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

    function earlyCheckApplies(current, origin, first) {
      if (origin === "prompt") return current.early.mode === "beforeTurn";
      if (current.early.mode === "betweenSteps") return true;
      return current.early.mode === "beforeTurn" && first;
    }

    async function maybeEarlyCompact(sessionID, origin, { first = false } = {}) {
      const state = states.get(sessionID) ?? stateFor(sessionID);
      if (stopped) return;
      const current = await syncConfig();
      if (stopped || states.get(sessionID) !== state) return;
      if (!current.early.enabled || !earlyCheckApplies(current, origin, first)) return;
      if (state.compactionInFlight || state.f1Queued || state.f1AwaitingBaseline) return;

      const usage = await computeSessionUsage(sessionID);
      if (stopped || states.get(sessionID) !== state) return;
      const latest = await syncConfig();
      if (stopped || states.get(sessionID) !== state) return;
      if (!latest.early.enabled || !earlyCheckApplies(latest, origin, first)) return;
      if (!usage) {
        if (!state.warnedEarlyUsage) {
          state.warnedEarlyUsage = true;
          warn(`could not estimate context usage for ${sessionID}; early compaction skipped`);
        }
        return;
      }
      state.warnedEarlyUsage = false;
      if (!shouldTriggerEarly(usage, latest.early.thresholdRatio, state.f1BaselineTokens)) return;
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
      if (state === undefined || stopped) return;
      const before = config;
      const current = await syncConfig();
      if (state === undefined || states.get(sessionID) !== state || stopped || !current.idle.enabled) return;
      if (state.compactionInFlight || state.pending || state.pendingFired) return;
      if (current.idle.delayMinutes !== before.idle.delayMinutes) {
        // The delay changed just as this timer fired; apply the new delay instead of firing early.
        scheduleIdleCheck(sessionID, state);
        return;
      }

      const session = await safeGetSession(sessionID);
      if (session === undefined) return;
      const latest = await syncConfig();
      if (states.get(sessionID) !== state || stopped || !latest.idle.enabled) return;
      if (state.compactionInFlight || state.pending || state.pendingFired) return;
      if (isSessionBusy(session)) return;
      if (session.revert !== undefined) return;
      if (session.time && session.time.archived !== undefined) return;
      if (!isRecentlyActive(session, latest.idle.recentActiveMinutes)) return;

      const usage = await computeSessionUsage(sessionID);
      const final = await syncConfig();
      if (states.get(sessionID) !== state || stopped || !final.idle.enabled) return;
      if (state.compactionInFlight || state.pending || state.pendingFired) return;
      if (!shouldTriggerByIdleRatio(usage, final.idle.thresholdRatio)) return;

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
      const before = config;
      const current = await syncConfig();
      if (stopped || states.get(sessionID) !== state) return;
      if (!state.pending) return;
      if (!current.selfTool.enabled || current.selfTool.mode !== "afterTurn") {
        state.pending = false;
        return;
      }
      if (state.compactionInFlight) return;
      if (current.selfTool.delaySeconds !== before.selfTool.delaySeconds) {
        schedulePendingCheck(sessionID, state);
        return;
      }

      const session = await safeGetSession(sessionID);
      if (states.get(sessionID) !== state || stopped) return;
      const latest = await syncConfig();
      if (stopped || states.get(sessionID) !== state) return;
      if (!state.pending) return;
      if (!latest.selfTool.enabled || latest.selfTool.mode !== "afterTurn") {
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

    function rearmPendingChecks() {
      for (const [sessionID, state] of states) {
        if (state.pendingTimer !== undefined) {
          clearTimer(state, "pendingTimer");
          schedulePendingCheck(sessionID, state);
        }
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

      const current = await syncConfig();
      if (stopped) return;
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
          if (current.selfTool.enabled && current.selfTool.mode === "afterTurn" && state.pending) {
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
      if (
        previous.early.enabled !== next.early.enabled ||
        previous.early.thresholdRatio !== next.early.thresholdRatio ||
        previous.early.mode !== next.early.mode
      ) {
        for (const state of states.values()) {
          state.f1Queued = false;
          state.f1QueuedId = undefined;
          state.f1AwaitingBaseline = false;
          state.f1BaselineTokens = undefined;
          state.f1BaselineSeq += 1;
        }
      }

      if (!next.idle.enabled) {
        clearAllIdleTimers();
      } else if (previous.idle.enabled && previous.idle.delayMinutes !== next.idle.delayMinutes) {
        rearmIdleTimers();
      }

      if (!next.selfTool.enabled || next.selfTool.mode !== "afterTurn") {
        clearAllPending();
      } else if (
        previous.selfTool.enabled &&
        previous.selfTool.mode === "afterTurn" &&
        previous.selfTool.delaySeconds !== next.selfTool.delaySeconds
      ) {
        rearmPendingChecks();
      }

      if (previous.selfTool.enabled !== next.selfTool.enabled || previous.selfTool.mode !== next.selfTool.mode) {
        try {
          await ctx.tool.reload();
        } catch (error) {
          warn("could not reload tools", error);
        }
      }
    }

    function syncConfig() {
      return enqueueConfig(async () => {
        if (stopped) return config;
        const next = await readStoredConfig();
        if (stopped) return config;
        if (configsEqual(config, next)) return config;
        const previous = config;
        config = next;
        await applyConfigChange(previous, next);
        return config;
      });
    }

    async function applyRemoteConfig(saved) {
      if (stopped) return;
      let next;
      try {
        next = normalizeConfig(saved);
      } catch (error) {
        warn("ignored invalid broadcast configuration", error);
        return;
      }
      await enqueueConfig(async () => {
        if (stopped || configsEqual(config, next)) return;
        const previous = config;
        config = next;
        await applyConfigChange(previous, next);
      });
    }

    async function broadcastConfig(saved) {
      const peers = Array.from(liveInstances()).filter((listener) => listener !== applyRemoteConfig);
      await Promise.all(
        peers.map(async (listener) => {
          try {
            await listener(saved);
          } catch (error) {
            warn("could not propagate configuration to another plugin instance", error);
          }
        }),
      );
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
      await broadcastConfig(saved);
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
      getConfig: async () => cloneConfig(await syncConfig()),
      updateConfig: (input) => enqueueConfig(() => updateConfig(input?.config)),
    });

    toolRegistration = await ctx.tool.transform((editor) => {
      if (!config.selfTool.enabled) return;
      editor.add({
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, toolContext) => {
          const sessionID = toolContext.sessionID;
          const current = await syncConfig();
          if (!current.selfTool.enabled) {
            return { content: "Context compaction is disabled." };
          }
          if (current.selfTool.mode === "betweenSteps") {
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
          await maybeEarlyCompact(event.sessionID, "step", { first: event?.first === true });
        } catch (error) {
          warn(`early compaction check before step failed for ${event.sessionID}`, error);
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
    liveInstances().add(applyRemoteConfig);

    return async () => {
      stopped = true;
      liveInstances().delete(applyRemoteConfig);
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
