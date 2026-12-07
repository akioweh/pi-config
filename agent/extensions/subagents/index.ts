import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  loadProjectContextFiles,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TObject, type TSchema } from "typebox";
import {
  createChild,
  discoverChildren,
  isChild,
  OUTPUT,
  readMessages,
} from "./sessions.ts";
import { STATES, WAIT_RESULTS, Worker } from "./worker.ts";

const id = Type.String({ description: "Full child session ID" });
const since = Type.Optional(
  Type.String({ description: "Last processed reply entry ID" }),
);
const noResult = Type.Null();

export default function subagents(pi: ExtensionAPI) {
  function register<P extends TObject, O extends TSchema>(
    name: string,
    description: string,
    parameters: P,
    outputSchema: O,
    run: (
      args: Static<P>,
      signal?: AbortSignal,
    ) => Static<O> | Promise<Static<O>>,
  ) {
    pi.registerTool({
      name: `subagent_${name}`,
      label: `Subagent ${name}`,
      description,
      parameters,
      outputSchema,
      exposure: "codemode",
      namespace: {
        name: "subagents",
        description:
          "Manage child Pi sessions. Poll for replies explicitly; they are not injected into this session.",
      },
      async execute(_callId, args, signal) {
        signal?.throwIfAborted();
        const result = await run(args, signal);
        return {
          content: [
            {
              type: "text",
              text: result === null ? "Done" : JSON.stringify(result),
            },
          ],
          details: null,
          structuredContent: result,
        };
      },
    });
  }

  pi.on("session_start", (_event, ctx) => {
    const parent = ctx.sessionManager;
    if (isChild(parent)) {
      const agentDir = resolve(getAgentDir());
      const globalContext = loadProjectContextFiles({
        cwd: agentDir,
        agentDir,
      }).filter((file) => dirname(file.path) === agentDir);
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.contextFiles = globalContext;
        systemPromptOptions.sections.subagent =
          "You are a subagent working for a parent Pi session. " +
          "Your only way to communicate with the parent is tools.subagent_output({ text }) through codemode. " +
          "The parent does not see your ordinary assistant messages. Send your findings or questions with subagent_output.";
      });
      register(
        "output",
        "Append a reply for the parent session.",
        Type.Object({ text: Type.String() }),
        noResult,
        ({ text }) => {
          pi.appendEntry(OUTPUT, text);
          return null;
        },
      );
      return;
    }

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

    register(
      "new",
      "Create a named child session without starting its process. Returns its ID.",
      Type.Object({ name: Type.String({ minLength: 1 }) }),
      id,
      async ({ name }) => {
        const list = await children();
        const child = await createChild(parent, name);
        list.set(child.id, child);
        return child.id;
      },
    );
    register(
      "list",
      "List child sessions and their current process states.",
      Type.Object({}),
      Type.Array(
        Type.Object({ id, name: Type.String(), state: StringEnum(STATES) }),
      ),
      async () =>
        Array.from((await children()).values(), (child) => ({
          id: child.id,
          name: child.name,
          state: workers.get(child.id)?.state ?? "offline",
        })),
    );
    register(
      "send",
      "Send a message, starting the child if offline or queuing a follow-up if busy. To clear the queue and abort first, pass interrupt: true; an empty interrupt only aborts.",
      Type.Object({
        id,
        message: Type.String(),
        interrupt: Type.Optional(Type.Boolean()),
      }),
      noResult,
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
                "--tools",
                "+codemode",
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
    register(
      "read",
      "Read saved replies in append order, strictly after since if supplied. Pass the last processed reply ID to avoid replay.",
      Type.Object({ id, since }),
      Type.Object({
        messages: Type.Array(
          Type.Object({ id: Type.String(), text: Type.String() }),
        ),
      }),
      async ({ id, since }) => readMessages(await requireChild(id), since),
    );
    register(
      "wait_for",
      "Wait for a new reply, settlement, process exit, or timeout. With since, already saved replies after that cursor also count.",
      Type.Object({
        id,
        since,
        timeout_ms: Type.Optional(
          Type.Integer({ minimum: 0, maximum: 2_147_483_647 }),
        ),
      }),
      StringEnum(WAIT_RESULTS),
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
    register(
      "terminate",
      "Clear the queue, abort, and shut down a child process. Keeps its transcript.",
      Type.Object({ id }),
      noResult,
      ({ id }) =>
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
