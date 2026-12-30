import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../src/index.js";
import { DEFAULT_CONFIG, cloneConfig } from "../src/helpers.js";
import { assistantUsage, createFakeContext, delay, makeSession } from "./fake.mjs";

const SESSION_ID = "ses_test";
const TOOL_NAME = "compact_context";

function fullConfig(mutate) {
  const config = cloneConfig(DEFAULT_CONFIG);
  if (mutate) mutate(config);
  return config;
}

async function setup(options = {}) {
  const session = makeSession(SESSION_ID, options.session);
  const messages = options.messages ?? [assistantUsage(10_000)];
  const fake = createFakeContext({
    storage: options.storage,
    sessions: options.sessions ?? [[SESSION_ID, session]],
    messages: options.messagesMap ?? [[SESSION_ID, messages]],
    models: options.models,
  });
  const cleanup = await plugin.setup(fake.ctx);
  return { fake, cleanup };
}

test("defaults: all switches off, no tool and no compaction calls", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(90_000)] });
  try {
    const config = await fake.callRpc("getConfig", {});
    assert.deepEqual(config, cloneConfig(DEFAULT_CONFIG));
    assert.equal(fake.getTool(TOOL_NAME), undefined);
    await fake.triggerHook("prompt", { sessionID: SESSION_ID });
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    fake.emit("session.step.ended", { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(40);
    assert.equal(fake.compactCalls.length, 0);
  } finally {
    await cleanup();
  }
});

test("updateConfig persists, emits changed, registers/removes the tool and rejects invalid input", async () => {
  const { fake, cleanup } = await setup();
  try {
    const enabled = fullConfig((config) => {
      config.selfTool.enabled = true;
    });
    const saved = await fake.updateConfig(enabled);
    assert.deepEqual(saved, enabled);
    assert.deepEqual(fake.store.get("config"), enabled);
    assert.deepEqual(fake.rpcEvents.at(-1), { name: "changed", data: {} });
    assert.ok(fake.getTool(TOOL_NAME));
    assert.equal(fake.getTool(TOOL_NAME).description, "Request native context compaction.");
    assert.deepEqual(fake.getTool(TOOL_NAME).input, {
      type: "object",
      properties: {},
      additionalProperties: false,
    });

    const disabled = fullConfig();
    await fake.updateConfig(disabled);
    assert.equal(fake.getTool(TOOL_NAME), undefined);
    assert.equal(fake.rpcReloads.length, 2);

    await assert.rejects(() => fake.updateConfig({ ...disabled, early: { ...disabled.early, thresholdRatio: 2 } }), /Invalid configuration/);
    assert.deepEqual(await fake.callRpc("getConfig", {}), disabled);
  } finally {
    await cleanup();
  }
});

test("F1 betweenSteps triggers before the next step, coalesces, and re-arms after 5% growth", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(70_000)] });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.early = { enabled: true, thresholdRatio: 0.35, mode: "betweenSteps" };
      }),
    );

    await fake.triggerHook("prompt", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 0);

    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.deepEqual(fake.compactCalls, [{ sessionID: SESSION_ID, delivery: "steer" }]);

    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 1);

    fake.emit("session.compaction.started", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.messages.set(SESSION_ID, [assistantUsage(30_000)]);
    fake.emit("session.compaction.ended", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(10);

    // baseline 30k, threshold 70k, rearm floor max(70k, 30k + 5% of 200k) = 70k
    fake.messages.set(SESSION_ID, [assistantUsage(69_999)]);
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 1);
    fake.messages.set(SESSION_ID, [assistantUsage(70_000)]);
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 2);

    // If compaction leaves more than the threshold, require another 5% of the window.
    fake.emit("session.compaction.started", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.messages.set(SESSION_ID, [assistantUsage(80_000)]);
    fake.emit("session.compaction.ended", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(10);
    fake.messages.set(SESSION_ID, [assistantUsage(89_999)]);
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 2);
    fake.messages.set(SESSION_ID, [assistantUsage(90_000)]);
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 3);
  } finally {
    await cleanup();
  }
});

test("F1 beforeTurn triggers from the prompt hook and not from the step hook", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(70_000)] });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.early = { enabled: true, thresholdRatio: 0.35, mode: "beforeTurn" };
      }),
    );
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 0);
    await fake.triggerHook("prompt", { sessionID: SESSION_ID, prompt: { text: "hello" } });
    assert.deepEqual(fake.compactCalls, [{ sessionID: SESSION_ID, delivery: "steer" }]);
  } finally {
    await cleanup();
  }
});

