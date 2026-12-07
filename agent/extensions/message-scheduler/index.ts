import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parse } from "chrono-node";

const USAGE =
  "/later 1h30m <message> · /later tomorrow at 9am -- <message> · /later to list · /later cancel <id>";

export default function (pi: ExtensionAPI) {
  const pending = new Map<
    number,
    { text: string; timer: ReturnType<typeof setTimeout> }
  >();
  let nextId = 1;

  pi.registerCommand("later", {
    description: USAGE,
    handler: async (args, ctx) => {
      const input = args.trim();
      if (!input) {
        // list items
        const lines = [...pending].map(
          ([id, { text }]) =>
            `#${id}: ${text.split("\n", 1)[0]?.slice(0, 100)}`,
        );
        ctx.ui.notify(lines.join("\n") || "No scheduled messages.", "info");
        return;
      }

      const cancel = /^cancel\s+(\d+)$/.exec(input);
      if (cancel) {
        // remove item
        const id = Number(cancel[1]);
        const item = pending.get(id);
        if (!item)
          return ctx.ui.notify(`No scheduled message #${id}.`, "error");
        clearTimeout(item.timer);
        pending.delete(id);
        ctx.ui.notify(`Cancelled #${id}.`, "info");
        return;
      }

      // accepts:
      // 1. time spec -- <message>
      // 2. space-less-time-spec <message>
      const [, when, text] =
        /^(.*?)\s+--\s+(.+)$/s.exec(input) ??
        /^(\S+)\s+(.+)$/s.exec(input) ??
        [];
      if (!when || !text) return ctx.ui.notify(USAGE, "error");

      const now = new Date();
      const [match] = parse(when, now, { forwardDate: true });
      if (match?.text !== when || match.end)
        return ctx.ui.notify(USAGE, "error");
      const due = match.date();
      const delay = due.getTime() - now.getTime();
      if (!(delay > 0 && delay <= 24 * 60 * 60 * 1_000)) {
        return ctx.ui.notify(
          "Choose a time within the next 24 hours.",
          "error",
        );
      }

      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        pi.sendUserMessage(text, { deliverAs: "followUp" });
      }, delay);
      timer.unref();
      pending.set(id, { text, timer });
      ctx.ui.notify(`#${id} scheduled for ${due.toLocaleString()}.`, "info");
    },
  });

  pi.on("session_shutdown", () => {
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
  });
}
