import { Plugin } from "@opencode/plugin"
import { setupPlugin } from "./lifecycle"

export default Plugin.define({
  id: "opencode-api-gateway",
  setup(ctx) {
    return setupPlugin(ctx, ctx.options as Record<string, unknown>)
  },
})
