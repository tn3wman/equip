import { compareSkillFiles, diffLines, type DiffLine, type FileComparison } from "./conflicts.ts";
import type { SkillFile, Version } from "./types.ts";

export const noteLimit = 1_000;

/** Published revision metadata, without file contents. */
export interface HistoryEntry {
  kind: "skill" | "instructions";
  name: string;
  /** Identifies one publication when several share a revision, such as after a rollback. */
  id: string;
  revision: string;
  createdAt: string;
  message: string;
  note?: string;
  current: boolean;
}

export const recoveredVersion = (version: Pick<Version, "message">) => version.message.startsWith("Recovered from ");

/** The published version a version replaced. Recovered copies follow every published version in the list. */
export function previousVersion<T extends Version>(versions: T[], version: T): T | undefined {
  const published = versions.filter(item => !recoveredVersion(item));
  return recoveredVersion(version)
    ? published.find(item => item.createdAt <= version.createdAt)
    : published[published.findIndex(item => item.id === version.id) + 1];
}

/** Finds a version by its ID, or the latest one with a full revision or unique prefix. */
export function findVersion<T extends Pick<Version, "id" | "revision">>(versions: T[], revision: string): T | undefined {
  const exact = versions.find(item => item.id === revision) ?? versions.find(item => item.revision === revision);
  if (exact || !revision) return exact;
  const matches = versions.filter(item => item.revision.startsWith(revision));
  return new Set(matches.map(item => item.revision)).size === 1 ? matches[0] : undefined;
}

/** Fetched versions with the reasons in the polled workspace, which can be added later. */
export const withCurrentNotes = <T extends Version>(versions: T[], polled: Version[] = []) =>
  versions.map(version => ({ ...version, note: polled.find(item => item.id === version.id)?.note ?? version.note }));

const context = 3;
function hunks(lines: DiffLine[]) {
  const shown = new Set<number>();
  lines.forEach((line, index) => {
    if (line.kind !== "same")
      for (let near = index - context; near <= index + context; near++) shown.add(near);
  });
  const output: string[] = [];
  let last = -2;
  lines.forEach((line, index) => {
    if (!shown.has(index)) return;
    if (index !== last + 1) output.push(`@@ line ${line.equipLine ?? line.localLine} @@`);
    output.push(`${line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}${line.text}`);
    last = index;
  });
  return output;
}

export const executableChange = (file: FileComparison) => (file.equip?.mode ?? 0o644) & 0o111 ? "now executable" : "no longer executable";

/** Readable unified-style diff between two complete folders. */
export function formatDiff(before: SkillFile[], after: SkillFile[]) {
  return compareSkillFiles(before, after).flatMap(file => {
    const status = [...(file.contentChanged ? [file.status] : []), ...(file.modeChanged ? [executableChange(file)] : [])].join(", ");
    return [`=== ${file.path} (${status})`,
      ...(!file.contentChanged ? [] : file.binary ? ["Binary content differs."] : hunks(diffLines(file.localText ?? "", file.equipText ?? "")))];
  }).join("\n");
}
