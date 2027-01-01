/**
 * Model-facing tool definitions.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TObject, type TSchema } from "typebox";
import { STATES, WAIT_RESULTS } from "./worker.ts";

const id = Type.String({ description: "Full subagent session ID" });
const since = Type.Optional(
  Type.String({ description: "Last processed reply ID" }),
);
const noResult = Type.Null();

export const subagentTools = {
  new: {
    name: "subagent_new",
    description: "Create a subagent session.",
    parameters: Type.Object({ name: Type.String({ minLength: 1 }) }),
    outputSchema: id,
  },
  list: {
    name: "subagent_list",
    description: "List subagent sessions.",
    parameters: Type.Object({}),
    outputSchema: Type.Array(
      Type.Object({ id, name: Type.String(), state: StringEnum(STATES) }),
    ),
  },
  send: {
    name: "subagent_send",
    description: "Send a message to a subagent.",
    parameters: Type.Object({
      id,
      message: Type.String(),
      interrupt: Type.Optional(Type.Boolean()),
    }),
    outputSchema: noResult,
  },
  read: {
    name: "subagent_read",
    description: "Read message(s) from a subagent.",
    parameters: Type.Object({ id, since }),
    outputSchema: Type.Object({
      messages: Type.Array(
        Type.Object({ id: Type.String(), text: Type.String() }),
      ),
    }),
  },
  waitFor: {
    name: "subagent_wait_for",
    description: "Wait for subagent status change.",
    parameters: Type.Object({
      id,
      since,
      timeout_ms: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 2_147_483_647 }),
      ),
    }),
    outputSchema: StringEnum(WAIT_RESULTS),
  },
  terminate: {
    name: "subagent_terminate",
    description: "Terminate a subagent (stop its process).",
    parameters: Type.Object({ id }),
    outputSchema: noResult,
  },
};

export function registerSubagentTool<P extends TObject, O extends TSchema>(
  pi: ExtensionAPI,
  tool: { name: string; description: string; parameters: P; outputSchema: O },
  run: (
    args: Static<P>,
    signal?: AbortSignal,
  ) => Static<O> | Promise<Static<O>>,
) {
  pi.registerTool({
    ...tool,
    label: tool.name.replace("subagent_", "Subagent "),
    exposure: "codemode",
    namespace: {
      name: "subagents",
      description: "Manage subagent sessions. Read the subagents skill.",
    },
    async execute(_callId, args, signal) {
      signal?.throwIfAborted();
      const result = await run(args, signal);
      return {
        content:
          result === null
            ? []
            : [{ type: "text", text: JSON.stringify(result) }],
        details: null,
        structuredContent: result,
      };
    },
  });
}
