import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DesiredState, Receipt, SkillFile } from "../shared/types.ts";
import { formatDiff, type HistoryEntry } from "../shared/history.ts";
import { fileHashes, sameInstalledFileHashes } from "./file-state.ts";
import { snapshot } from "./instructions.ts";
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
  const repeated = (entry: HistoryEntry) => entries.some(other => other.id !== entry.id && other.name === entry.name && other.revision === entry.revision);
  const lines = entries.slice(0, limit).flatMap(entry => [
    [entry.revision, ...(name && repeated(entry) ? [entry.id] : []), entry.createdAt.slice(0, 16).replace("T", " ") + "Z", ...(name ? [] : [entry.name]), entry.message, ...(entry.current && name ? ["(current)"] : [])].join("  "),
    ...(entry.note ? [`    ${entry.note.replace(/\n/g, "\n    ")}`] : []),
  ]);
  if (entries.length > limit) lines.push(`${entries.length - limit} older. Use --limit to see more.`);
  return lines.join("\n");
}

const busy = "Equip synchronization is already running.";

/** The background worker may publish an edit first, so the reason is attached to the published revision afterwards. */
export async function noteCommand(args: string[], home: string, call: Call, sync: () => Promise<Receipt[]>, desiredState: () => Promise<DesiredState>) {
  const [name, note] = args;
  if (args.length !== 2 || !note?.trim()) throw new Error('Use equip note <name> "why the change was made".');
  const items = (desired: DesiredState) => [
    ...desired.skills.map(item => ({ item, aliases: [item.id, item.name], read: () => collectSkillFiles(join(home, "skills", item.name)) })),
    ...(desired.instructions ?? []).map(item => ({ item, aliases: [item.id, item.title, item.filename],
      read: async () => (await snapshot(join(home, "instructions", item.id, item.filename), item.filename)).files })),
  ];
  const matches = items(await desiredState()).filter(entry => entry.aliases.some(alias => alias.toLowerCase() === name.toLowerCase()));
  if (!matches.length) throw new Error(`${name} is not installed on this computer.`);
  if (matches.length > 1) throw new Error(`Several documents are named ${name}. Use an ID: ${matches.map(entry => entry.item.id).join(", ")}.`);
  // The reason describes the files as they are now. Synchronizing can replace them with another computer's edit.
  const { item: { id }, read } = matches[0];
  const described = fileHashes(await read());
  let receipts: Receipt[];
  for (let attempt = 0; ; attempt++) {
    try { receipts = await sync(); break; }
    catch (error) {
      if (!(error instanceof Error) || error.message !== busy || attempt >= 60) throw error;
      await sleep(1_000);
    }
  }
  const blocked = receipts.find(receipt => receipt.skillId === id && receipt.status !== "synchronized");
  if (blocked) throw new Error(`The ${blocked.agent} copy of ${name} is ${blocked.status}, so no reason was recorded. ${blocked.message ?? "Check equip status."}`);
  const published = items(await desiredState()).find(entry => entry.item.id === id)?.item;
  if (!published || !sameInstalledFileHashes(described, fileHashes(published.files)))
    throw new Error(`The local copy of ${name} differed from the revision now in Equip, so its edit was not published. Check equip status.`);
  await call(`${route(id)}/note`, { method: "POST", body: JSON.stringify({ revision: published.revision, note }) });
  return `Recorded the reason for ${name} ${published.revision}.`;
}
