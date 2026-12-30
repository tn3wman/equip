import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillRevision } from "../shared/library.ts";
import type { DesiredState, Skill, SkillFile } from "../shared/types.ts";
import { renameReplacing } from "./atomic.ts";

const marketplace = "equip-skills";
const plugin = "equip";
const manifestPath = ".claude-plugin/marketplace.json";
const pluginPath = `plugins/${plugin}`;
const pluginManifestPath = `${pluginPath}/.claude-plugin/plugin.json`;
const owner = { name: "Equip" };

/** The owner's choice. Only the command writes it, so a pass that is still pushing can't undo a stop. */
interface Choice {
  repository: string;
  /** A computer connected again, perhaps to another account, must be asked again. */
  deviceId?: string;
}
/** What the last pass did. Only a sync pass writes it. */
interface Result {
  repository: string;
  fingerprint?: string;
  commit?: string;
  publishedAt?: string;
  error?: string;
  failedAt?: number;
}
/** GitHub answers 60 anonymous questions an hour, and the sync worker passes about that often. */
const retryAfter = 10 * 60_000;

export interface GitHub {
  /** The status GitHub gives a visitor who isn't signed in. */
  anonymousStatus: (repository: string) => Promise<number>;
  remote: (repository: string) => string;
}
const github: GitHub = {
  anonymousStatus: async repository =>
    (await fetch(`https://api.github.com/repos/${repository}`, {
      headers: { "user-agent": "equip" },
      signal: AbortSignal.timeout(20_000),
    })).status,
  remote: repository => `https://github.com/${repository}.git`,
};

const choicePath = (home: string) => join(home, "claude-plugin.json");
const resultPath = (home: string) => join(home, "claude-plugin-result.json");
async function read<T>(path: string): Promise<T | undefined> {
  const saved = await readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return saved === undefined ? undefined : JSON.parse(saved);
}
async function replace(path: string, data: string | Buffer) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o600 });
    await renameReplacing(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
const save = (path: string, value: Choice | Result) => replace(path, json(value));
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Returns a way back to the earlier choice, for when the first publish fails. */
export async function chooseClaudeRepository(home: string, choice: Choice) {
  await mkdir(home, { recursive: true });
  const files = [choicePath(home), resultPath(home)];
  const before = await Promise.all(files.map(path => readFile(path).catch(() => undefined)));
  await rm(resultPath(home), { force: true });
  await save(choicePath(home), choice);
  return async () => {
    if (!await stillChosen(home, choice)) return;
    for (const [index, path] of files.entries())
      if (before[index]) await replace(path, before[index]);
      else await rm(path, { force: true });
  };
}
async function stillChosen(home: string, choice: Choice) {
  const now = await read<Choice>(choicePath(home));
  return now?.repository === choice.repository && now.deviceId === choice.deviceId;
}
export async function stopClaudePlugin(home: string) {
  await rm(choicePath(home), { force: true });
}
export async function claudePluginStatus(home: string) {
  const choice = await read<Choice>(choicePath(home));
  if (!choice) return { repository: null };
  const result = await read<Result>(resultPath(home)).catch(() => undefined);
  const { commit, publishedAt, error } = result?.repository === choice.repository ? result : {} as Partial<Result>;
  return { repository: choice.repository, commit, publishedAt, error };
}

export function claudeRepository(value: string) {
  const name = value.replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "").replace(/\.git$/, "");
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(name) || /\/\.{1,2}$/.test(name))
    throw new Error("Name a GitHub repository as owner/repo.");
  return name;
}

/** Skills can hold private work, so anything short of a clear "not visible" stops the push. */
export async function requirePrivate(repository: string, from: GitHub = github) {
  const status = await from.anonymousStatus(repository);
  if (status === 404) return;
  throw new Error(status === 200
    ? `${repository} is public, so nothing was published. Make it private first.`
    : `GitHub could not confirm that ${repository} is private (HTTP ${status}), so nothing was published.`);
}

