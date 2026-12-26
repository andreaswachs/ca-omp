import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "shout",
    label: "Shout",
    description: "Return the given text in uppercase",
    parameters: Type.Object({ text: Type.String() }),
    async execute(toolCallId, params) {
      return { content: [{ type: "text", text: params.text.toUpperCase() }], details: {} };
    },
  });
}
