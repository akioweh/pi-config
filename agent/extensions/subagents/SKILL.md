---
name: subagents
description:
  Use this skill if you need to delegate work to subagents with independent sessions.
  Use sparingly.
---

# Subagents

`subagent_*` tools are available through codemode.
Run `return await api("subagents")` for the available tools and signatures.

## Operational model

Replies are never pushed into your conversation—you must proactively check for and read them.
Plan your workflow around this: decide whether to wait immediately or do independent work first, and collect the replies before relying on the results.

Only the parent can delegate.
Give each child a self-contained task with the relevant context, constraints, and what to report back.
Children don't inherit your conversation or automatically load project `AGENTS.md` files.

## Tool interface

- `subagent_new` creates a named, empty session without starting it.
  It returns the full session ID; use that ID, not the display name.
- `subagent_list` lists child sessions and their current states.
- `subagent_send` sends a message to the child session.
  It starts an offline child or queues the message if the child is busy.
  `interrupt: true` clears the queue and aborts first.
  Empty messages are rejected unless `interrupt: true`, in which case the call only aborts the child.
- `subagent_terminate` aborts the session and ends the process, keeping the transcript.
- `subagent_read` reads saved messages from the child session.
  It returns messages after `since` (a reply ID), or all messages if omitted.
- `subagent_wait_for` blocks until a new event from the child.
  It returns `message` when the child appends a reply while the call is pending, or `settled` if the child settles first.
  With `since`, it also returns `message` immediately if a saved reply exists after that ID.
  Otherwise, an already idle child returns `settled`, and a missing or exited process returns `offline`.
  If the optional `timeout_ms` elapses, it returns `timeout` without stopping the child.
  `settled` means idle, not that the task succeeded.

## Recipes

**Abort without sending a replacement.** Call `await tools.subagent_send({ id, message: "", interrupt: true })`.

**Collect replies in one batch.** After sending work, keep waiting while the result is `message`, without passing a cursor to the wait.
Then read once.
Here `id` is the child session ID.

```js
let status;
do {
  status = await tools.subagent_wait_for({ id, timeout_ms: 30_000 });
} while (status === "message");
const since = load(`subagents:${id}:cursor`);
const { messages } = await tools.subagent_read({ id, since });
return { status, messages };
```

If the wait times out, the read can still return replies already saved; check again later if needed.

**Avoid re-reading replies.** Omit `since` on the first read.
After processing replies, save the last processed reply ID with `store()` under the cursor key above.
Pass it as `since` on later reads.
To collect replies as they arrive, pass it to `subagent_wait_for` too; after `message`, read and advance the cursor before waiting again.
