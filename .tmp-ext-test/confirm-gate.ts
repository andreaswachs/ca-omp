import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (isToolCallEventType("bash", event) && event.input.command.includes("rm -rf")) {
      const ok = await ctx.ui.confirm("Dangerous!", "Allow rm -rf?", 60_000);
      if (!ok) return { block: true, reason: "Blocked by headless policy" };
    }
  });
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.notify("confirm-gate extension loaded", "info");
  });
}