test("F1 beforeTurn checks the first step of synthetic/agent turns", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(70_000)] });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.early = { enabled: true, thresholdRatio: 0.35, mode: "beforeTurn" };
      }),
    );
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID, first: false });
    assert.equal(fake.compactCalls.length, 0);
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID, first: true });
    assert.deepEqual(fake.compactCalls, [{ sessionID: SESSION_ID, delivery: "steer" }]);
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID, first: true });
    await fake.triggerHook("prompt", { sessionID: SESSION_ID, prompt: { text: "hello" } });
    assert.equal(fake.compactCalls.length, 1);
  } finally {
    await cleanup();
  }
});

test("changing F1 threshold clears the old post-compaction baseline", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(70_000)] });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.early = { enabled: true, thresholdRatio: 0.35, mode: "betweenSteps" };
      }),
    );
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    fake.emit("session.compaction.started", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.messages.set(SESSION_ID, [assistantUsage(30_000)]);
    fake.emit("session.compaction.ended", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(10);

    await fake.updateConfig(
      fullConfig((config) => {
        config.early = { enabled: true, thresholdRatio: 0.1, mode: "betweenSteps" };
      }),
    );
    fake.messages.set(SESSION_ID, [assistantUsage(25_000)]);
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 2);
  } finally {
    await cleanup();
  }
});

test("F1 can be cancelled from inbox.cancelled and does nothing when disabled", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(70_000)] });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.early = { enabled: true, thresholdRatio: 0.35, mode: "betweenSteps" };
      }),
    );
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 1);
    fake.emit("session.inbox.cancelled", { sessionID: SESSION_ID, inboxID: "cmp_1" });
    await fake.flushEvents();
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 2);

    await fake.updateConfig(fullConfig());
    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID });
    assert.equal(fake.compactCalls.length, 2);
  } finally {
    await cleanup();
  }
});

test("F2 compacts once after the idle delay, only when above threshold, and does not loop after compaction", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(20_000)] });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.idle = { enabled: true, delayMinutes: 0.001, thresholdRatio: 0.1, recentActiveMinutes: 1440 };
      }),
    );

    fake.emit("session.step.ended", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    assert.equal(fake.compactCalls.length, 0);

    await delay(120);
    assert.deepEqual(fake.compactCalls, [{ sessionID: SESSION_ID, delivery: "steer" }]);

    // A compaction-only drain ends with no step after compaction, so no new idle timer is armed.
    fake.emit("session.compaction.started", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.compaction.ended", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(140);
    assert.equal(fake.compactCalls.length, 1);

    // Below the F2 threshold: no compaction.
    fake.messages.set(SESSION_ID, [assistantUsage(19_999)]);
    fake.emit("session.step.ended", { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(120);
    assert.equal(fake.compactCalls.length, 1);
  } finally {
    await cleanup();
  }
});

test("F2 does not scan existing sessions when enabled or loaded, and respects the recent-active window", async () => {
  const now = Date.now();
  const oldSession = makeSession(SESSION_ID, {
    time: { created: now - 200_000, updated: now - 200_000, idle: now - 200_000 },
  });
  const { fake, cleanup } = await setup({
    sessions: [[SESSION_ID, oldSession]],
    messagesMap: [[SESSION_ID, [assistantUsage(90_000)]]],
  });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.idle = { enabled: true, delayMinutes: 0.0005, thresholdRatio: 0.1, recentActiveMinutes: 1 };
      }),
    );
    await delay(80);
    assert.equal(fake.compactCalls.length, 0);

    // Newly idle session, but its last activity is older than the 1 minute window.
    fake.emit("session.step.ended", { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(80);
    assert.equal(fake.compactCalls.length, 0);

    // Disabling and re-enabling must not scan idle sessions either.
    await fake.updateConfig(
      fullConfig((config) => {
        config.idle = { enabled: false, delayMinutes: 0.0005, thresholdRatio: 0.1, recentActiveMinutes: 1 };
      }),
    );
    await fake.updateConfig(
      fullConfig((config) => {
        config.idle = { enabled: true, delayMinutes: 0.0005, thresholdRatio: 0.1, recentActiveMinutes: 0 };
      }),
    );
    await delay(80);
    assert.equal(fake.compactCalls.length, 0);

    // recentActiveMinutes = 0 disables the age limit for newly ended sessions.
    fake.emit("session.step.ended", { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(80);
    assert.equal(fake.compactCalls.length, 1);
  } finally {
    await cleanup();
  }
});

test("F2 timers are cancelled by new execution, config disable, and session deletion", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(90_000)] });
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.idle = { enabled: true, delayMinutes: 0.001, thresholdRatio: 0.1, recentActiveMinutes: 1440 };
      }),
    );

    fake.emit("session.step.ended", { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.execution.started", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(90);
    assert.equal(fake.compactCalls.length, 0);

    fake.emit("session.step.ended", { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await fake.updateConfig(
      fullConfig((config) => {
        config.idle = { enabled: false, delayMinutes: 0.001, thresholdRatio: 0.1, recentActiveMinutes: 1440 };
      }),
    );
    await delay(90);
    assert.equal(fake.compactCalls.length, 0);

    await fake.updateConfig(
      fullConfig((config) => {
        config.idle = { enabled: true, delayMinutes: 0.001, thresholdRatio: 0.1, recentActiveMinutes: 1440 };
      }),
    );
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.deleted", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(90);
    assert.equal(fake.compactCalls.length, 0);
  } finally {
    await cleanup();
  }
});

test("F3 betweenSteps calls native compaction immediately when the tool runs", async () => {
  const { fake, cleanup } = await setup();
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.selfTool = { enabled: true, mode: "betweenSteps", delaySeconds: 0 };
      }),
    );
    const tool = fake.getTool(TOOL_NAME);
    assert.ok(tool);
    const result = await tool.execute({}, { sessionID: SESSION_ID });
    assert.match(result.content, /requested/i);
    assert.deepEqual(fake.compactCalls, [{ sessionID: SESSION_ID, delivery: "steer" }]);
  } finally {
    await cleanup();
  }
});

