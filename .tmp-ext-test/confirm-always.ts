import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (isToolCallEventType("write", event)) {
      // Unconditional dialog: proves the headless answer path.
      const ok = await ctx.ui.confirm("Always gate", "Allow write?", 60_000);
      if (!ok) return { block: true, reason: "Blocked by headless policy" };
    }
  });
}
