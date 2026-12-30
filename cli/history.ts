import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DesiredState, SkillFile } from "../shared/types.ts";
import { formatDiff, type HistoryEntry } from "../shared/history.ts";
import { fileHashes, sameInstalledFileHashes } from "./file-state.ts";
import { collectSkillFiles } from "./library.ts";

type Call = <T>(path: string, init?: RequestInit) => Promise<T>;
const route = (name: string) => `/api/device/history/${encodeURIComponent(name)}`;

function take(args: string[], flag: string) {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1]?.startsWith("--") ? undefined : args[index + 1];
  args.splice(index, value === undefined ? 1 : 2);
  return value ?? "";
}

export async function historyCommand(input: string[], call: Call) {
  const args = [...input];
  const diff = take(args, "--diff"), from = take(args, "--from"), limitText = take(args, "--limit");
  const limit = limitText === undefined ? 20 : Number(limitText || NaN);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit needs a positive whole number.");
  const [name] = args;
  if (args.length > 1 || args.some(value => value.startsWith("--")) || from === "" ||
      (!name && (diff !== undefined || from !== undefined)))
    throw new Error("Use equip history [name] [--limit N], or equip history <name> --diff [REV] [--from REV].");
  if (diff !== undefined || from !== undefined) {
    const query = new URLSearchParams({ ...(diff ? { revision: diff } : {}), ...(from ? { from } : {}) });
    const result = await call<{ revision: string; from?: string; before: SkillFile[]; after: SkillFile[] }>(`${route(name)}/diff?${query}`);
    return `${name}: ${result.from ?? "first version"} → ${result.revision}\n${formatDiff(result.before, result.after) || "No differences."}`;
  }
  const entries = await call<HistoryEntry[]>(name ? route(name) : "/api/device/history");
  if (!entries.length) return "No published revisions.";
  const lines = entries.slice(0, limit).flatMap(entry => [
    [entry.revision, entry.createdAt.slice(0, 16).replace("T", " ") + "Z", ...(name ? [] : [entry.name]), entry.message, ...(entry.current && name ? ["(current)"] : [])].join("  "),
    ...(entry.note ? [`    ${entry.note.replace(/\n/g, "\n    ")}`] : []),
  ]);
  if (entries.length > limit) lines.push(`${entries.length - limit} older. Use --limit to see more.`);
  return lines.join("\n");
}

const busy = "Equip synchronization is already running.";

/** The background worker may publish an edit first, so the reason is attached to the published revision afterwards. */
export async function noteCommand(args: string[], home: string, call: Call, sync: () => Promise<unknown>, desiredState: () => Promise<DesiredState>) {
  const [name, note] = args;
  if (args.length !== 2 || !note?.trim()) throw new Error('Use equip note <name> "why the change was made".');
  for (let attempt = 0; ; attempt++) {
    try { await sync(); break; }
    catch (error) {
      if (!(error instanceof Error) || error.message !== busy || attempt >= 60) throw error;
      await sleep(1_000);
    }
  }
  const desired = await desiredState();
  const matches = (values: string[]) => values.some(value => value.toLowerCase() === name.toLowerCase());
  const skill = desired.skills.find(item => matches([item.name]));
  const document = desired.instructions?.find(item => matches([item.id, item.title, item.filename]));
  const item = skill ?? document;
  if (!item) throw new Error(`${name} is not installed on this computer.`);
  const local: SkillFile[] = skill
    ? await collectSkillFiles(join(home, "skills", skill.name))
    : [{ path: document!.filename, content: await readFile(join(home, "instructions", document!.id, document!.filename), "utf8") }];
  if (!sameInstalledFileHashes(fileHashes(local), fileHashes(item.files)))
    throw new Error(`The local copy of ${name} differs from Equip, so its edit was not published. Check equip status.`);
  await call(`${route(skill ? skill.name : document!.id)}/note`, { method: "POST", body: JSON.stringify({ revision: item.revision, note }) });
  return `Recorded the reason for ${name} ${item.revision}.`;
}
