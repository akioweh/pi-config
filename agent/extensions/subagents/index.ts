import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setupChildSession } from "./child.ts";
import {
  createChild,
  discoverChildren,
  isChild,
  readMessages,
} from "./sessions.ts";
import { registerSubagentTool, subagentTools } from "./tools.ts";
import { Worker } from "./worker.ts";

export default function subagents(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const parent = ctx.sessionManager;
    if (isChild(parent)) {
      setupChildSession(pi);
      return;
    }

    pi.on("resources_discover", () => ({
      skillPaths: [fileURLToPath(new URL("./SKILL.md", import.meta.url))],
    }));

    let catalog: ReturnType<typeof discoverChildren> | undefined;
    const children = () =>
      (catalog ??= discoverChildren(parent).catch((error) => {
        catalog = undefined;
        throw error;
      }));
    async function requireChild(id: string) {
      const child = (await children()).get(id);
      if (!child) throw new Error(`Unknown subagent: ${id}`);
      return child;
    }

    const workers = new Map<string, Worker>();
    const controls = new Map<string, Promise<unknown>>();
    let closing = false;
    function serialize<T>(id: string, action: () => Promise<T>): Promise<T> {
      const previous = controls.get(id);
      const next = (
        previous ? previous.catch(() => {}) : Promise.resolve()
      ).then(action);
      controls.set(id, next);
      const cleanup = () => {
        if (controls.get(id) === next) controls.delete(id);
      };
      void next.then(cleanup, cleanup);
      return next;
    }

    registerSubagentTool(pi, subagentTools.new, async ({ name }) => {
      const list = await children();
      const child = await createChild(parent, name);
      list.set(child.id, child);
      return child.id;
    });
    registerSubagentTool(pi, subagentTools.list, async () =>
      Array.from((await children()).values(), (child) => ({
        id: child.id,
        name: child.name,
        state: workers.get(child.id)?.state ?? "offline",
      })),
    );
    registerSubagentTool(
      pi,
      subagentTools.send,
      ({ id, message, interrupt }, signal) =>
        serialize(id, async () => {
          if (!message && !interrupt)
            throw new Error("An empty message requires interrupt: true.");
          const child = await requireChild(id);
          if (closing) throw new Error("Parent session is shutting down.");
          signal?.throwIfAborted();
          let worker = workers.get(id);
          if (worker && interrupt) await worker.abort();
          if (!message) return null;
          if (closing) throw new Error("Parent session is shutting down.");
          if (!worker) {
            worker = new Worker(
              child,
              parent.getCwd(),
              [
                "--session-dir",
                parent.getSessionDir(),
                "--no-context-files",
                "--no-extensions",
                "--no-skills",
                "--no-prompt-templates",
                "--tools",
                "read,bash,edit,write,subagent_output",
                "--extension",
                fileURLToPath(import.meta.url),
              ],
              () => workers.delete(id),
            );
            workers.set(id, worker);
            try {
              await worker.ready();
              if (closing) throw new Error("Parent session is shutting down.");
              signal?.throwIfAborted();
            } catch (error) {
              await worker.terminate();
              throw error;
            }
          }
          signal?.throwIfAborted();
          await worker.send(message);
          return null;
        }),
    );
    registerSubagentTool(pi, subagentTools.read, async ({ id, since }) =>
      readMessages(await requireChild(id), since),
    );
    registerSubagentTool(
      pi,
      subagentTools.waitFor,
      async ({ id, since, timeout_ms }, signal) => {
        const child = (await children()).get(id);
        const worker = workers.get(id);
        if (worker) return worker.wait(since, timeout_ms, signal);
        signal?.throwIfAborted();
        return child &&
          since !== undefined &&
          readMessages(child, since).messages.length
          ? "message"
          : "offline";
      },
    );
    registerSubagentTool(pi, subagentTools.terminate, ({ id }) =>
      serialize(id, async () => {
        await requireChild(id);
        await workers.get(id)?.terminate();
        return null;
      }),
    );

    const liveOrPending = () =>
      new Set([...workers.keys(), ...controls.keys()]);
    pi.registerCommand("stop-subagents", {
      description: "Clear queued inputs and abort all running subagents",
      async handler(_args, ctx) {
        const results = await Promise.allSettled(
          Array.from(liveOrPending(), (id) =>
            serialize(id, async () => workers.get(id)?.abort()),
          ),
        );
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [String(result.reason)] : [],
        );
        ctx.ui.notify(
          errors.length ? errors.join("\n") : "Subagents stopped.",
          errors.length ? "warning" : "info",
        );
      },
    });
    pi.on("session_shutdown", async () => {
      closing = true;
      await Promise.allSettled(
        Array.from(liveOrPending(), (id) =>
          serialize(id, async () => workers.get(id)?.terminate()),
        ),
      );
    });
  });
}
