import { createReadStream, readFileSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseSessionEntries,
  SessionManager,
  type ExtensionContext,
  type FileEntry,
} from "@earendil-works/pi-coding-agent";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

const CHILD = "subagents.child";
export const OUTPUT = "subagents.output";
export type Child = { id: string; name: string; path: string };

function childName(
  entry: FileEntry | undefined,
  id: string,
): string | undefined {
  if (entry?.type !== "custom" || entry.customType !== CHILD) return;
  const data = entry.data as { id?: string; name?: string } | undefined;
  if (data?.id === id && typeof data.name === "string") return data.name;
}

export function isChild(manager: ReadonlySessionManager): boolean {
  return (
    childName(manager.getEntries()[0], manager.getSessionId()) !== undefined
  );
}

export async function createChild(
  parent: ReadonlySessionManager,
  name: string,
): Promise<Child> {
  const parentSession = parent.getSessionFile();
  if (!parentSession)
    throw new Error("Subagents require a persistent parent session.");
  const dir = parent.getSessionDir();
  const manager = SessionManager.create(parent.getCwd(), dir, {
    parentSession,
  });
  const id = manager.getSessionId();
  const path = manager.getSessionFile()!;
  const display = `${parent.getSessionId().slice(-6)}/${id.slice(-6)} · ${name}`;
  manager.appendCustomEntry(CHILD, { id, name: display });
  manager.appendSessionInfo(display);
  // Pi defers writing new files until the first conversation message.
  const entries = [manager.getHeader(), ...manager.getEntries()];
  await mkdir(dir, { recursive: true });
  await writeFile(
    path,
    entries.map((entry) => JSON.stringify(entry) + "\n").join(""),
    {
      flag: "wx",
      mode: 0o600,
    },
  );
  return { id, name: display, path };
}

async function readChild(
  path: string,
  parentSession: string,
): Promise<Child | undefined> {
  // Only inspect the native header and our creation marker, not the conversation.
  let prefix = "";
  try {
    for await (const chunk of createReadStream(path, {
      encoding: "utf8",
      highWaterMark: 4096,
    })) {
      prefix += chunk;
      const first = prefix.indexOf("\n");
      if (first === -1) continue;
      const [header] = parseSessionEntries(prefix.slice(0, first));
      if (header?.type !== "session" || header.parentSession !== parentSession)
        return;
      const second = prefix.indexOf("\n", first + 1);
      if (second === -1) continue;
      const [marker] = parseSessionEntries(prefix.slice(first + 1, second));
      const name = childName(marker, header.id);
      if (name !== undefined) return { id: header.id, name, path };
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function discoverChildren(
  parent: ReadonlySessionManager,
): Promise<Map<string, Child>> {
  const children = new Map<string, Child>();
  const parentSession = parent.getSessionFile();
  if (!parentSession) return children;
  const dir = parent.getSessionDir();
  const files = await readdir(dir, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    },
  );
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    const child = await readChild(join(dir, file.name), parentSession);
    if (child) children.set(child.id, child);
  }
  return children;
}

export function readMessages(child: Child, since?: string) {
  // shortcut: scan the transcript in one read; stream it if large transcripts become a bottleneck.
  const data = readFileSync(child.path, "utf8");
  const entries = parseSessionEntries(
    data.slice(0, data.lastIndexOf("\n") + 1),
  );
  const cursor =
    since === undefined
      ? -1
      : entries.findIndex((entry) => output(entry)?.id === since);
  if (since !== undefined && cursor === -1)
    throw new Error(`Unknown reply cursor: ${since}`);
  return {
    messages: entries.slice(cursor + 1).flatMap((entry) => output(entry) ?? []),
  };
}

export function output(entry: FileEntry) {
  if (
    entry?.type === "custom" &&
    entry.customType === OUTPUT &&
    typeof entry.data === "string"
  ) {
    return { id: entry.id, text: entry.data };
  }
}
