import assert from "node:assert/strict";
import test from "node:test";
import {
  CONFIG_VERSION,
  DEFAULT_CONFIG,
  F1_REARM_GROWTH_RATIO,
  cloneConfig,
  computeUsage,
  earlyTriggerFloor,
  estimateMessageTokens,
  isRecentlyActive,
  isSessionBusy,
  latestActivityMs,
  messageEstimateText,
  minutesToMilliseconds,
  normalizeConfig,
  secondsToMilliseconds,
  shouldTriggerByIdleRatio,
  shouldTriggerEarly,
} from "../src/helpers.js";

test("default config has all three feature switches off", () => {
  assert.equal(DEFAULT_CONFIG.version, CONFIG_VERSION);
  assert.equal(DEFAULT_CONFIG.early.enabled, false);
  assert.equal(DEFAULT_CONFIG.idle.enabled, false);
  assert.equal(DEFAULT_CONFIG.selfTool.enabled, false);
  assert.equal(DEFAULT_CONFIG.early.thresholdRatio, 0.35);
  assert.equal(DEFAULT_CONFIG.early.mode, "betweenSteps");
  assert.equal(DEFAULT_CONFIG.idle.delayMinutes, 80);
  assert.equal(DEFAULT_CONFIG.idle.thresholdRatio, 0.1);
  assert.equal(DEFAULT_CONFIG.idle.recentActiveMinutes, 1440);
  assert.equal(DEFAULT_CONFIG.selfTool.mode, "afterTurn");
  assert.equal(DEFAULT_CONFIG.selfTool.delaySeconds, 0);
});

test("normalizeConfig fills defaults and returns a fresh object", () => {
  const input = {
    version: 1,
    early: { enabled: true, thresholdRatio: 0.4 },
    idle: { delayMinutes: 10 },
    selfTool: { enabled: true, mode: "betweenSteps" },
  };
  const normalized = normalizeConfig(input);
  assert.deepEqual(normalized.early, { enabled: true, thresholdRatio: 0.4, mode: "betweenSteps" });
  assert.deepEqual(normalized.idle, { enabled: false, delayMinutes: 10, thresholdRatio: 0.1, recentActiveMinutes: 1440 });
  assert.deepEqual(normalized.selfTool, { enabled: true, mode: "betweenSteps", delaySeconds: 0 });
  assert.notEqual(normalized.early, input.early);
  assert.throws(() => normalizeConfig("nope"), (error) => error.message.includes("config"));
});

test("normalizeConfig rejects invalid values", () => {
  assert.throws(() => normalizeConfig({ version: 2 }));
  assert.throws(() => normalizeConfig({ early: { thresholdRatio: 0 } }), /early\.thresholdRatio/);
  assert.throws(() => normalizeConfig({ early: { thresholdRatio: 1 } }), /early\.thresholdRatio/);
  assert.throws(() => normalizeConfig({ early: { thresholdRatio: Number.NaN } }));
  assert.throws(() => normalizeConfig({ early: { mode: "other" } }), /early\.mode/);
  assert.throws(() => normalizeConfig({ early: { enabled: "yes" } }), /early\.enabled/);
  assert.throws(() => normalizeConfig({ idle: { delayMinutes: -1 } }), /idle\.delayMinutes/);
  assert.throws(() => normalizeConfig({ idle: { thresholdRatio: 0 } }), /idle\.thresholdRatio/);
  assert.throws(() => normalizeConfig({ idle: { recentActiveMinutes: -5 } }), /idle\.recentActiveMinutes/);
  assert.throws(() => normalizeConfig({ selfTool: { mode: "now" } }), /selfTool\.mode/);
  assert.throws(() => normalizeConfig({ selfTool: { delaySeconds: 1.5 } }), /selfTool\.delaySeconds/);
  assert.throws(() => normalizeConfig({ selfTool: { delaySeconds: -1 } }), /selfTool\.delaySeconds/);
  assert.throws(() => normalizeConfig({ early: [] }));
});

test("cloneConfig deep-copies nested sections", () => {
  const original = cloneConfig(DEFAULT_CONFIG);
  const copy = cloneConfig(original);
  copy.early.enabled = true;
  copy.idle.delayMinutes = 1;
  assert.equal(original.early.enabled, false);
  assert.equal(original.idle.delayMinutes, 80);
});

test("time conversions convert and clamp", () => {
  assert.equal(minutesToMilliseconds(80), 4_800_000);
  assert.equal(minutesToMilliseconds(0.5), 30_000);
  assert.equal(minutesToMilliseconds(-1), 0);
  assert.equal(minutesToMilliseconds(1_000_000), 2_147_483_647);
  assert.equal(secondsToMilliseconds(30), 30_000);
  assert.equal(secondsToMilliseconds(1.5), 1_500);
  assert.equal(secondsToMilliseconds(-1), 0);
  assert.equal(secondsToMilliseconds(1_000_000), 1_000_000_000);
  assert.equal(secondsToMilliseconds(3_000_000), 2_147_483_647);
});

