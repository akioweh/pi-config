/**
 * Loaded only for subagent sessions.
 */
import { dirname, resolve } from "node:path";
import {
  getAgentDir,
  loadProjectContextFiles,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { OUTPUT } from "./sessions.ts";

const SUBAGENT_INSTRUCTIONS =
  "You are a subagent working for a parent Pi session. " +
  "Your **only** way to communicate with the parent is to call `subagent_output`. " +
  "The parent **does not see your ordinary assistant messages**. Send your findings or questions with `subagent_output`.";

export function setupChildSession(pi: ExtensionAPI) {
  const agentDir = resolve(getAgentDir());
  const globalContext = loadProjectContextFiles({
    cwd: agentDir,
    agentDir,
  }).filter((file) => dirname(file.path) === agentDir);
  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    systemPromptOptions.contextFiles = globalContext;
    systemPromptOptions.sections.subagent = SUBAGENT_INSTRUCTIONS;
  });

  pi.registerTool({
    name: "subagent_output",
    label: "Subagent output",
    description: "Send a message to the main agent.",
    parameters: Type.Object({ text: Type.String() }),
    outputSchema: Type.Null(),
    async execute(_callId, { text }, signal) {
      signal?.throwIfAborted();
      pi.appendEntry(OUTPUT, text);
      return { content: [], details: null, structuredContent: null };
    },
  });
}
