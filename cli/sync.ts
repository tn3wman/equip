import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileHashes, sameInstalledFileHashes } from "./file-state.ts";
import { portableFilesRevision } from "./file-state.ts";
import type {
  DesiredState,
  Receipt,
  Skill,
  SkillFile,
} from "../shared/types.ts";
import type { RecoveryArchive } from "./recovery.ts";
import { acquireLock, renameReplacing } from "./atomic.ts";

export interface AgentTarget {
  id: string;
  name?: string;
  path: string;
  profile?: string;
  project?: string;
  deviceId?: string;
  aliases?: Array<{ profile: string; path: string }>;
  detection?: "installation" | "configuration";
  detectionPath?: string;
}
interface LedgerEntry {
  skillId: string;
  agent: string;
  profile?: string;
  project?: string;
  revision: string;
  files: Record<string, string>;
  path: string;
  observed?: true;
  canonicalPath?: string;
  transactionId?: string;
  copied?: true;
  localOwned?: true;
  retainedFromCanonical?: string;
}

function excludedDestination(
  desired: DesiredState,
  destination: { id?: string; agent?: string; profile?: string; project?: string },
) {
  const agent = destination.id ?? destination.agent;
  return (desired.excludedAgents ?? []).some(excluded =>
    excluded.agent === agent && excluded.profile === destination.profile &&
    excluded.project === destination.project);
}
interface Ledger {
  generation: number;
  installs: Record<string, LedgerEntry>;
}
interface Journal {
  destination: string;
  stage: string;
  oldPath: string;
  hadOld: boolean;
  revision: string;
  obsoletePath?: string;
  /** What the obsolete installation held when it was last checked. */
  obsoleteFiles?: Record<string, string>;
  /** Where it led, when it was a link. */
  obsoleteSource?: string;
  /** The agent leaving obsoletePath for an installation another agent already committed. */
  joining?: string;
  transactionId?: string;
  skillId?: string;
  expectedFiles?: Record<string, string>;
}

const digest = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
const keyFor = (skill: Skill, target: AgentTarget) =>
  [skill.id, target.id, target.profile ?? "", target.project ?? ""].join(":");
function enabledFor(skill: Skill, target: AgentTarget) {
  const matches = skill.targets.filter(
    (r) =>
      (!target.deviceId || r.deviceId === target.deviceId) &&
      r.agent === target.id &&
      (!r.profile || r.profile === target.profile) &&
      (!r.project || r.project === target.project),
  );
  return matches.length ? matches[matches.length - 1].enabled : true;
}
function safeName(name: string) {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\")
  )
    throw new Error(`Unsafe skill name: ${name}`);
}
function safePath(root: string, path: string) {
  const target = resolve(root, path);
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep))
    throw new Error(`Unsafe skill path: ${path}`);
  return target;
}
async function loadLedger(home: string): Promise<Ledger> {
  return JSON.parse(
    await readFile(join(home, "ledger.json"), "utf8").catch(
      () => '{"generation":0,"installs":{}}',
    ),
  );
}
async function saveJsonAtomic(path: string, value: unknown, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2), { mode });
  await renameReplacing(temp, path);
}

async function snapshot(
  root: string,
): Promise<{ files: SkillFile[]; hashes: Record<string, string> }> {
  const files: SkillFile[] = [];
  const hashes: Record<string, string> = {};
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(
      (error) => (error?.code === "ENOENT" ? [] : Promise.reject(error)),
    )) {
      const full = join(dir, entry.name);
      const path = full
        .slice(root.length + 1)
        .split("\\")
        .join("/");
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        const link = await readlink(full);
        const content = Buffer.from(link).toString("base64");
        files.push({
          path,
          content,
          encoding: "base64",
          mode: info.mode & 0o777,
        });
        hashes[path] = `symlink:${digest(link)}`;
      } else if (info.isDirectory()) await walk(full);
      else if (info.isFile()) {
        const data = await readFile(full);
        const binary = !Buffer.from(data.toString("utf8"), "utf8").equals(data);
        files.push({
          path,
          content: data.toString(binary ? "base64" : "utf8"),
          ...(binary ? { encoding: "base64" as const } : {}),
          mode: info.mode & 0o777,
        });
        hashes[path] = `${info.mode & 0o777}:${digest(data)}`;
      }
    }
  }
  await walk(root);
  return { files, hashes };
}
type Snapshots = Map<string, ReturnType<typeof snapshot>>;
/** Reads a folder once per pass. A failure is reported to whoever uses the result, even if nobody does. */
function snapshotOnce(snapshots: Snapshots, path: string) {
  let taken = snapshots.get(path);
  if (!taken) {
    taken = snapshot(path);
    taken.catch(() => {});
    snapshots.set(path, taken);
  }
  return taken;
}
function desiredHashes(files: SkillFile[]) {
  return fileHashes(files);
}
function differs(
  current: Record<string, string>,
  owned?: Record<string, string>,
) {
  return !sameInstalledFileHashes(current, owned);
}
export async function writeFiles(root: string, files: SkillFile[]) {
  for (const file of files) {
    const dest = safePath(root, file.path);
    const data = Buffer.from(
      file.content,
      file.encoding === "base64" ? "base64" : "utf8",
    );
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data, { mode: file.mode ?? 0o644 });
    if (file.mode) await chmod(dest, file.mode);
  }
}

interface CanonicalState {
  path: string;
  hashes: Record<string, string>;
  transactionId?: string;
  oldPath?: string;
  conflict?: { files: SkillFile[]; message: string };
}

/** Turns "nothing is there" into a value; a path that cannot be inspected stays an error. */
const ifAbsent = <T>(value: T) => (error: NodeJS.ErrnoException) => {
  if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return value;
  throw error;
};
const present = (path: string) => lstat(path).catch(ifAbsent(null));

/** The one spelling of a folder that links are compared by. */
const physical = (path: string) => realpath(path).catch(() => resolve(path));

/** Where a path leads, or would lead if what is missing were put back. */
async function location(path: string): Promise<string> {
  return await realpath(path).catch(ifAbsent(undefined)) ??
    (dirname(path) === path ? path : join(await location(dirname(path)), basename(path)));
}

async function linkTarget(path: string) {
  return resolve(await realpath(dirname(path)), await readlink(path));
}

async function pointsTo(path: string, expected: string) {
  const info = await present(path);
  return !!info?.isSymbolicLink() &&
    await linkTarget(path) === await location(resolve(expected));
}

/** Like pointsTo, but also when Equip's folder moved and the link names it by its old path. A link to another link is not Equip's. */
async function leadsTo(path: string, expected: string) {
  if (!(await present(path))?.isSymbolicLink()) return false;
  const inFolder = async (item: string) => join(await location(dirname(item)), basename(item));
  return await inFolder(await linkTarget(path)) === await inFolder(resolve(expected));
}

/** One name per directory entry, however its folder is reached. */
async function directoryEntry(path: string) {
  return join(await physical(dirname(path)), basename(path));
}

/** Whether an installation is still exactly what Equip put there. */
async function untouched(entry: LedgerEntry, canonical: CanonicalState) {
  if (entry.observed || !entry.canonicalPath) return false;
  if (entry.copied) {
    const info = await lstat(entry.path).catch(() => null);
    return !!info?.isDirectory() && !differs((await snapshot(entry.path)).hashes, entry.files);
  }
  if (!await pointsTo(entry.path, entry.canonicalPath)) return false;
  // prepareCanonical has already checked the current store.
  return resolve(entry.canonicalPath) === resolve(canonical.path) ||
    !differs((await snapshot(entry.canonicalPath)).hashes, entry.files);
}

