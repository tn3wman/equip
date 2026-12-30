import { setTimeout as sleep } from "node:timers/promises";
import type { SkillFile } from "../shared/types.ts";
import { formatDiff, type HistoryEntry } from "../shared/history.ts";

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
  const repeated = (entry: HistoryEntry) => entries.some(other => other.id !== entry.id && other.name === entry.name && other.revision === entry.revision);
  const lines = entries.slice(0, limit).flatMap(entry => [
    [entry.revision, ...(repeated(entry) ? [entry.id] : []), entry.createdAt.slice(0, 16).replace("T", " ") + "Z", ...(name ? [] : [entry.name]), entry.message, ...(entry.current && name ? ["(current)"] : [])].join("  "),
    ...(entry.note ? [`    ${entry.note.replace(/\n/g, "\n    ")}`] : []),
  ]);
  if (entries.length > limit) lines.push(`${entries.length - limit} older. Use --limit to see more.`);
  return lines.join("\n");
}

const busy = "Equip synchronization is already running.";

/** Publishes any pending edit, then describes it. Equip checks that the edit was published, and by this computer. */
export async function noteCommand(args: string[], call: Call, sync: () => Promise<string[]>) {
  const [name, note] = args;
  if (args.length !== 2 || !note?.trim()) throw new Error('Use equip note <name> "why the change was made".');
  let unpublished: string[];
  for (let attempt = 0; ; attempt++) {
    try { unpublished = await sync(); break; }
    catch (error) {
      if (!(error instanceof Error) || error.message !== busy || attempt >= 60) throw error;
      await sleep(1_000);
    }
  }
  const recorded = await call<{ name: string; revision: string }>(`${route(name)}/note`, { method: "POST", body: JSON.stringify({ note, unpublished }) });
  return `Recorded the reason for ${recorded.name} ${recorded.revision}.`;
}
