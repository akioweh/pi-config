import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcResponse,
} from "@earendil-works/pi-coding-agent";
import { output, readMessages, type Child } from "./sessions.ts";

export const STATES = ["offline", "starting", "idle", "busy"] as const;
export const WAIT_RESULTS = [
  "message",
  "settled",
  "offline",
  "timeout",
] as const;
type State = (typeof STATES)[number];
type WaitResult = (typeof WAIT_RESULTS)[number];
type Notice = Exclude<WaitResult, "timeout">;

type RpcRecord = JsonAgentSessionEvent | RpcExtensionUIRequest | RpcResponse;

class RpcTimeoutError extends Error {}

export class Worker {
  state: State = "starting";
  private readonly process;
  private readonly exited: Promise<void>;
  private stopping?: Promise<void>;
  private listeners = new Set<(event: Notice) => void>();
  private sequence = 0;
  private pending?: {
    id: string;
    finish: (response: RpcResponse | Error) => void;
  };

  constructor(
    private child: Child,
    cwd: string,
    args: string[],
    onExit: () => void,
  ) {
    // Pi's RpcClient doesn't expose process exit and stops with SIGTERM, not stdin EOF.
    const proc = spawn(
      "pi",
      ["--mode", "rpc", "--session", child.path, ...args],
      { cwd },
    );
    this.process = proc;
    let stderr = "";
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    let buffer = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      // RPC framing is strictly LF, unlike Node's readline.
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        let record: RpcRecord;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (record && typeof record === "object") this.receive(record);
      }
    });
    proc.stdin.on("error", (error) => this.pending?.finish(error));
    let spawnError: Error | undefined;
    proc.on("error", (error) => {
      spawnError = error;
    });
    this.exited = new Promise<void>((resolve) =>
      proc.once("close", (code, signal) => {
        this.state = "offline";
        this.pending?.finish(
          new Error(
            `Subagent ${child.id} exited (${spawnError?.message ?? signal ?? code}).${stderr ? `\n${stderr.trim()}` : ""}`,
          ),
        );
        this.notify("offline");
        onExit();
        resolve();
      }),
    );
  }

  private notify(event: Notice) {
    for (const listener of this.listeners) listener(event);
  }

  private idle() {
    this.state = "idle";
    this.notify("settled");
  }

  private receive(record: RpcRecord) {
    if (record.type === "response") {
      if (!this.pending || record.id !== this.pending.id) return;
      if (
        record.success &&
        record.command === "prompt" &&
        record.data.disposition !== "handled"
      ) {
        this.state = "busy";
      }
      this.pending.finish(record);
    } else if (record.type === "agent_start") {
      this.state = "busy";
    } else if (record.type === "agent_settled" && !this.stopping) {
      this.idle();
    } else if (record.type === "entry_appended" && output(record.entry)) {
      this.notify("message");
    } else if (
      record.type === "extension_ui_request" &&
      ["select", "confirm", "input", "editor"].includes(record.method)
    ) {
      // The parent has no UI for the RPC worker's dialogs.
      if (this.process.stdin.writable)
        this.process.stdin.write(
          JSON.stringify({
            type: "extension_ui_response",
            id: record.id,
            cancelled: true,
          }) + "\n",
        );
    }
  }

  private async request(
    command: RpcCommand,
    shutdownTimeout?: number,
  ): Promise<RpcResponse & { success: true }> {
    if (!this.process.stdin.writable || this.state === "offline")
      throw new Error("Subagent is offline.");
    const id = String(++this.sequence);
    try {
      return await new Promise((resolve, reject) => {
        const finish = (result: RpcResponse | Error) => {
          if (this.pending?.id !== id) return;
          this.pending = undefined;
          clearTimeout(timer);
          if (result instanceof Error) reject(result);
          else if (!result.success) reject(new Error(result.error));
          else resolve(result);
        };
        const timer = setTimeout(
          () =>
            finish(
              new RpcTimeoutError(`Subagent RPC timed out: ${command.type}`),
            ),
          shutdownTimeout ?? 30_000,
        );
        this.pending = { id, finish };
        this.process.stdin.write(JSON.stringify({ ...command, id }) + "\n");
      });
    } catch (error) {
      if (!(error instanceof RpcTimeoutError) || shutdownTimeout !== undefined)
        throw error;
      // No acknowledgement means the command may still run. Don't reuse this process.
      await (this.stopping ??= this.closeProcess());
      throw new Error(
        `${error.message}. Worker stopped; outcome unknown. Check for side effects before retrying.`,
        { cause: error },
      );
    }
  }

  async ready() {
    const response = await this.request({ type: "get_state" });
    if (
      response.command !== "get_state" ||
      response.data.sessionId !== this.child.id
    ) {
      throw new Error("Subagent did not open the expected session.");
    }
  }

  async send(message: string) {
    try {
      await this.request({
        type: "prompt",
        message,
        streamingBehavior: "followUp",
      });
    } catch (error) {
      if (this.state === "starting") await this.terminate();
      throw error;
    }
    // A handled first prompt does not start an agent run.
    if (this.state === "starting") this.idle();
  }

  async abort(shutdownTimeout?: number) {
    await this.request({ type: "clear_queue" }, shutdownTimeout);
    await this.request({ type: "abort" }, shutdownTimeout);
  }

  terminate() {
    return (this.stopping ??= this.stop());
  }

  private async stop() {
    if (this.state === "offline") return;
    try {
      await this.abort(2000);
    } catch {
      /* Still close stdin if RPC isn't responding. */
    }
    await this.closeProcess();
  }

  private async closeProcess() {
    this.process.stdin.end();
    if (await this.exitWithin(2000)) return;
    this.process.kill("SIGTERM");
    if (await this.exitWithin(2000)) return;
    this.process.kill("SIGKILL");
    this.process.stdout.destroy();
    this.process.stderr.destroy();
    await this.exited;
  }

  private async exitWithin(ms: number) {
    const timer = new AbortController();
    try {
      return await Promise.race([
        this.exited.then(() => true),
        delay(ms, false, { signal: timer.signal }),
      ]);
    } finally {
      timer.abort();
    }
  }

  wait(
    since?: string,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<WaitResult> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        this.listeners.delete(listener);
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const finish = (result: WaitResult) => {
        cleanup();
        resolve(result);
      };
      const cancel = () => {
        cleanup();
        reject(signal?.reason);
      };
      const check = () =>
        since !== undefined &&
        readMessages(this.child, since).messages.length > 0;
      const listener = (event: Notice) => {
        try {
          if (event !== "message" || since === undefined || check())
            finish(event);
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      this.listeners.add(listener);
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        if (signal?.aborted) cancel();
        else if (check()) finish("message");
        else if (this.state === "idle" && !this.stopping) finish("settled");
        else if (this.state === "offline") finish("offline");
        else if (timeout !== undefined)
          timer = setTimeout(() => finish("timeout"), timeout);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
}