async function createManagedLink(source: string, destination: string) {
  const target = process.platform === "win32"
    ? source
    : relative(await realpath(dirname(destination)), await realpath(source));
  await symlink(target, destination, process.platform === "win32" ? "junction" : "dir");
}

// Windows rename (MoveFileExW) refuses an existing directory destination, and
// managed links there are junctions. Move the old link aside under the
// transaction journal so recovery can restore it; the caller records the
// returned transactionId in the ledger and then removes oldPath (and obsoletePath,
// which recovery also removes once the ledger shows the replacement committed).
// POSIX replaces atomically, journaling only a migration's obsolete old root.
async function promoteManagedLink(
  home: string,
  stage: string,
  destination: string,
  journal: Pick<Journal, "revision" | "skillId" | "expectedFiles" | keyof Obsolete>,
): Promise<{ oldPath?: string; transactionId?: string }> {
  if (process.platform !== "win32" && !journal.obsoletePath) {
    await rename(stage, destination);
    return {};
  }
  const transactionId = randomUUID();
  const oldPath = `${destination}.equip-old-${transactionId}`;
  await saveJsonAtomic(join(home, "transaction.json"), {
    destination,
    stage,
    oldPath,
    hadOld: true,
    transactionId,
    ...journal,
  } satisfies Journal);
  if (process.platform !== "win32") {
    await rename(stage, destination);
    return { transactionId };
  }
  await rename(destination, oldPath);
  try {
    await rename(stage, destination);
  } catch (error) {
    // If this restore also fails, recovery restores oldPath from the journal.
    await rename(oldPath, destination).catch(() => {});
    throw error;
  }
  return { oldPath, transactionId };
}

async function archiveChanged(
  archive: RecoveryArchive | undefined,
  skillId: string,
  current: { files: SkillFile[]; hashes: Record<string, string> },
  path: string,
) {
  if (Object.values(current.hashes).some((hash) => hash.startsWith("symlink:")))
    throw new Error("Local files contain a symbolic link that cannot be archived safely");
  if (!archive)
    throw new Error("Local files require recovery archiving before replacement");
  await archive({ skillId, files: current.files, path });
  if (differs((await snapshot(path)).hashes,current.hashes))
    throw new Error('Local files changed during archival and were preserved');
}

type Obsolete = Pick<Journal, "obsoletePath" | "obsoleteFiles" | "obsoleteSource">;

/**
 * Removes a replaced installation if it is still the one that was recorded,
 * archiving anything edited since. Whatever else is there now belongs to the user.
 */
async function removeObsolete(
  { obsoletePath: path, obsoleteFiles, obsoleteSource, skillId = "" }: Obsolete & Pick<Journal, "skillId">,
  home: string,
  archive?: RecoveryArchive,
) {
  const info = path && await present(path);
  if (!info) return;
  // Journals written before CLI 1.1.17 recorded neither content nor kind.
  if (obsoleteFiles && info.isSymbolicLink() !== !!obsoleteSource) return;
  if (info.isSymbolicLink()) {
    if (obsoleteSource && await linkTarget(path) !== obsoleteSource) return;
    // This link can be the only way to an excluded agent's retained copy.
    if (obsoleteSource?.startsWith(join(await physical(home), "retained") + sep) && (await present(obsoleteSource))?.isDirectory()) {
      const current = await snapshot(obsoleteSource);
      if (differs(current.hashes, obsoleteFiles)) await archiveChanged(archive, skillId, current, obsoleteSource);
    }
  } else if (info.isDirectory()) {
    const current = await snapshot(path);
    // An interrupted removal leaves some of the recorded files, which is not an edit.
    const remaining = Object.fromEntries(Object.entries(obsoleteFiles ?? {})
      .filter(([file]) => file in current.hashes));
    if (differs(current.hashes, remaining)) await archiveChanged(archive, skillId, current, path);
  } else return;
  await rm(path, { recursive: true, force: true });
}

/** An excluded installation that could not be checked, so it may still follow the shared store. */
interface Unchecked { entry: LedgerEntry; error: unknown }

async function prepareCanonical(
  skill: Skill,
  home: string,
  entries: LedgerEntry[],
  replace: boolean,
  unchecked: Unchecked[],
  archive?: RecoveryArchive,
): Promise<CanonicalState> {
  safeName(skill.name);
  const path = join(home, "skills", skill.name);
  const hashes = desiredHashes(skill.files);
  const info = await lstat(path).catch(() => null);
  const following = unchecked.find(({ entry }) => basename(entry.canonicalPath!) === skill.name);
  const refuseWhileFollowed = () => {
    if (following)
      throw new Error(`Not updated: ${following.entry.agent} is excluded from sync on this computer, and its installed copy could not be checked: ${
        following.error instanceof Error ? following.error.message : String(following.error)}`);
  };
  if (info?.isSymbolicLink())
    return {
      path,
      hashes,
      conflict: {
        files: [],
        message: "Canonical skill path is a symbolic link and was preserved",
      },
    };
  if (info) {
    const current = await snapshot(path);
    if (!differs(current.hashes, hashes)) return { path, hashes };
    const baselines = entries
      .filter((entry) => entry.canonicalPath === path || entry.retainedFromCanonical === path || entry.observed)
      .map((entry) => entry.files);
    if (
      (!baselines.length ||
        baselines.every((baseline) => differs(current.hashes, baseline))) &&
      !replace
    )
      return {
        path,
        hashes,
        conflict: {
          files: current.files,
          message: "Canonical skill changed locally and was preserved",
        },
      };
    refuseWhileFollowed();
    const locallyChanged = !baselines.some((baseline) => !differs(current.hashes, baseline));
    if (locallyChanged && (replace || entries.some((entry) => entry.canonicalPath === path && !entry.observed)))
      await archiveChanged(archive, skill.id, current, path);
  } else if (following?.entry.revision !== skill.revision) refuseWhileFollowed();
  const stage = `${path}.equip-stage-${randomUUID()}`;
  const oldPath = `${path}.equip-old-${randomUUID()}`;
  const transactionId = randomUUID();
  await mkdir(stage, { recursive: true });
  await writeFiles(stage, skill.files);
  await saveJsonAtomic(join(home, "transaction.json"), {
    destination: path,
    stage,
    oldPath,
    hadOld: !!info,
    revision: skill.revision,
    transactionId,
    skillId: skill.id,
    expectedFiles: hashes,
  } satisfies Journal);
  if (info) await rename(path, oldPath);
  await mkdir(dirname(path), { recursive: true });
  await rename(stage, path);
  await rm(oldPath, { recursive: true, force: true });
  await rm(join(home, "transaction.json"), { force: true });
  return { path, hashes, transactionId };
}

