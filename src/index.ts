import { Plugin } from "@opencode/plugin"
import { attach } from "./host"

export default Plugin.define({
  id: "opencode-api-gateway",
  setup: ctx => attach(ctx, ctx.options),
})