test("F1 trigger uses threshold and post-compaction hysteresis", () => {
  assert.equal(F1_REARM_GROWTH_RATIO, 0.05);
  assert.equal(earlyTriggerFloor(200_000, 0.35, undefined), 70_000);
  assert.equal(earlyTriggerFloor(200_000, 0.35, 30_000), 70_000);
  assert.equal(earlyTriggerFloor(200_000, 0.35, 80_000), 90_000);
  assert.equal(earlyTriggerFloor(200_000, 0.35, 78_000), 88_000);

  const usageAt = (tokens) => ({ tokens, limit: 200_000, ratio: tokens / 200_000 });
  assert.equal(shouldTriggerEarly(usageAt(69_999), 0.35), false);
  assert.equal(shouldTriggerEarly(usageAt(70_000), 0.35), true);
  assert.equal(shouldTriggerEarly(usageAt(80_000), 0.35, 80_000), false);
  assert.equal(shouldTriggerEarly(usageAt(90_000), 0.35, 80_000), true);
  assert.equal(shouldTriggerEarly(undefined, 0.35), false);
  assert.equal(shouldTriggerEarly({ tokens: 10, limit: 0 }, 0.35), false);
});

test("F2 idle ratio uses the independent threshold", () => {
  assert.equal(shouldTriggerByIdleRatio({ tokens: 19_999, limit: 200_000 }, 0.1), false);
  assert.equal(shouldTriggerByIdleRatio({ tokens: 20_000, limit: 200_000 }, 0.1), true);
  assert.equal(shouldTriggerByIdleRatio({ tokens: 30_000, limit: 200_000 }, 0.35), false);
  assert.equal(shouldTriggerByIdleRatio(undefined, 0.1), false);
});

test("isSessionBusy understands optional busy and idle timestamps", () => {
  assert.equal(isSessionBusy({ time: { idle: 100 } }), false);
  assert.equal(isSessionBusy({ time: { idle: 100, busy: 90 } }), false);
  assert.equal(isSessionBusy({ time: { idle: 100, busy: 100 } }), false);
  assert.equal(isSessionBusy({ time: { idle: 100, busy: 110 } }), true);
  assert.equal(isSessionBusy({ time: { busy: 110 } }), true);
  assert.equal(isSessionBusy({}), false);
});

test("latest activity and recent-active window", () => {
  const now = 1_700_000_000_000;
  const session = {
    time: {
      created: now - 300_000,
      updated: now - 120_000,
      idle: now - 150_000,
      busy: now - 180_000,
      viewed: now,
    },
  };
  assert.equal(latestActivityMs(session), now - 120_000);
  assert.equal(latestActivityMs({}), undefined);
  assert.equal(isRecentlyActive(session, 1440, now), true);
  assert.equal(isRecentlyActive(session, 1, now), false);
  assert.equal(isRecentlyActive(session, 0, now), true);
  assert.equal(isRecentlyActive(session, 3, now), true);
  assert.equal(isRecentlyActive({ time: { updated: now - 30_000 } }, 1, now), true);
  assert.equal(isRecentlyActive({}, 1, now), true);
});

test("message text estimation covers assistant text, reasoning, tools and user text", () => {
  assert.equal(messageEstimateText({ type: "user", text: "hello" }), "hello");
  assert.equal(estimateMessageTokens({ type: "user", text: "12345678" }), 2);
  const toolMessage = {
    type: "assistant",
    content: [
      { type: "text", text: "abc" },
      { type: "reasoning", text: "think" },
      {
        type: "tool",
        name: "read",
        state: { status: "completed", input: { path: "x" }, content: [{ type: "text", text: "result" }] },
      },
    ],
  };
  const text = messageEstimateText(toolMessage);
  assert.match(text, /abc/);
  assert.match(text, /think/);
  assert.match(text, /read/);
  assert.match(text, /result/);
  assert.equal(estimateMessageTokens({ type: "compaction", status: "completed", summary: "x" }), 0);
});

test("computeUsage anchors on the latest assistant tokens and estimates newer messages", () => {
  const models = [
    { providerID: "p", id: "m", modelID: "m", limit: { context: 200_000, input: 150_000, output: 32_000 } },
    { providerID: "p", id: "big", modelID: "big", limit: { context: 1_000_000, output: 32_000 } },
  ];
  const session = { model: { providerID: "p", id: "m" } };
  const anchor = {
    type: "assistant",
    model: { providerID: "p", id: "m" },
    tokens: { input: 10_000, output: 2_000, reasoning: 500, cache: { read: 5_000, write: 1_000 } },
    content: [],
  };
  const after = { type: "user", text: "12345678" };
  const usage = computeUsage(session, [anchor, after], models);
  assert.equal(usage.limit, 150_000);
  assert.equal(usage.tokens, 18_502);
  assert.equal(usage.ratio, 18_502 / 150_000);
  assert.deepEqual(usage.model, { providerID: "p", id: "m" });

  const noAnchor = computeUsage(session, [after], models);
  assert.equal(noAnchor.tokens, 2);

  const switched = computeUsage(
    { model: { providerID: "p", id: "big" } },
    [{ type: "model-switched", model: { providerID: "p", id: "big" } }],
    models,
  );
  assert.equal(switched.limit, 1_000_000);
  assert.equal(switched.tokens, 0);

  assert.equal(computeUsage({ model: { providerID: "p", id: "missing" } }, [], models), undefined);
  assert.equal(computeUsage({}, [], models), undefined);
});
