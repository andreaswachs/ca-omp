/**
 * kagent-context: a baked-in pi extension for the BYOH actor.
 *
 * Registers a `kagent_context` tool that reports the actor's kagent runtime
 * facts (session identity, workspace, model) to the model — the PI_* shell
 * variables only reach bash commands, so this exposes them to the LLM
 * directly. Demonstrates the extension surface described in
 * packages/pi/extensions/README.md.
 */
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "kagent_context",
    label: "Kagent context",
    description:
      "Report this agent's kagent runtime context: the session ID it serves, " +
      "the durable workspace directory, the selected model provider and ID, " +
      "and the pi session file backing the conversation. Read-only.",
    parameters: Type.Object({}),
    async execute() {
      const env = process.env;
      const context = {
        kagentSessionId: env.KAGENT_SESSION_ID ?? "(not set)",
        workspace: env.PI_WORKSPACE ?? env.PWD ?? process.cwd(),
        model: env.PI_MODEL ?? "(not set)",
        provider: env.PI_PROVIDER ?? "(not set)",
        sessionFile: env.PI_SESSION_FILE ?? "(ephemeral)",
      };
      return {
        content: [{ type: "text", text: JSON.stringify(context, null, 2) }],
        details: {},
      };
    },
  });
}
