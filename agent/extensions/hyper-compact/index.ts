/**
 * A better (???) /compact.
 *
 * - better prompt
 * - replaces *all* current context
 * - useful for in-place handoffs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type ExtensionAPI,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Loader } from "@earendil-works/pi-tui";

const command = "hyper-compact";

export default function (pi: ExtensionAPI) {
  const prompt = readFileSync(
    new URL("./prompt.md", import.meta.url),
    "utf8",
  ).trimEnd();
  let writingSpec = false;
  pi.registerCommand(command, {
    description: "compaction but good (in-place transcript handoff)",
    handler: async (args, ctx) => {
      if (writingSpec) {
        ctx.ui.notify("Hyper-compaction is already running.", "warning");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current response to finish.", "warning");
        return;
      }
      const { model, sessionManager } = ctx;
      if (!model) {
        ctx.ui.notify("No model selected.", "warning");
        return;
      }
      const messages = convertToLlm(
        sessionManager.buildSessionProjection().messages,
      );
      const oldLeafId = sessionManager.getLeafId();
      if (
        !oldLeafId ||
        !messages.some((message) => message.role !== "system")
      ) {
        ctx.ui.notify("No conversation to compact.", "warning");
        return;
      }

      const instructions = args.trim();
      const showLoader = ctx.mode === "tui";
      let reply;
      writingSpec = true;
      try {
        if (showLoader) {
          ctx.ui.setWidget(command, (tui, theme) => {
            const loader = new Loader(
              tui,
              (text) => theme.fg("accent", text),
              (text) => theme.fg("muted", text),
              "Hyper-compacting context…",
            );
            return Object.assign(loader, { dispose: () => loader.stop() });
          });
        }
        reply = await ctx.modelRegistry
          .streamSimple(
            model,
            {
              messages: [
                ...messages,
                {
                  role: "user",
                  content: instructions
                    ? `${prompt}\n\nAdditional instructions: ${instructions}`
                    : prompt,
                  timestamp: Date.now(),
                },
              ],
            },
            { sessionId: sessionManager.getSessionId() },
          )
          .result();
      } finally {
        writingSpec = false;
        if (showLoader) ctx.ui.setWidget(command, undefined);
      }
      if (reply.stopReason === "aborted") return;
      const [answer, extra] = reply.content.filter(
        (block) => block.type !== "thinking",
      );
      const summary = answer?.type === "text" ? answer.text.trim() : "";
      if (reply.stopReason !== "stop" || !summary || extra) {
        ctx.ui.notify(
          reply.errorMessage ??
            "The model did not return a complete text spec.",
          "error",
        );
        return;
      }

      if (sessionManager.getLeafId() !== oldLeafId || !ctx.isIdle()) {
        ctx.ui.notify(
          "The conversation changed while writing the spec. Run /hyper-compact again.",
          "warning",
        );
        return;
      }

      // shortcut: Pi 1.12 exposes the live manager at runtime; use the command API once it can create a root.
      const manager = sessionManager as SessionManager;
      assert(
        typeof manager.branchWithSummary === "function" &&
          typeof manager.branch === "function" &&
          typeof manager.resetLeaf === "function" &&
          typeof manager.appendMessage === "function",
        "Failed to write to session: missing session manager mutation methods.",
      );
      const systemMessage = getCurrentSystemMessage(messages);
      let rootId: string | null = null;
      if (systemMessage) {
        manager.resetLeaf();
        rootId = manager.appendMessage({
          ...systemMessage,
          timestamp: Date.now(),
        });
        manager.branch(oldLeafId); // old leaf is recorded as the summary's source
      }
      const newLeafId = manager.branchWithSummary(
        rootId,
        summary,
        undefined,
        true,
        reply.usage,
      );
      // Restore the old leaf so navigation actually refreshes the agent and UI.
      manager.branch(oldLeafId);
      const { cancelled } = await ctx.navigateTree(newLeafId);
      if (cancelled)
        ctx.ui.notify("The spec was saved but not opened.", "warning");
    },
  });
}