async function recover(home: string, archive?: RecoveryArchive) {
  const path = join(home, "transaction.json");
  const journal = JSON.parse(
    await readFile(path, "utf8").catch(() => "null"),
  ) as Journal | null;
  if (!journal) return;
  const ledger = await loadLedger(home);
  // Folders can be relinked between passes, so the old path may now lead to an
  // installation that the ledger still lists.
  const finishRemoval = async () => {
    const { obsoletePath } = journal;
    if (!obsoletePath) return;
    const location = await directoryEntry(obsoletePath);
    for (const { path: listed } of Object.values(ledger.installs))
      if (basename(listed) === basename(obsoletePath) && await directoryEntry(listed) === location) return;
    await removeObsolete(journal, home, archive);
  };
  if (journal.joining) {
    // The shared installation is complete either way. Until the agent's own record
    // moves, its old installation stays too.
    await rm(journal.oldPath, { recursive: true, force: true });
    if (ledger.installs[journal.joining]?.path === journal.destination) await finishRemoval();
    await rm(path, { force: true });
    return;
  }
  const committed = Object.values(ledger.installs).some(
    (entry) =>
      (entry.path === journal.destination ||
        entry.canonicalPath === journal.destination) &&
      entry.revision === journal.revision &&
      (!journal.transactionId || entry.transactionId === journal.transactionId),
  );
  if (committed) {
    await rm(journal.oldPath, { recursive: true, force: true });
    await finishRemoval();
  } else if (await present(journal.oldPath)) {
    const destinationInfo = await present(journal.destination);
    if (destinationInfo) {
      if (!journal.expectedFiles || !journal.skillId)
        throw new Error("Interrupted legacy skill update requires manual recovery; destination was preserved");
      const current = await snapshot(journal.destination);
      if (differs(current.hashes, journal.expectedFiles))
        await archiveChanged(archive, journal.skillId, current, journal.destination);
      await rm(journal.destination, { recursive: true, force: true });
    }
    await rename(journal.oldPath, journal.destination);
  } else if (!journal.hadOld) {
    const destinationInfo = await present(journal.destination);
    if (destinationInfo) {
      if (!journal.expectedFiles || !journal.skillId)
        throw new Error("Interrupted legacy skill install requires manual recovery; destination was preserved");
      const current = await snapshot(journal.destination);
      if (differs(current.hashes, journal.expectedFiles))
        await archiveChanged(archive, journal.skillId, current, journal.destination);
      await rm(journal.destination, { recursive: true, force: true });
    }
  }
  await rm(journal.stage, { recursive: true, force: true });
  await rm(path, { force: true });
}

