import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Interpret test prompts as codemode scripts or direct replies; never call an external model.
export default function (pi: ExtensionAPI) {
  pi.on("input", async ({ text }) => {
    if (text !== "slow-preflight") return;
    await delay(31_000);
    return {
      action: "transform",
      text: "reply:late reply",
    };
  });

  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider("scripted", {
    api: "scripted-api",
    baseUrl: "http://localhost",
    apiKey: "unused",
    models: [
      {
        id: "scripted",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost,
        contextWindow: 100_000,
        maxTokens: 4096,
      },
    ],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const source =
        last?.role === "user"
          ? typeof last.content === "string"
            ? last.content
            : last.content
                .map((c) => (c.type === "text" ? c.text : ""))
                .join("")
          : undefined;
      const message: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      if (source === "crash-worker") {
        setTimeout(() => process.exit(23), 250);
      } else if (source === "hold") {
        void delay(60_000, undefined, { signal: options?.signal }).then(
          () => stream.end(message),
          () => {
            message.stopReason = "aborted";
            stream.push({ type: "error", reason: "aborted", error: message });
          },
        );
      } else if (source !== undefined) {
        const reply = source.startsWith("reply:");
        message.stopReason = "toolUse";
        message.content.push({
          type: "toolCall",
          name: reply ? "subagent_output" : "codemode",
          id: randomUUID(),
          arguments: reply
            ? { text: source.slice("reply:".length) }
            : { code: source },
        });
        stream.push({ type: "done", reason: "toolUse", message });
      } else {
        message.content.push({ type: "text", text: "Ordinary assistant text" });
        stream.push({ type: "done", reason: "stop", message });
      }
      return stream;
    },
  });
}
