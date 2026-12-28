// Minimal @opencode/plugin test double used by test/init.test.mjs via module hooks.
export default {
  defineWindow(fn) {
    return { kind: "window", fn }
  },
}
