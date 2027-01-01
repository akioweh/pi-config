import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const fixture = fileURLToPath(
  new URL("./scripted-provider.ts", import.meta.url),
);
const output = (text: string) => `reply:${text}`;

test(
  "child RPC lifecycle, durable replies and role separation",
  { timeout: 55_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-subagents-"));
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    const sessions = join(root, "sessions");
    const parentPath = join(sessions, "parent.jsonl");
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await mkdir(cwd);
    await mkdir(sessions);
    const bin = join(root, "bin");
    await mkdir(bin);
    // The offline test provider must be explicit even when workers skip discovery.
    await writeFile(
      join(bin, "pi"),
      '#!/bin/sh\nexec "$(PATH="$PI_TEST_PATH" command -v pi)" --extension "$PI_TEST_PROVIDER" "$@"\n',
      { mode: 0o755 },
    );
    await writeFile(
      join(agentDir, "extensions", "extra.ts"),
      `export default (pi) => pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.sections.extra = "EXTRA_EXTENSION_MARKER";
      });`,
    );
    const extraSkill = join(agentDir, "skills", "extra-skill");
    await mkdir(extraSkill, { recursive: true });
    await writeFile(
      join(extraSkill, "SKILL.md"),
      "---\nname: extra-skill\ndescription: A discovered test skill.\n---\n",
    );
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "scripted",
        defaultModel: "scripted",
        defaultTools: ["+codemode"],
      }),
    );
    await writeFile(join(agentDir, "AGENTS.md"), "GLOBAL_INSTRUCTIONS_MARKER");
    await writeFile(join(cwd, "AGENTS.md"), "PROJECT_INSTRUCTIONS_MARKER");

    function start() {
      const proc = spawn(
        "pi",
        [
          "--mode",
          "rpc",
          "--session-dir",
          sessions,
          "--session",
          parentPath,
          "-e",
          extension,
        ],
        {
          cwd,
          env: {
            ...process.env,
            HOME: root,
            PI_CODING_AGENT_DIR: agentDir,
            PI_OFFLINE: "1",
            PATH: `${bin}:${process.env.PATH}`,
            PI_TEST_PATH: process.env.PATH,
            PI_TEST_PROVIDER: fixture,
          },
        },
      );
      let stderr = "";
      proc.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      let buffer = "";
      let result:
        | { content: { text: string }[]; isError?: boolean }
        | undefined;
      proc.stdout.setEncoding("utf8").on("data", (chunk) => {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.type === "response") proc.emit("rpc-response", event);
          if (
            event.type === "tool_execution_end" &&
            event.toolName === "codemode"
          )
            result = { ...event.result, isError: event.isError };
          if (event.type === "agent_settled") proc.emit("settled");
        }
      });
      const closed = once(proc, "close");
      return {
        async run(code: string, timeout = 12_000) {
          result = undefined;
          const controller = new AbortController();
          const signal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(timeout),
          ]);
          const settled = Promise.all([
            once(proc, "settled", { signal }),
            once(proc, "rpc-response", { signal }).then(([response]) =>
              assert.equal(response.success, true, response.error),
            ),
          ]);
          proc.stdin.write(
            JSON.stringify({ type: "prompt", message: code }) + "\n",
          );
          try {
            await Promise.race([
              settled,
              closed.then(() => {
                throw new Error(`Pi exited: ${stderr}`);
              }),
            ]);
          } finally {
            controller.abort();
          }
          const text = result!.content.map((block) => block.text).join("\n");
          assert.equal(result!.isError, false, `${text}\n${stderr}`);
          const marker = text.lastIndexOf("\nRESULT:");
          assert.notEqual(marker, -1, text);
          return JSON.parse(text.slice(marker + "\nRESULT:".length));
        },
        async command(message: string) {
          const reply = once(proc, "rpc-response", {
            signal: AbortSignal.timeout(4000),
          });
          proc.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
          const [response] = await reply;
          assert.equal(response.success, true, response.error);
          assert.equal(response.data.disposition, "handled");
        },
        async close() {
          proc.stdin.end();
          const kill = setTimeout(() => proc.kill("SIGKILL"), 8_000);
          try {
            assert.deepEqual(await closed, [0, null], stderr);
          } finally {
            clearTimeout(kill);
          }
        },
      };
    }

    let parent = start();
    const run = (body: string, expression: string, timeout?: number) =>
      parent.run(
        `${body}\ntext("RESULT:" + JSON.stringify(${expression}));`,
        timeout,
      );
    try {
      const id: string = await run(
        `const id = await tools.subagent_new({ name: "review" }); store("child", id);`,
        "id",
      );
      const useId = `const id = load("child");`;
      const [childPath] = (await readdir(sessions))
        .filter((name) => name.endsWith(`_${id}.jsonl`))
        .map((name) => join(sessions, name));
      assert.ok(childPath);
      const [header, marker, nameEntry] = (await readFile(childPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(header.parentSession, parentPath);
      assert.equal(marker.type, "custom");
      const parentTranscript = await readFile(parentPath, "utf8");
      assert.match(parentTranscript, /Read the subagents skill\./);
      assert.match(parentTranscript, /<name>subagents<\/name>/);
      assert.match(parentTranscript, /<name>extra-skill<\/name>/);
      assert.match(parentTranscript, /EXTRA_EXTENSION_MARKER/);
      assert.doesNotMatch(parentTranscript, /subagent_output/);
      const parentId: string = JSON.parse(
        parentTranscript.split("\n", 1)[0],
      ).id;
      assert.equal(
        nameEntry.name,
        `${parentId.slice(-6)}/${id.slice(-6)} · review`,
      );
      assert.deepEqual(await run("", "await tools.subagent_list({})"), [
        { id, name: nameEntry.name, state: "offline" },
      ]);

      const [first, second] = await run(
        `${useId}
			await Promise.all([
				tools.subagent_send({ id, message: ${JSON.stringify(output("first"))} }),
				tools.subagent_send({ id, message: ${JSON.stringify(output("second\u2028line"))} }),
			]);
			let state;
			do { state = await tools.subagent_wait_for({ id, timeout_ms: 4000 }); } while (state === "message");
			if (state !== "settled") throw new Error(state);
			const { messages } = await tools.subagent_read({ id });
			store("cursor", messages[0].id);`,
        "messages",
      );
      assert.equal(first.text, "first");
      assert.equal(second.text, "second\u2028line");
      const transcript = await readFile(childPath, "utf8");
      assert.match(transcript, /GLOBAL_INSTRUCTIONS_MARKER/);
      assert.doesNotMatch(
        transcript,
        /PROJECT_INSTRUCTIONS_MARKER|subagent_new|EXTRA_EXTENSION_MARKER|<name>extra-skill<\/name>|"name":"codemode","description":/,
      );
      assert.match(
        transcript,
        /way to communicate with the parent is to call `subagent_output`/,
      );
      assert.match(transcript, /"name":"subagent_output","description":/);
      assert.doesNotMatch(
        transcript,
        /<name>subagents<\/name>|Read the subagents skill\.|- subagents:/,
      );

      assert.deepEqual(
        await run(
          `${useId}
			const replay = await tools.subagent_wait_for({ id, since: load("cursor") });
			await tools.subagent_send({ id, message: "hold" });
			const timeout = await tools.subagent_wait_for({ id, timeout_ms: 30 });
			await tools.subagent_send({ id, message: ${JSON.stringify(output("must not run"))} });
			await tools.subagent_send({ id, message: "", interrupt: true });
			const settled = await tools.subagent_wait_for({ id });
			await tools.subagent_terminate({ id });`,
          "[replay, timeout, settled, await tools.subagent_wait_for({ id })]",
        ),
        ["message", "timeout", "settled", "offline"],
      );

      await parent.close();
      parent = start();
      assert.deepEqual(
        await run(
          useId,
          "await tools.subagent_read({ id, since: load('cursor') })",
        ),
        { messages: [second] },
      );
      assert.deepEqual(await run("", "await tools.subagent_list({})"), [
        { id, name: nameEntry.name, state: "offline" },
      ]);
      const { size } = await stat(childPath);
      await appendFile(
        childPath,
        JSON.stringify({
          type: "custom",
          customType: "subagents.output",
          id: "torn",
          data: "not complete",
        }),
      );
      try {
        assert.deepEqual(
          await run(useId, "await tools.subagent_read({ id })"),
          { messages: [first, second] },
        );
      } finally {
        await truncate(childPath, size);
      }

      assert.equal(
        await run(
          `${useId}
			await tools.subagent_send({ id, message: "crash-worker" });`,
          "await tools.subagent_wait_for({ id, timeout_ms: 4000 })",
        ),
        "offline",
      );
      // Restart the crashed child on the same transcript, then exercise stop and shutdown.
      assert.equal(
        await run(
          `${useId}
			await tools.subagent_send({ id, message: "hold" });
			await tools.subagent_send({ id, message: ${JSON.stringify(output("must not run after stop"))} });`,
          "(await tools.subagent_list({}))[0].state",
        ),
        "busy",
      );
      await parent.command("/stop-subagents");
      assert.deepEqual(
        await run(
          useId,
          "[await tools.subagent_wait_for({ id }), await tools.subagent_read({ id, since: load('cursor') })]",
        ),
        ["settled", { messages: [second] }],
      );

      const { error, state } = await run(
        `${useId}
			let error;
			try { await tools.subagent_send({ id, message: "slow-preflight" }); }
			catch (e) { error = String(e); }
			const [{ state }] = await tools.subagent_list({});`,
        "{ error, state }",
        40_000,
      );
      assert.match(error, /RPC timed out: prompt.*outcome unknown/);
      assert.equal(state, "offline");
      assert.equal(
        await run(
          `${useId}
			await tools.subagent_send({ id, message: "hold" });`,
          "(await tools.subagent_list({}))[0].state",
        ),
        "busy",
      );
      assert.deepEqual(await run(useId, "await tools.subagent_read({ id })"), {
        messages: [first, second],
      });
    } finally {
      try {
        await parent.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);