test("F3 afterTurn defers until the turn ends, uses second delay and coalesces calls", async () => {
  const { fake, cleanup } = await setup();
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.selfTool = { enabled: true, mode: "afterTurn", delaySeconds: 0 };
      }),
    );
    const tool = fake.getTool(TOOL_NAME);
    const first = await tool.execute({}, { sessionID: SESSION_ID });
    const second = await tool.execute({}, { sessionID: SESSION_ID });
    assert.match(first.content, /scheduled/i);
    assert.match(second.content, /scheduled/i);
    assert.equal(fake.compactCalls.length, 0);

    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(30);
    assert.deepEqual(fake.compactCalls, [{ sessionID: SESSION_ID, delivery: "steer" }]);
  } finally {
    await cleanup();
  }
});

test("F3 afterTurn pending is satisfied by another compaction and cancelled by a new execution", async () => {
  const { fake, cleanup } = await setup();
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.selfTool = { enabled: true, mode: "afterTurn", delaySeconds: 1 };
      }),
    );
    const tool = fake.getTool(TOOL_NAME);

    // Another native compaction while pending satisfies the request.
    await tool.execute({}, { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.compaction.ended", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(50);
    assert.equal(fake.compactCalls.length, 0);

    // A new execution during the delay cancels the pending request.
    await tool.execute({}, { sessionID: SESSION_ID });
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.execution.started", { sessionID: SESSION_ID });
    await fake.flushEvents();
    fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
    await fake.flushEvents();
    await delay(1100);
    assert.equal(fake.compactCalls.length, 0);
  } finally {
    await cleanup();
  }
});

test("disabling F3 removes the tool and clears pending requests", async () => {
  const { fake, cleanup } = await setup();
  try {
    await fake.updateConfig(
      fullConfig((config) => {
        config.selfTool = { enabled: true, mode: "betweenSteps", delaySeconds: 0 };
      }),
    );
    assert.ok(fake.getTool(TOOL_NAME));
    assert.equal(fake.rpcReloads.length, 1);

    // Changing an unrelated setting must not reload the tool.
    await fake.updateConfig(
      fullConfig((config) => {
        config.selfTool = { enabled: true, mode: "betweenSteps", delaySeconds: 0 };
        config.early.thresholdRatio = 0.5;
      }),
    );
    assert.equal(fake.rpcReloads.length, 1);
    assert.ok(fake.getTool(TOOL_NAME));

    await fake.updateConfig(fullConfig());
    assert.equal(fake.getTool(TOOL_NAME), undefined);
    assert.equal(fake.rpcReloads.length, 2);
  } finally {
    await cleanup();
  }
});