async function install(
  skill: Skill,
  target: AgentTarget,
  previous: LedgerEntry | undefined,
  action: string | undefined,
  home: string,
  canonical: CanonicalState,
  canonicalSnapshots: Snapshots,
  archive?: RecoveryArchive,
  { sharedVerified = false, keepObsolete = false } = {},
): Promise<{
  entry?: LedgerEntry;
  release?: boolean;
  receipt: Receipt;
  oldPath?: string;
} & Obsolete> {
  safeName(skill.name);
  const destination = join(target.path, skill.name);
  const timestamp = new Date().toISOString();
  const base = {
    skillId: skill.id,
    agent: target.id,
    profile: target.profile,
    project: target.project,
    revision: skill.revision,
    path: destination,
    timestamp,
  };
  if (canonical.conflict)
    return {
      ...(action === "import" || action === "preserve"
        ? { release: true }
        : { entry: previous }),
      receipt: {
        ...base,
        revision: previous?.revision ?? "",
        status: "conflicted",
        message:
          action === "import"
            ? "Imported local files and released management"
            : action === "preserve"
              ? "Preserved local files and released management"
              : canonical.conflict.message,
        localFiles: canonical.conflict.files,
      },
    };
  const desired = desiredHashes(skill.files);
  const linkJournal = { revision: skill.revision, skillId: skill.id, expectedFiles: canonical.hashes };
  const obsoletePath =
    previous?.path !== destination ? previous?.path : undefined;
  // What to remove once the replacement is committed; nothing while others use it.
  let obsolete: Obsolete = {};
  if (obsoletePath) {
    const oldCanonicalSnapshot = previous?.canonicalPath
      ? snapshotOnce(canonicalSnapshots, previous.canonicalPath) : undefined;
    const oldInfo = await lstat(obsoletePath).catch(() => null);
    // Read before the checks below, so a link replaced after them is not taken for this one.
    const obsoleteSource = oldInfo?.isSymbolicLink() ? await linkTarget(obsoletePath) : undefined;
    const oldSnapshot = oldInfo?.isSymbolicLink()
      ? previous?.canonicalPath && await pointsTo(obsoletePath, previous.canonicalPath)
        ? await oldCanonicalSnapshot!
        : { files: [], hashes: { ".": "symlink" } }
      : await snapshot(obsoletePath);
    if (oldInfo && !keepObsolete)
      obsolete = { obsoletePath, obsoleteFiles: oldSnapshot.hashes, obsoleteSource };
    // prepareCanonical has already checked this folder and updated it, so a new
    // revision there is not a local edit.
    const oldCanonicalChanged = previous?.canonicalPath
      ? differs((await oldCanonicalSnapshot!).hashes, previous.files) &&
        (resolve(previous.canonicalPath) !== resolve(canonical.path) ||
          differs((await oldCanonicalSnapshot!).hashes, desired))
      : false;
    const oldChanged = previous?.canonicalPath
      ? previous.copied
        ? differs(oldSnapshot.hashes, previous.files)
        : !(await pointsTo(obsoletePath, previous.canonicalPath)) || oldCanonicalChanged
      : oldInfo?.isSymbolicLink() || differs(oldSnapshot.hashes, previous?.files);
    const destinationInfo = await lstat(destination).catch(() => null);
    const destinationSnapshot = destinationInfo?.isSymbolicLink()
      ? { files: [], hashes: { ".": "symlink" } }
      : await snapshot(destination);
    if (previous?.canonicalPath && !previous.copied && oldInfo?.isSymbolicLink() &&
        destinationInfo?.isSymbolicLink() &&
        await pointsTo(obsoletePath, previous.canonicalPath)) {
      const [oldTarget, destinationTarget, previousCanonicalTarget, canonicalTarget] =
        await Promise.all([
          realpath(obsoletePath).catch(() => undefined),
          realpath(destination).catch(() => undefined),
          realpath(previous.canonicalPath).catch(() => undefined),
          realpath(canonical.path).catch(() => undefined),
        ]);
      if (oldTarget && oldTarget === destinationTarget &&
          oldTarget === previousCanonicalTarget && oldTarget === canonicalTarget &&
          !differs((await snapshotOnce(canonicalSnapshots, canonical.path)).hashes, desired)) {
        const [oldParent, destinationParent] = await Promise.all([
          realpath(dirname(obsoletePath)).catch(() => undefined),
          realpath(dirname(destination)).catch(() => undefined),
        ]);
        const sameDirectoryEntry = !!oldParent && oldParent === destinationParent &&
          basename(obsoletePath) === basename(destination);
        const stage = `${destination}.equip-stage-${randomUUID()}`;
        await createManagedLink(canonical.path, stage);
        let replaced: Awaited<ReturnType<typeof promoteManagedLink>>;
        try {
          const [stillOld, stillDestination] = await Promise.all([
            realpath(obsoletePath).catch(() => undefined),
            realpath(destination).catch(() => undefined),
          ]);
          if (stillOld !== oldTarget || stillDestination !== destinationTarget ||
              !await pointsTo(obsoletePath, previous.canonicalPath))
            throw new Error("Managed skill alias changed during synchronization and was preserved");
          replaced = await promoteManagedLink(home, stage, destination,
            sameDirectoryEntry ? linkJournal : { ...linkJournal, ...obsolete });
        } catch (error) {
          await rm(stage, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
        return {
          entry: {
            ...previous,
            path: destination,
            revision: skill.revision,
            files: canonical.hashes,
            canonicalPath: canonical.path,
            retainedFromCanonical: undefined,
            transactionId: replaced.transactionId ?? canonical.transactionId ?? previous.transactionId,
          },
          oldPath: replaced.oldPath,
          ...(sameDirectoryEntry ? {} : obsolete),
          receipt: { ...base, status: "synchronized" },
        };
      }
    }
    if (oldChanged || destinationInfo) {
      // An edited old folder is what needs review when the new one holds Equip's own installation.
      const occupied = !!destinationInfo &&
        !(oldChanged && (sharedVerified || await pointsTo(destination, canonical.path)));
      const conflictPath = occupied ? destination : obsoletePath;
      const localFiles = occupied
        ? destinationSnapshot.files
        : oldSnapshot.files;
      if (action === "import" || action === "preserve")
        return {
          release: true,
          receipt: {
            ...base,
            path: conflictPath,
            revision: previous?.revision ?? "",
            status: "conflicted",
            message:
              action === "import"
                ? "Imported local files and released management"
                : "Preserved local files and released management",
            localFiles,
          },
        };
      if (
        action !== "replace" ||
        (oldInfo?.isSymbolicLink() && !previous?.canonicalPath) ||
        destinationInfo?.isSymbolicLink()
      )
        return {
          entry: previous,
          receipt: {
            ...base,
            path: conflictPath,
            revision: previous?.revision ?? "",
            status: "conflicted",
            message: occupied
              ? "New skill name is already occupied and was preserved"
              : "Managed skill cannot be renamed because its existing directory changed",
            localFiles,
          },
        };
      if (oldChanged) {
        const archivedPath = previous?.canonicalPath && await pointsTo(obsoletePath, previous.canonicalPath)
          ? previous.canonicalPath : obsoletePath;
        await archiveChanged(archive, skill.id, await snapshot(archivedPath), archivedPath);
      }
    }
  }
  const rootInfo = await lstat(destination).catch(() => null);
  let migratingObserved = false;
  let replacingChangedPointer = false;
  if (previous?.observed) {
    const pointer = await realpath(destination).catch(() => undefined);
    // Another agent can share the same physical skill root. If this pass
    // already redirected that root, adopt its verified Equip link too.
    if (pointer && pointer !== previous.canonicalPath && await pointsTo(destination, canonical.path) &&
        !differs((await snapshot(pointer)).hashes, desired)) {
      const { observed: _observed, ...managed } = previous;
      return { entry: { ...managed, canonicalPath: canonical.path, revision: skill.revision, files: desired }, receipt: { ...base, status: "synchronized" } };
    }
    if (!pointer || pointer !== previous.canonicalPath) {
      if (action !== "replace")
        return {
          entry: previous,
          receipt: {
            ...base,
            revision: previous.revision,
            status: "conflicted",
            managed: false,
            message: "Observed installation pointer changed and was preserved",
            localFiles: [],
          },
        };
      replacingChangedPointer = true;
    }
    if (!replacingChangedPointer) {
      const current = await snapshot(pointer!);
      const matchesDesired = !differs(current.hashes, desired);
      const matchesBaseline = !differs(current.hashes, previous.files);
      if (matchesDesired) migratingObserved = true;
      if (action === "import" || action === "preserve")
        return {
          release: true,
          receipt: {
            ...base,
            revision: previous.revision,
            status: "conflicted",
            managed: false,
            message:
              action === "import"
                ? "Imported local files and released observation"
                : "Preserved local files and released observation",
            localFiles: current.files,
          },
        };
      if (!matchesDesired && !matchesBaseline && action !== "replace")
        return {
          entry: previous,
          receipt: {
            ...base,
            revision: previous.revision,
            status: "conflicted",
            managed: false,
            message: "Observed installation changed locally and was preserved",
            localFiles: current.files,
          },
        };
      if (!matchesDesired) {
        await archiveChanged(archive, skill.id, current, pointer!);
      }
      // Replace only the installation, never the repository or external source
      // behind a preexisting link. The original files remain in place.
      migratingObserved = true;
    }
  }
  if (!migratingObserved && !replacingChangedPointer && previous?.canonicalPath && previous.path === destination) {
    let replaced: Awaited<ReturnType<typeof promoteManagedLink>> | undefined;
    let intact = previous.copied
      ? !!rootInfo && !rootInfo.isSymbolicLink() &&
        !differs((await snapshot(destination)).hashes, previous.files)
      : await pointsTo(destination, previous.canonicalPath);
    if (!intact && !previous.copied && rootInfo?.isSymbolicLink()) {
      const [destinationTarget, previousCanonicalTarget] = await Promise.all([
        realpath(destination).catch(() => undefined),
        realpath(previous.canonicalPath).catch(() => undefined),
      ]);
      if (destinationTarget && destinationTarget === previousCanonicalTarget &&
          !differs((await snapshotOnce(canonicalSnapshots, previous.canonicalPath)).hashes, desired)) {
        const stage = `${destination}.equip-stage-${randomUUID()}`;
        await createManagedLink(canonical.path, stage);
        try {
          if (await realpath(destination).catch(() => undefined) !== previousCanonicalTarget)
            throw new Error("Managed skill link changed during synchronization and was preserved");
          replaced = await promoteManagedLink(home, stage, destination, linkJournal);
        } catch (error) {
          await rm(stage, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
        intact = true;
      }
    }
    if (!intact) {
      if (action !== "replace")
        return {
          entry: previous,
          receipt: {
            ...base,
            revision: previous.revision,
            status: "conflicted",
            message: "Managed skill link changed and was preserved",
            localFiles: rootInfo?.isSymbolicLink()
              ? []
              : (await snapshot(destination)).files,
          },
        };
      replacingChangedPointer = true;
    }
    if (!replacingChangedPointer) {
      if (previous.copied) {
        const transactionId = randomUUID();
        const stage = `${destination}.equip-stage-${transactionId}`;
        const oldPath = `${destination}.equip-old-${transactionId}`;
        await cp(canonical.path, stage, {
          recursive: true,
          preserveTimestamps: true,
        });
        await saveJsonAtomic(join(home, "transaction.json"), {
          destination,
          stage,
          oldPath,
          hadOld: true,
          revision: skill.revision,
          transactionId,
          skillId: skill.id,
          expectedFiles: canonical.hashes,
        } satisfies Journal);
        await rename(destination, oldPath);
        await rename(stage, destination);
        return {
          entry: {
            ...previous,
            revision: skill.revision,
            files: canonical.hashes,
            canonicalPath: canonical.path,
            retainedFromCanonical: undefined,
            transactionId,
          },
          oldPath,
          receipt: { ...base, status: "synchronized" },
        };
      }
      // A normalized link above already points at the current canonical store.
      if (!replaced && resolve(previous.canonicalPath) !== resolve(canonical.path)) {
        const stage = `${destination}.equip-stage-${randomUUID()}`;
        await createManagedLink(canonical.path, stage);
        try {
          replaced = await promoteManagedLink(home, stage, destination, linkJournal);
        } catch (error) {
          await rm(stage, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
      }
      return {
        entry: {
          ...previous,
          revision: skill.revision,
          files: canonical.hashes,
          canonicalPath: canonical.path,
          retainedFromCanonical: undefined,
          transactionId: replaced?.transactionId ?? canonical.transactionId ?? previous.transactionId,
        },
        oldPath: replaced?.oldPath,
        receipt: { ...base, status: "synchronized" },
      };
    }
  }
  // Exact preexisting installs can safely converge on the canonical store.
  // Replacing a link moves only the link itself, never its external target.
  let linkedLocalFiles: SkillFile[] | undefined;
  let replacingUnownedLink = false;
  let matchingPreexisting = false;
  if (rootInfo && !previous) {
    const existing = await snapshot(await realpath(destination));
    linkedLocalFiles = existing.files;
    matchingPreexisting = !differs(existing.hashes, desired);
  }
  if (rootInfo?.isSymbolicLink() && !migratingObserved && !matchingPreexisting) {
    linkedLocalFiles ??= (await snapshot(await realpath(destination))).files;
    if (action === "import" || action === "preserve")
      return {
        release: true,
        receipt: {
          ...base,
          revision: previous?.revision ?? "",
          status: "conflicted",
          managed: false,
          message:
            action === "import"
              ? "Imported linked local files and released management"
              : "Preserved local skill link and released management",
          localFiles: linkedLocalFiles ?? [],
        },
      };
    if (action !== "replace")
      return {
        entry: previous,
        receipt: {
          ...base,
          revision: previous?.revision ?? "",
          status: "conflicted",
          managed: false,
          message:
            "Existing skill link has no Equip baseline; choose preserve, import, or replace",
          localFiles: linkedLocalFiles ?? [],
        },
      };
    await archiveChanged(archive, skill.id, {
      files: linkedLocalFiles ?? [],
      hashes: (await snapshot(await realpath(destination))).hashes,
    }, destination);
    replacingUnownedLink = true;
  }
  const current = await snapshot(destination);
  const conflict = !migratingObserved && !replacingUnownedLink &&
    !matchingPreexisting && differs(
    current.hashes,
    obsoletePath ? undefined : previous?.files,
  );
  if (
    !conflict && !migratingObserved &&
    previous?.canonicalPath &&
    previous?.path === destination &&
    previous.revision === skill.revision &&
    !differs(desired, previous.files)
  )
    return { entry: previous, receipt: { ...base, status: "synchronized" } };
  if (conflict && action === "import")
    return {
      release: true,
      receipt: {
        ...base,
        revision: previous?.revision ?? "",
        status: "conflicted",
        message: "Imported local files and preserved destination",
        localFiles: current.files,
      },
    };
  if (conflict && action !== "replace")
    return {
      release: action === "preserve",
      entry: action === "preserve" ? undefined : previous,
      receipt: {
        ...base,
        revision: previous?.revision ?? "",
        status: "conflicted",
        message:
          action === "preserve"
            ? "Preserved local files"
            : "Local directory differs; choose preserve, import, or replace",
        localFiles: current.files,
      },
    };
  if (conflict) {
    await archiveChanged(archive, skill.id, current, destination);
  }
  await mkdir(dirname(destination), { recursive: true });
  const transactionId = randomUUID();
  const stage = `${destination}.equip-stage-${transactionId}`;
  const oldPath = `${destination}.equip-old-${transactionId}`;
  let copied = false;
  let fallbackMessage: string | undefined;
  try {
    await createManagedLink(canonical.path, stage);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !["EPERM", "EACCES", "ENOTSUP", "EINVAL"].includes(code))
      throw error;
    copied = true;
    await cp(canonical.path, stage, {
      recursive: true,
      preserveTimestamps: true,
    });
    fallbackMessage = `Installed a managed copy because this platform refused a directory link (${code})`;
  }
  await saveJsonAtomic(join(home, "transaction.json"), {
    destination,
    stage,
    oldPath,
    hadOld: !!rootInfo,
    revision: skill.revision,
    ...obsolete,
    transactionId,
    skillId: skill.id,
    expectedFiles: canonical.hashes,
  } satisfies Journal);
  try {
    if (rootInfo) await rename(destination, oldPath);
    await rename(stage, destination);
  } catch (error) {
    if (await lstat(oldPath).catch(() => null)) {
      await rm(destination, { recursive: true, force: true });
      await rename(oldPath, destination);
    }
    throw error;
  }
  const entry: LedgerEntry = {
    skillId: skill.id,
    agent: target.id,
    profile: target.profile,
    project: target.project,
    revision: skill.revision,
    files: canonical.hashes,
    path: destination,
    canonicalPath: canonical.path,
    transactionId,
    ...(copied ? { copied: true as const } : {}),
    ...(skill.localOrigin?.deviceId === target.deviceId && skill.localOrigin?.path === await realpath(canonical.path)
      ? { localOwned: true as const } : {}),
  };
  return {
    entry,
    oldPath,
    ...obsolete,
    receipt: { ...base, status: "synchronized", ...(fallbackMessage ? { message: fallbackMessage } : {}) },
  };
}

// One journal file records an interrupted replacement. Until it is recovered,
// change nothing (a new journal would overwrite it) and fail every installation
// and pending removal, so callers such as disconnect never treat the pass as done.
async function unrecoveredReceipts(
  desired: DesiredState,
  targets: AgentTarget[],
  home: string,
  error: unknown,
): Promise<Receipt[]> {
  const journalPath = join(home, "transaction.json");
  const journal = await readFile(journalPath, "utf8")
    .then((text) => JSON.parse(text) as Journal).catch(() => undefined);
  const path = journal?.destination ?? journalPath;
  const message = `A previous replacement at ${path} could not be recovered: ${
    error instanceof Error ? error.message : String(error)}; Equip will retry on the next sync.`;
  const ledger = await loadLedger(home).catch((): Ledger => ({ generation: 0, installs: {} }));
  const timestamp = new Date().toISOString();
  const receipts: Receipt[] = [];
  const keys = new Set<string>();
  for (const target of targets) {
    if (excludedDestination(desired, target)) continue;
    for (const skill of desired.skills.filter((s) => s.enabled && enabledFor(s, target))) {
      const key = keyFor(skill, target);
      keys.add(key);
      receipts.push({ skillId: skill.id, agent: target.id, profile: target.profile,
        project: target.project, revision: ledger.installs[key]?.revision ?? "", status: "failed",
        message, path: ledger.installs[key]?.path ?? join(target.path, skill.name), timestamp });
    }
  }
  for (const [key, entry] of Object.entries(ledger.installs))
    if (!keys.has(key) && !excludedDestination(desired, entry))
      receipts.push({ skillId: entry.skillId, agent: entry.agent, profile: entry.profile,
        project: entry.project, revision: entry.revision, status: "failed", message, path: entry.path, timestamp });
  if (!receipts.length)
    receipts.push({ skillId: journal?.skillId ?? "", agent: "", revision: journal?.revision ?? "",
      status: "failed", message, path, timestamp });
  return receipts;
}

export async function synchronize(
  desired: DesiredState,
  targets: AgentTarget[],
  home: string,
  archive?: RecoveryArchive,
): Promise<Receipt[]> {
  await mkdir(home, { recursive: true });
  const release = acquireLock(join(home, "sync.lock.sqlite"), "A synchronization is already running");
  try {
    try {
      await recover(home, archive);
    } catch (error) {
      return await unrecoveredReceipts(desired, targets, home, error);
    }
    const ledger = await loadLedger(home);
    const next: Ledger = {
      generation: ledger.generation,
      installs: { ...ledger.installs },
    };
    // Retained destinations share one immutable snapshot for each old revision.
    const unchecked: Unchecked[] = [];
    for (const [key, entry] of Object.entries(ledger.installs)) {
      if (!excludedDestination(desired, entry) || !entry.canonicalPath || entry.copied || entry.retainedFromCanonical) continue;
      const transactionId = randomUUID();
      const stage = `${entry.path}.equip-retained-${transactionId}`;
      let retained: string;
      try {
        if (!await (entry.observed ? pointsTo : leadsTo)(entry.path, entry.canonicalPath)) continue;
        if (!await present(entry.canonicalPath)) throw new Error("its stored files are missing");
        const current = await snapshot(entry.canonicalPath);
        retained = join(home,"retained","skills",entry.skillId,portableFilesRevision(current.files));
        // Another agent's retained copy can hold that agent's own edits.
        if (await present(retained) && differs((await snapshot(retained)).hashes,current.hashes)) retained += `.${randomUUID()}`;
        if (!await present(retained)) {
          const retainedStage = `${retained}.equip-stage-${randomUUID()}`;
          await mkdir(dirname(retained),{recursive:true});
          try {
            await cp(entry.canonicalPath,retainedStage,{recursive:true,preserveTimestamps:true});
            if (differs((await snapshot(retainedStage)).hashes,current.hashes) ||
                differs((await snapshot(entry.canonicalPath)).hashes,current.hashes))
              throw new Error("Local files changed while excluding this destination; they were preserved");
            await rename(retainedStage,retained);
          } finally { await rm(retainedStage,{recursive:true,force:true}); }
        }
        await createManagedLink(retained,stage);
      } catch (error) {
        // Only this skill waits; the others in the pass go on.
        await rm(stage,{recursive:true,force:true}).catch(() => {});
        // An observed installation usually has its own source, but older versions could record the store.
        const folder = dirname(resolve(entry.canonicalPath)), stores = join(home, "skills");
        if (!entry.observed || folder === resolve(stores) || folder === await physical(stores)) unchecked.push({ entry, error });
        continue;
      }
      if (process.platform === "win32") {
        const old = `${entry.path}.equip-old-${transactionId}`;
        await saveJsonAtomic(join(home,"transaction.json"),{destination:entry.path,stage,oldPath:old,hadOld:true,
          revision:entry.revision,transactionId,skillId:entry.skillId,expectedFiles:entry.files} satisfies Journal);
        await rename(entry.path,old);await rename(stage,entry.path);
      } else await rename(stage,entry.path);
      // Agents in the same folder share this installation, so their records move with it.
      const location = await directoryEntry(entry.path);
      for (const [otherKey,other] of Object.entries(ledger.installs)) {
        if (otherKey !== key && (other.skillId !== entry.skillId || await directoryEntry(other.path) !== location || other.canonicalPath !== entry.canonicalPath ||
            other.copied || other.observed)) continue;
        ledger.installs[otherKey] = {...other,canonicalPath:retained,retainedFromCanonical:entry.canonicalPath,transactionId,copied:undefined};
        next.installs[otherKey] = ledger.installs[otherKey];
      }
      await saveJsonAtomic(join(home,"ledger.json"),next);
      if (process.platform === "win32") await recover(home,archive);
    }
    const receipts: Receipt[] = [];
    // Set when an interrupted replacement could not be recovered: its journal is
    // the only record of the moved-aside files, so nothing else may change this pass.
    let halted: Error | undefined;
    const haltedMessage = () =>
      `Skills were not changed because an interrupted replacement could not be recovered: ${halted!.message}`;
    // Old canonical folders left behind by a rename, with the content each
    // installation last verified there.
    const renamedCanonicals = new Map<string, Record<string, string>[]>();
    const canonicals = new Map<string, Promise<CanonicalState>>();
    const canonicalSnapshots: Snapshots = new Map();
    // An agent leaving a folder must not take the installation of one that stays,
    // whichever path that agent reaches it by.
    const usedByAnother = async (path: string, key: string, skill: Skill) => {
      const users = [
        ...targets.filter(target => keyFor(skill, target) !== key && enabledFor(skill, target))
          .map(target => join(target.path, skill.name)),
        ...Object.values(next.installs).filter(entry => entry.skillId === skill.id && excludedDestination(desired, entry))
          .map(entry => entry.path),
      ].filter(user => basename(user) === basename(path));
      const location = await directoryEntry(path);
      for (const user of new Set(users)) if (await directoryEntry(user) === location) return true;
      return false;
    };
    // Edited folders already archived in this pass, with the content that was archived.
    const archivedSources = new Map<string, Record<string, string>>();
    const excludedLocations = new Map<string, LedgerEntry>();
    for (const entry of Object.values(ledger.installs))
      if (excludedDestination(desired, entry)) excludedLocations.set(await directoryEntry(entry.path), entry);
    for (const target of targets) {
      if (excludedDestination(desired, target)) continue;
      for (const skill of desired.skills.filter(
        (s) => s.enabled && enabledFor(s, target),
      )) {
        const destination = join(target.path, skill.name);
        const key = keyFor(skill, target);
        const retained = excludedLocations.size
          ? excludedLocations.get(await directoryEntry(destination)) : undefined;
        if (retained) {
          receipts.push({ skillId: skill.id, agent: target.id, profile: target.profile,
            project: target.project, revision: ledger.installs[key]?.revision ?? "", status: "failed",
            message: `Not updated: this folder is shared with ${retained.agent}, which is excluded from sync on this computer. Include ${retained.agent}, or exclude ${target.id} too.`,
            path: destination, timestamp: new Date().toISOString() });
          continue;
        }
        if (halted) {
          receipts.push({ skillId: skill.id, agent: target.id, profile: target.profile,
            project: target.project, revision: ledger.installs[key]?.revision ?? "", status: "failed",
            message: haltedMessage(), path: ledger.installs[key]?.path, timestamp: new Date().toISOString() });
          continue;
        }
        try {
          let canonical = canonicals.get(skill.id);
          if (!canonical) {
            canonical = prepareCanonical(
              skill,
              home,
              Object.values(ledger.installs).filter(
                (entry) => entry.skillId === skill.id,
              ),
              Object.entries(desired.resolutions).some(
                ([key, action]) => key.startsWith(`${skill.id}:`) && action === "replace",
              ),
              unchecked,
              archive,
            );
            canonicals.set(skill.id, canonical);
          }
          // Nothing below may fail, and end the pass, while the store is still being written.
          await canonical;
          // Prefer a sibling already updated in this pass to one still waiting its turn.
          const sibling = (current: boolean) => Object.entries(next.installs).find(([otherKey, entry]) => otherKey !== key &&
            entry.skillId === skill.id && entry.path === destination && entry.canonicalPath && !entry.observed &&
            (!current || entry.revision === skill.revision && !entry.retainedFromCanonical))?.[1];
          const shared = sibling(true) ?? sibling(false);
          const recorded = ledger.installs[key];
          // A copy whose folder is now reached by another path is still the same copy.
          const previous = recorded?.copied && recorded.path !== destination &&
            await directoryEntry(recorded.path) === await directoryEntry(destination)
            ? { ...recorded, path: destination } : recorded;
          // Agents whose separate folders became one shared folder, or that share one
          // copied or formerly excluded installation: once a sibling's installation is
          // verified there, the others adopt it and give up only their own unedited one.
          const action = desired.resolutions[key] ?? desired.resolutions[`${skill.id}:${target.id}`];
          const sharedVerified = !!shared && shared.revision === skill.revision &&
            !(await canonical).conflict && await untouched(shared, await canonical);
          let joins = sharedVerified && !!previous &&
            (previous.path !== destination || !!previous.copied || !!previous.retainedFromCanonical) &&
            (previous.path === destination || await untouched(previous, await canonical));
          const keepObsolete = !!previous && previous.path !== destination && await usedByAnother(previous.path, key, skill);
          let supersededFiles = previous?.files, supersededLink = !previous?.copied;
          // Replacing an edited folder archives it, then adopts the shared installation.
          if (sharedVerified && !joins && previous && !previous.observed && previous.path !== destination && action === "replace") {
            const linked = !!previous.canonicalPath && await pointsTo(previous.path, previous.canonicalPath);
            const editedPath = linked ? previous.canonicalPath!
              : (await lstat(previous.path).catch(() => null))?.isDirectory() ? previous.path : undefined;
            if (editedPath) {
              const edited = await snapshot(editedPath);
              if (!keepObsolete) {
                await archiveChanged(archive, skill.id, edited, editedPath);
                archivedSources.set(editedPath, edited.hashes);
              }
              supersededFiles = edited.hashes;
              supersededLink = linked;
              joins = true;
            }
          }
          const superseded = joins && previous.path !== destination &&
            await directoryEntry(previous.path) !== await directoryEntry(destination) ? previous.path : undefined;
          const supersededSource = superseded && supersededLink ? await physical(previous!.canonicalPath!) : undefined;
          // Agents can share one skill root. When a sibling already owns the
          // renamed folder and this agent's old folder is gone (the sibling
          // moved it), adopt the sibling's installation instead of reporting
          // the new name as occupied.
          const siblingRenamed = !!shared && !!previous && !previous.observed && previous.path !== destination &&
            !(await present(previous.path));
          // Re-enabling an agent moves its link off its retained copy, so an edit there is archived first.
          if (previous?.canonicalPath && previous.retainedFromCanonical && previous.path === destination &&
              await pointsTo(destination, previous.canonicalPath)) {
            const kept = await snapshot(previous.canonicalPath);
            if (differs(kept.hashes, previous.files)) {
              await archiveChanged(archive, skill.id, kept, previous.canonicalPath);
              archivedSources.set(previous.canonicalPath, kept.hashes);
            }
          }
          const sharedPrevious = shared && (!previous || joins || siblingRenamed || previous.observed && previous.canonicalPath === shared.canonicalPath)
            ? { ...shared, agent: target.id, profile: target.profile, project: target.project }
            : previous;
          const result = await install(
            skill,
            target,
            sharedPrevious,
            action,
            home,
            await canonical,
            canonicalSnapshots,
            archive,
            { sharedVerified, keepObsolete },
          );
          if (result.release) {
            delete next.installs[key];
            await saveJsonAtomic(join(home, "ledger.json"), next);
          } else if (result.entry) {
            const synchronized = result.receipt.status === "synchronized";
            // An adoption that conflicts must not replace this agent's own record.
            const entry = (joins || siblingRenamed) && !synchronized ? previous! : result.entry;
            const changed = JSON.stringify(next.installs[key]) !== JSON.stringify(entry);
            next.installs[key] = entry;
            // A completed rename leaves the old canonical folder behind. Only
            // folders Equip created in its own store qualify: an observed or
            // locally owned canonical path can be the user's source checkout.
            if (synchronized && previous?.canonicalPath && !previous.observed && !previous.localOwned &&
              dirname(resolve(previous.canonicalPath)) === resolve(home, "skills") &&
              resolve(previous.canonicalPath) !== resolve(entry.canonicalPath ?? previous.canonicalPath))
              renamedCanonicals.set(previous.canonicalPath,
                [...(renamedCanonicals.get(previous.canonicalPath) ?? []), previous.files]);
            const joined = !!superseded && synchronized && !keepObsolete;
            const obsolete: Obsolete & { skillId: string } = joined
              ? { obsoletePath: superseded, obsoleteFiles: supersededFiles, obsoleteSource: supersededSource, skillId: skill.id }
              : { obsoletePath: result.obsoletePath, obsoleteFiles: result.obsoleteFiles, obsoleteSource: result.obsoleteSource, skillId: skill.id };
            // Journaled first, so that a pass stopped right after the ledger is saved
            // still removes the old installation.
            if (joined)
              await saveJsonAtomic(join(home, "transaction.json"), {
                destination, stage: `${destination}.equip-stage-${randomUUID()}`,
                oldPath: result.oldPath ?? `${destination}.equip-old-${randomUUID()}`, hadOld: true,
                revision: entry.revision, joining: key, ...obsolete,
              } satisfies Journal);
            // A receipt is needed on each pass, but an unchanged installation
            // does not need another full ledger write for every agent.
            if (changed) await saveJsonAtomic(join(home, "ledger.json"), next);
            if (result.oldPath)
              await rm(result.oldPath, { recursive: true, force: true }).catch(
                () => {},
              );
            let obsoleteRemoved = true;
            if (obsolete.obsoletePath)
              await removeObsolete(obsolete, home, archive).catch(() => { obsoleteRemoved = false; });
            // A stranded old root stays journaled until recovery removes it.
            if (!obsoleteRemoved)
              await recover(home, archive).catch((error) => {
                halted = error;
                if (joined) result.receipt = { ...result.receipt, status: "failed", message: haltedMessage() };
              });
            else if (result.oldPath || obsolete.obsoletePath)
              await rm(join(home, "transaction.json"), { force: true }).catch(
                () => {},
              );
          }
          receipts.push(result.receipt);
        } catch (error) {
          if (ledger.installs[key]) next.installs[key] = ledger.installs[key];
          else delete next.installs[key];
          await recover(home, archive).catch((recoveryError) => { halted = recoveryError; });
          receipts.push({
            skillId: skill.id,
            agent: target.id,
            profile: target.profile,
            project: target.project,
            revision: ledger.installs[key]?.revision ?? "",
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
            path: ledger.installs[key]?.path,
            timestamp: new Date().toISOString(),
          });
        }
      }
    }
    if (!halted) await recover(home, archive);
    const wanted = new Set(
      targets.flatMap((t) =>
        desired.skills
          .filter((s) => s.enabled && enabledFor(s, t))
          .map((s) => keyFor(s, t)),
      ),
    );
    const removalCanonicalSnapshots: Snapshots = new Map();
    const protectedCanonicals = new Set<string>();
    // Folders whose last installation was removed, with the content that is safe to delete.
    const canonicalGcCandidates = new Map<string, { skillId: string; known: Record<string, string>[] }>();
    for (const [key, old] of Object.entries(ledger.installs))
      if (!wanted.has(key)) {
        if (excludedDestination(desired, old)) continue;
        if (halted) {
          receipts.push({ skillId: old.skillId, agent: old.agent, profile: old.profile,
            project: old.project, revision: old.revision, status: "failed",
            message: haltedMessage(), path: old.path, timestamp: new Date().toISOString() });
          continue;
        }
        // Several upstream agents can intentionally use the same directory, or reach
        // it through a link. Release this destination rule without deleting another
        // agent's link.
        const location = await directoryEntry(old.path);
        let sharedInstallation = false;
        for (const [otherKey, entry] of Object.entries(next.installs))
          if (otherKey !== key && (wanted.has(otherKey) || excludedDestination(desired, entry)) && basename(entry.path) === basename(old.path) &&
              await directoryEntry(entry.path) === location) { sharedInstallation = true; break; }
        if (sharedInstallation) {
          delete next.installs[key];
          receipts.push({ skillId: old.skillId, agent: old.agent, profile: old.profile,
            project: old.project, revision: old.revision, status: "synchronized",
            path: old.path, timestamp: new Date().toISOString(),
            message: "Released this destination; another selected agent shares the installation" });
          continue;
        }
        if (old.localOwned && old.canonicalPath) protectedCanonicals.add(old.canonicalPath);
        if (old.observed) {
          if (old.canonicalPath) protectedCanonicals.add(old.canonicalPath);
          delete next.installs[key];
          receipts.push({
            skillId: old.skillId,
            agent: old.agent,
            profile: old.profile,
            project: old.project,
            revision: old.revision,
            status: "synchronized",
            managed: false,
            message: "Released observation; preexisting installation retained",
            path: old.path,
            timestamp: new Date().toISOString(),
          });
          continue;
        }
        // Stopping the pass here would forget the stores of the skills already removed in it.
        const failed = (error: unknown) => {
          if (old.canonicalPath) protectedCanonicals.add(old.canonicalPath);
          receipts.push({ skillId: old.skillId, agent: old.agent, profile: old.profile,
            project: old.project, revision: old.revision, status: "failed",
            message: error instanceof Error ? error.message : String(error),
            path: old.path, timestamp: new Date().toISOString() });
        };
        let oldInfo: Awaited<ReturnType<typeof lstat>>, managedLink: boolean, current: Awaited<ReturnType<typeof snapshot>>;
        try {
          const info = await present(old.path);
          if (!info) {
            delete next.installs[key];
            receipts.push({ skillId: old.skillId, agent: old.agent,
              profile: old.profile, project: old.project, revision: old.revision,
              status: "synchronized", message: "Released missing installation",
              path: old.path, timestamp: new Date().toISOString() });
            continue;
          }
          oldInfo = info;
          managedLink = !!old.canonicalPath && !old.copied &&
            await pointsTo(old.path, old.canonicalPath);
          current = oldInfo.isSymbolicLink()
            ? { files: [], hashes: { ".": "symlink" } }
            : await snapshot(old.path);
          if (managedLink && old.canonicalPath)
            current = await snapshotOnce(removalCanonicalSnapshots, old.canonicalPath);
        } catch (error) { failed(error); continue; }
        // Another agent's update may have moved the store past this entry's revision.
        const store = await canonicals.get(old.skillId)?.catch(() => undefined);
        const updated = !!store && !store.conflict && !!old.canonicalPath &&
          resolve(old.canonicalPath) === resolve(store.path) && !differs(current.hashes, store.hashes);
        const changed = old.canonicalPath
          ? old.copied
            ? differs(current.hashes, old.files)
            : !managedLink || !updated && differs(current.hashes, old.files)
          : oldInfo.isSymbolicLink() || differs(current.hashes, old.files);
        const action =
          desired.resolutions[key] ??
          desired.resolutions[`${old.skillId}:${old.agent}`];
        if (!changed || action === "replace") {
          if (changed) {
            const archivedPath = managedLink && old.canonicalPath ? old.canonicalPath : old.path;
            try { await archiveChanged(archive, old.skillId, current, archivedPath); }
            catch (error) {
              if (old.canonicalPath) protectedCanonicals.add(old.canonicalPath);
              receipts.push({
                skillId: old.skillId,
                agent: old.agent,
                profile: old.profile,
                project: old.project,
                revision: old.revision,
                status: "failed",
                message: error instanceof Error ? error.message : String(error),
                path: old.path,
                timestamp: new Date().toISOString(),
                localFiles: current.files,
              });
              continue;
            }
          }
          try { await rm(old.path, { recursive: true, force: true }); }
          catch (error) { failed(error); continue; }
          if (old.canonicalPath)
            canonicalGcCandidates.set(old.canonicalPath, { skillId: old.skillId, known: [
              ...(canonicalGcCandidates.get(old.canonicalPath)?.known ?? []),
              managedLink ? current.hashes : old.files,
              ...(store && !store.conflict ? [store.hashes] : []),
            ] });
          delete next.installs[key];
          receipts.push({
            skillId: old.skillId,
            agent: old.agent,
            profile: old.profile,
            project: old.project,
            revision: old.revision,
            status: "synchronized",
            message: changed
              ? "Archived and removed local files"
              : "Removed managed skill",
            path: old.path,
            timestamp: new Date().toISOString(),
          });
        } else if (action === "preserve" || action === "import") {
          if (old.canonicalPath) protectedCanonicals.add(old.canonicalPath);
          delete next.installs[key];
          receipts.push({
            skillId: old.skillId,
            agent: old.agent,
            profile: old.profile,
            project: old.project,
            revision: old.revision,
            status: "conflicted",
            message:
              action === "import"
                ? "Imported local files and released management"
                : "Preserved local files and released management",
            path: old.path,
            timestamp: new Date().toISOString(),
            localFiles: current.files,
          });
        } else {
          if (old.canonicalPath) protectedCanonicals.add(old.canonicalPath);
          receipts.push({
            skillId: old.skillId,
            agent: old.agent,
            profile: old.profile,
            project: old.project,
            revision: old.revision,
            status: "conflicted",
            message:
              "Managed skill was not removed because local files changed",
            path: old.path,
            timestamp: new Date().toISOString(),
            localFiles: current.files,
          });
        }
      }
    if (halted) return receipts;
    next.generation = desired.generation;
    await saveJsonAtomic(join(home, "ledger.json"), next);
    // Different spellings can refer to the same store (e.g. /var and
    // /private/var on macOS). Protect the physical source of observed links,
    // and keep a folder whenever a recorded path that no longer resolves could mean it.
    const used = new Set<string>(), unlocated = new Set<string>();
    for (const path of new Set([...protectedCanonicals, ...Object.values(next.installs).map((entry) => entry.canonicalPath)])) {
      if (!path) continue;
      const source = await realpath(path).catch(() => undefined);
      used.add(source ?? resolve(path));
      if (!source) unlocated.add(basename(path));
    }
    const unusedSource = async (path: string) => {
      const source = await location(resolve(path)).catch(() => undefined);
      return source && !used.has(source) && !unlocated.has(basename(path)) ? source : undefined;
    };
    for (const [path, { skillId, known }] of canonicalGcCandidates) {
      if (!await unusedSource(path)) continue;
      // Anything else there was edited since, so it goes only once it is archived.
      try {
        const info = await present(path);
        // A link put here leads to files that are not Equip's, so only the link goes.
        if (!info?.isDirectory() && !info?.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          const current = await snapshot(path);
          if (known.every((hashes) => differs(current.hashes, hashes))) await archiveChanged(archive, skillId, current, path);
        }
      } catch { continue; }
      await rm(path, { recursive: true, force: true });
    }
    // A released (preserved or imported) installation can still be a link to
    // the old folder on a later sync, as can links Equip never managed. Treat
    // anything that cannot be inspected as a link: only a missing agent
    // directory is proof that nothing there uses the folder.
    const linkedFromTarget = async (path: string, source: string) => {
      for (const target of targets) {
        let entries;
        try { entries = await readdir(target.path, { withFileTypes: true }); }
        catch (error: any) {
          if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
          return true;
        }
        for (const entry of entries) {
          if (!entry.isSymbolicLink()) continue;
          const link = join(target.path, entry.name);
          const pointer = await readlink(link).catch(() => undefined);
          if (pointer === undefined) return true;
          const direct = resolve(target.path, pointer);
          if (direct === resolve(path) || direct === source) return true;
          const real = await realpath(link).catch((error) => error?.code === "ENOENT" ? undefined : null);
          if (real === null || real === source) return true;
        }
      }
      return false;
    };
    for (const [path, baselines] of renamedCanonicals) {
      const source = await unusedSource(path);
      if (!source || await linkedFromTarget(path, source)) continue;
      // Keep anything edited since Equip last verified it; only an untouched
      // copy of the previous revision is safe to delete without archiving.
      const current = await snapshot(path).catch(() => null);
      if (current && baselines.every((baseline) => !differs(current.hashes, baseline)))
        await rm(path, { recursive: true, force: true });
    }
    const retainedRoot = join(home,"retained","skills");
    for (const skillDir of await readdir(retainedRoot,{withFileTypes:true}).catch(()=>[])) if (skillDir.isDirectory())
      for (const snapshotDir of await readdir(join(retainedRoot,skillDir.name),{withFileTypes:true}).catch(()=>[])) if (snapshotDir.isDirectory()) {
        const path=join(retainedRoot,skillDir.name,snapshotDir.name);
        if (!await unusedSource(path)) continue;
        // The folder name is the revision Equip stored, with an id when that name was taken, so an edit shows as a mismatch.
        // A released link can still lead to it, so an edit is removed only as it was archived.
        const { files, hashes } = await snapshot(path), archived = archivedSources.get(path);
        if (!(archived && !differs(hashes, archived)) && portableFilesRevision(files) !== snapshotDir.name.replace(/\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, "")) continue;
        await rm(path,{recursive:true,force:true});
      }
    return receipts;
  } finally {
    release();
  }
}
