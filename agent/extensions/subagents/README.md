# Subagents

Tools allowing an agent to spawn and manage child agent sessions.

Feature:

- bi-directional communication between parent and child sessions

## Usage Model

\[How, from the agent's perspective, this extension should be used.\]\
\[TODO: complete this, plus more advanced recipes\]

Simple recipes:

- `subagent_send({ id: id, message: "", interrupt: true })` to abort a child session.

- If you want all messages once the child settles, keep waiting while the result is `message`, then read the transcript once:
  ```js
  let status;
  do {
    status = await tools.subagent_wait_for({ id });
  } while (status === "message");
  const { messages } = await tools.subagent_read({ id });
  return { status, messages };
  ```

- You should probably always pass `since` to `subagent_read` to avoid re-reading old messages.

## Design

We have one design goal:

- Simple

Specifically:

- Do no magic.
  - Keep core behaviors primitive but composable.
- Build on top of existing infrastructure
  - Sessions are wholly unchanged except for the addition of the tools below.
    - There is no, e.g., automatic injection of results into the parent session or asynchronous turn mechanics.
    - Subagents are regular Pi sessions.
  - Uses Pi's existing RPC API

### Agent Interface

`codemode` is required (tools aren't classic); only low-level primitives are exposed, so agents construct their own complex behavior via scripting.

#### Main Session

```ts
type SubagentState = "offline" | "starting" | "idle" | "busy";

declare function subagent_new(args: {
  name: string;
}): Promise<string>;

declare function subagent_list(): Promise<
  {
    id: string;
    name: string;
    state: SubagentState;
  }[]
>;

declare function subagent_send(args: {
  id: string;
  message: string;
  interrupt?: boolean;
}): Promise<void>;

declare function subagent_read(args: {
  id: string;
  since?: string;
}): Promise<
  {messages: {
    id: string;
    text: string;
  }[];}
>;

declare function subagent_wait_for(args: {
  id: string;
  since?: string;
  timeout_ms?: number;
}): Promise<"message" | "settled" | "offline" | "timeout">;

declare function subagent_terminate(args: {
  id: string;
}): Promise<void>;
```

- `subagent_new` creates a named, empty session.
  Does not eagerly start a session.
- `subagent_send` sends a message to the child session.
  Queues if busy; `interrupt: true` clears the queue and aborts first.
  - rejects empty strings unless `interrupt: true`, in which case it aborts the child.
- `subagent_terminate` aborts the session and ends the process.
- `subagent_read` reads messages from the child session.
  Returns messages (if any) after `since` (message ID), or all if omitted.
- `subagent_wait_for` blocks until a new event from the child; returns `message` when the child appends an output while the call is pending, or `settled` when the child settles first.
  If `since` (message ID) is provided, it also returns `message` immediately when there is already output after that ID.
  Otherwise, an already idle child returns `settled` immediately; a missing or exited process returns `offline`.

Further detailed guidance on how to effectively use subagents is documented in a skill.
\[TODO: said skill.\]

#### Child Session

```ts
declare function subagent_output(args: { text: string }): Promise<void>;
```

Appends a message readable by the main session.

Children do *not* autoload project-level `AGENTS.md` (but Pi’s usual tools, skills, and `~/.pi/agent/AGENTS.md` are available.)
Additional system instructions

- describe the child's role as, well, a subagent; and,
- documents that the *only* way to communicate with the parent is through `subagent_output`.

### Other Behavior

- Up to one level of delegation: only a main session can create sub sessions.
- A user (TUI) `/stop-subagents` command aborts all children.
  (Clears queued inputs and aborts)

### Implementation Details

- **Sessions:** Store native Pi transcripts in the usual session directory.
  Persist the empty header and name at creation.
  Discover children by parent-session metadata.
  Use full IDs for tools and the last six characters of each ID in display names, e.g. `a13f08/c29b61 · schema-review`.
- **Processes:** Spawn `pi --mode rpc --session <path>` as a direct child of the main Pi.
  Use its existing JSONL pipes and keep only parent-owned live handles; no PID registry, custom socket, or daemon.
  Serialize startup and control operations per child so concurrent sends do not start duplicate workers or interleave with an interrupt.
- **Replies:** `subagent_output` synchronously appends a tagged custom entry using `pi.appendEntry`.
  Always read complete JSONL entries from the transcript, whether the child is live or offline.
  Use Pi’s reply entry IDs as cursors and append order for iteration; IDs identify entries without depending on line counts, compaction, or the active branch.
  No in-memory inbox or read position can fall out of sync.
  A retained cursor works across reloads and restarts as long as its entry remains in the transcript; without it, a reader can replay from the beginning.
  Codemode can retain cursors with `store()` after successful processing.
- **Settlement:** Use Pi’s `agent_settled` event, not `agent_end`, which can precede queued work or retries.
  Track settlement separately from the transcript.
  For waits with `since`, subscribe before checking the transcript so output cannot slip between the check and the wait.
  Notify pending waits after an output entry is saved; waits without `since` do not replay earlier notifications.
  Worker exit is not successful completion, and settlement is not a lock against future sends.
- **Shutdown:** Clear queued inputs before aborting, since RPC abort alone can let queued work continue.
  For termination, close stdin after aborting and allow time for Pi’s normal cleanup before escalating to signals.
  A control RPC timeout shuts down the worker without sending further RPCs.
  A missing acknowledgement does not establish whether the command ran.
  If the main process dies, the OS closes its pipe ends and workers see EOF.
  Cleanup is limited to what vanilla Pi handles; untracked descendants may survive, and a forced exit may lose in-flight work.