test("config saved by one plugin instance propagates to instances in other locations", async () => {
  const store = new Map();
  const fakeA = createFakeContext({
    store,
    sessions: [["ses_a", makeSession("ses_a")]],
    messages: [["ses_a", [assistantUsage(10_000)]]],
  });
  const fakeB = createFakeContext({
    store,
    sessions: [["ses_b", makeSession("ses_b")]],
    messages: [["ses_b", [assistantUsage(70_000)]]],
  });
  const cleanupA = await plugin.setup(fakeA.ctx);
  const cleanupB = await plugin.setup(fakeB.ctx);
  try {
    assert.equal(fakeB.getTool(TOOL_NAME), undefined);
    const next = fullConfig((config) => {
      config.early = { enabled: true, thresholdRatio: 0.35, mode: "beforeTurn" };
      config.selfTool = { enabled: true, mode: "betweenSteps", delaySeconds: 0 };
    });
    await fakeA.updateConfig(next);

    assert.ok(fakeA.getTool(TOOL_NAME));
    assert.ok(fakeB.getTool(TOOL_NAME));
    assert.deepEqual(await fakeB.callRpc("getConfig", {}), next);

    await fakeB.triggerHook("experimental.step", { sessionID: "ses_b", first: true });
    assert.deepEqual(fakeB.compactCalls, [{ sessionID: "ses_b", delivery: "steer" }]);
  } finally {
    await cleanupB();
    await cleanupA();
  }
});

test("plugin instances re-read stored config changed outside their own RPC", async () => {
  const store = new Map();
  const fake = createFakeContext({
    store,
    sessions: [[SESSION_ID, makeSession(SESSION_ID)]],
    messages: [[SESSION_ID, [assistantUsage(70_000)]]],
  });
  const cleanup = await plugin.setup(fake.ctx);
  try {
    store.set(
      "config",
      fullConfig((config) => {
        config.early = { enabled: true, thresholdRatio: 0.35, mode: "beforeTurn" };
        config.selfTool = { enabled: true, mode: "betweenSteps", delaySeconds: 0 };
      }),
    );
    assert.equal(fake.getTool(TOOL_NAME), undefined);

    await fake.triggerHook("experimental.step", { sessionID: SESSION_ID, first: true });
    assert.ok(fake.getTool(TOOL_NAME));
    assert.equal(fake.compactCalls.length, 1);
  } finally {
    await cleanup();
  }
});

test("disabling F2 in one plugin instance cancels another instance's idle timer", async () => {
  const store = new Map();
  const idleConfig = fullConfig((config) => {
    config.idle = { enabled: true, delayMinutes: 0.001, thresholdRatio: 0.1, recentActiveMinutes: 1440 };
  });
  const fakeB = createFakeContext({
    store,
    storage: { config: idleConfig },
    sessions: [["ses_b", makeSession("ses_b")]],
    messages: [["ses_b", [assistantUsage(90_000)]]],
  });
  const cleanupB = await plugin.setup(fakeB.ctx);
  try {
    fakeB.emit("session.step.ended", { sessionID: "ses_b" });
    fakeB.emit("session.execution.succeeded", { sessionID: "ses_b" });
    await fakeB.flushEvents();

    const fakeA = createFakeContext({ store });
    const cleanupA = await plugin.setup(fakeA.ctx);
    try {
      await fakeA.updateConfig(fullConfig());
    } finally {
      await cleanupA();
    }
    await delay(90);
    assert.equal(fakeB.compactCalls.length, 0);
  } finally {
    await cleanupB();
  }
});

test("cleanup removes timers, hooks, tool and RPC registrations", async () => {
  const { fake, cleanup } = await setup({ messages: [assistantUsage(90_000)] });
  await fake.updateConfig(
    fullConfig((config) => {
      config.idle = { enabled: true, delayMinutes: 0.001, thresholdRatio: 0.1, recentActiveMinutes: 1440 };
      config.selfTool.enabled = false;
    }),
  );
  fake.emit("session.step.ended", { sessionID: SESSION_ID });
  fake.emit("session.execution.succeeded", { sessionID: SESSION_ID });
  await fake.flushEvents();

  await cleanup();
  assert.equal(fake.hookDisposed, 2);
  assert.equal(fake.toolDisposed, 1);
  assert.equal(fake.rpcDisposed, 1);
  await delay(90);
  assert.equal(fake.compactCalls.length, 0);
});

test("stored valid config is loaded at startup; invalid storage falls back to defaults", async () => {
  const enabled = fullConfig((config) => {
    config.early.enabled = true;
    config.early.thresholdRatio = 0.4;
  });
  const first = await setup({ storage: { config: enabled } });
  try {
    assert.deepEqual(await first.fake.callRpc("getConfig", {}), enabled);
  } finally {
    await first.cleanup();
  }

  const invalid = await setup({ storage: { config: { version: 1, early: { enabled: true, thresholdRatio: 9 } } } });
  try {
    assert.deepEqual(await invalid.fake.callRpc("getConfig", {}), cloneConfig(DEFAULT_CONFIG));
  } finally {
    await invalid.cleanup();
  }
});
