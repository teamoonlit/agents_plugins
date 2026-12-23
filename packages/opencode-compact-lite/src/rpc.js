import { Rpc } from "@opencode/plugin/rpc"
import { CONFIG_JSON_SCHEMA } from "./helpers.js"

export const CompactLiteRpc = Rpc.define({
  id: "compact-lite",
  methods: {
    getConfig: {
      input: { type: "object", additionalProperties: false },
      output: CONFIG_JSON_SCHEMA,
    },
    updateConfig: {
      input: {
        type: "object",
        additionalProperties: false,
        required: ["config"],
        properties: { config: CONFIG_JSON_SCHEMA },
      },
      output: CONFIG_JSON_SCHEMA,
    },
  },
  events: {
    changed: {
      schema: { type: "object", additionalProperties: false },
    },
  },
})