/**
 * Keeps the plugin in step with the enabled skills. Contacts GitHub only when they changed.
 * Never throws: it returns what went wrong, and a later pass tries again.
 */
export async function publishClaudePlugin(home: string, deviceId: string | undefined, desired: DesiredState, from: GitHub = github): Promise<string | undefined> {
  try {
    const choice = await read<Choice>(choicePath(home));
    if (!choice) return;
    const { repository } = choice;
    const saved = await read<Result>(resultPath(home)).catch(() => undefined);
    const last = saved?.repository === repository ? saved : { repository };
    try {
      if (choice.deviceId !== deviceId)
        throw new Error(`this computer was connected again, so ${repository} is no longer updated. Run equip claude publish ${repository} to continue, or equip claude stop.`);
      const skills = [...desired.skills].sort((a, b) => a.name < b.name ? -1 : 1);
      const fingerprint = createHash("sha256")
        .update(JSON.stringify(skills.map(skill => [skill.name, skillRevision(skill.files)])))
        .digest("hex");
      if (last.fingerprint === fingerprint && !last.error) return;
      if (last.error && Date.now() - (last.failedAt ?? 0) < retryAfter) return `Claude apps plugin: ${last.error}`;
      const repeated = skills.find((skill, index) => skill.name === skills[index + 1]?.name);
      if (repeated) throw new Error(`two enabled skills are named ${repeated.name}. Disable one of them.`);
      for (const skill of skills) for (const file of skill.files) requireSafePath(skill.name, file.path);
      await requirePrivate(repository, from);
      const commit = await push(from.remote(repository), repository, skills, () => stillChosen(home, choice));
      if (!commit) return;
      await save(resultPath(home), { repository, fingerprint, commit, publishedAt: new Date().toISOString() });
    } catch (error) {
      // Stopped or changed meanwhile, so there is nothing left to put right.
      if (!await stillChosen(home, choice)) return;
      await save(resultPath(home), { ...last, error: message(error), failedAt: Date.now() });
      throw error;
    }
  } catch (error) {
    return `Claude apps plugin: ${message(error)}`;
  }
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Keeps every file inside its skill's folder. Git allows nothing named .git, at any depth. */
function requireSafePath(name: string, path: string) {
  if (name.includes("/") || [name, ...path.split("/")].some(part => /^(\.{0,2}|\.git)$/i.test(part) || part.includes("\\")))
    throw new Error(`the skill ${name} has a file that can't be published: ${path}. Rename it or disable the skill.`);
}

/** Builds the commit straight from the published bytes: no checkout, so this computer's Git setup can't filter, sign or add to it. */
async function push(remote: string, repository: string, skills: Skill[], wanted: () => Promise<boolean>) {
  const work = await mkdtemp(join(tmpdir(), "equip-claude-"));
  // A sync started from a Git hook inherits variables that point at that repository.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[name];
  const git = (args: string[], input?: Buffer) => new Promise<string>((done, fail) => {
    const child = execFile("git", args, { cwd: work, env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return done(stdout.trim());
      fail(new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "Git is not installed on this computer."
        : `git ${args[0]} failed for ${repository}: ${stderr.trim() || error.message}`));
    });
    // When Git stops early, its own message says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
  try {
    await git(["init", "--quiet", "--bare", "--template="]);
    await git(["remote", "add", "origin", remote]);
    // This computer's Git setup can read from, or push to, somewhere other than the repository just checked.
    for (const direction of [[], ["--push"]])
      for (const url of (await git(["remote", "get-url", ...direction, "--all", "origin"])).split("\n"))
        if (url !== remote && !isGitHubAddress(url, repository))
          throw new Error(`this computer's Git settings send ${repository} to another address, so nothing was published.`);

    const head = await git(["ls-remote", "--symref", "origin", "HEAD"]);
    const branch = head.match(/^ref: (refs\/heads\/\S+)\tHEAD$/m)?.[1] ?? "refs/heads/main";
    let parent: string | undefined;
    if (head) {
      await git(["fetch", "--quiet", "--depth", "1", "--no-tags", "origin", "HEAD"]);
      parent = await git(["rev-parse", "FETCH_HEAD"]);
      await requireRoom(git, parent, repository);
    }
    await git(["fast-import", "--quiet"], commitStream(branch, parent, [
      { path: manifestPath, content: json({
        name: marketplace, description: "Skills published from Equip", owner,
        plugins: [{ name: plugin, source: `./${pluginPath}`, description: "Skills published from Equip" }],
      }) },
      { path: pluginManifestPath, content: json({ name: plugin, description: "Skills published from Equip" }) },
      ...skills.flatMap(skill => skill.files.map(file => ({ ...file, path: `${pluginPath}/skills/${skill.name}/${file.path}` }))),
    ]));
    if (parent && await git(["rev-parse", `${branch}^{tree}`]) === await git(["rev-parse", `${parent}^{tree}`])) return parent;
    if (!await wanted()) return;
    await git(["push", "--quiet", "origin", `${branch}:${branch}`]);
    return await git(["rev-parse", branch]);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

export function isGitHubAddress(address: string, repository: string) {
  const scp = address.match(/^git@(?:ssh\.)?github\.com:([^/].*)$/i)?.[1];
  const url = scp === undefined && URL.canParse(address) ? new URL(address) : undefined;
  const known = url && !url.search && !url.hash && (
    url.protocol === "https:" && url.host === "github.com"
    || url.protocol === "ssh:" && url.username === "git" && /^(ssh\.)?github\.com$/i.test(url.hostname));
  const path = scp ?? (known ? url.pathname.slice(1) : undefined);
  return path?.replace(/\/$/, "").replace(/\.git$/, "").toLowerCase() === repository.toLowerCase();
}

/** Equip replaces only its own marketplace file and plugin folder, so neither may already be someone else's. */
async function requireRoom(git: (args: string[]) => Promise<string>, commit: string, repository: string) {
  const entries = new Map((await git(["ls-tree", "-t", "-z", commit, "--", ".claude-plugin", manifestPath, "plugins", pluginPath, pluginManifestPath]))
    .split("\0").filter(Boolean).map(line => [line.slice(line.indexOf("\t") + 1), line.split(" ")[1]] as const));
  const taken = (path: string) => new Error(`${repository} already has its own ${path}. Choose an empty repository.`);
  for (const folder of [".claude-plugin", "plugins"])
    if (entries.has(folder) && entries.get(folder) !== "tree") throw taken(folder);
  const written = async (path: string) => {
    if (entries.get(path) !== "blob") return;
    const text = await git(["cat-file", "blob", `${commit}:${path}`]);
    try { return JSON.parse(text); } catch { /* Equip didn't write it. */ }
  };
  if (entries.has(manifestPath)) {
    const found = await written(manifestPath);
    if (found?.name !== marketplace || found.owner?.name !== owner.name || found.plugins?.length !== 1
      || found.plugins[0]?.name !== plugin || found.plugins[0].source !== `./${pluginPath}`) throw taken(manifestPath);
  }
  if (entries.has(pluginPath) && (!entries.has(manifestPath) || (await written(pluginManifestPath))?.name !== plugin)) throw taken(pluginPath);
}

function commitStream(branch: string, parent: string | undefined, files: SkillFile[]) {
  const text = "Update skills from Equip\n";
  const parts: Array<string | Buffer> = [
    `commit ${branch}\ncommitter Equip <equip@localhost> ${Math.floor(Date.now() / 1000)} +0000\ndata ${Buffer.byteLength(text)}\n${text}`,
    parent ? `from ${parent}\nD ${pluginPath}\n` : "",
  ];
  for (const file of files) {
    const data = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
    const path = file.path.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\n");
    parts.push(`M ${(file.mode ?? 0) & 0o111 ? "100755" : "100644"} inline "${path}"\ndata ${data.length}\n`, data, "\n");
  }
  return Buffer.concat(parts.map(part => Buffer.from(part as string)));
}
