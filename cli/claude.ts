import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillRevision } from "../shared/library.ts";
import type { DesiredState, Skill, SkillFile } from "../shared/types.ts";
import { acquireLock, renameReplacing, whenFree } from "./atomic.ts";

const marketplace = "equip-skills";
const plugin = "equip";
const manifestPath = ".claude-plugin/marketplace.json";
const pluginPath = `plugins/${plugin}`;
const pluginManifestPath = `${pluginPath}/.claude-plugin/plugin.json`;
const owner = { name: "Equip" };
const proposal = "refs/heads/equip/publish";
const committer = "Equip <equip@localhost>";
const noGit = "Git is not installed on this computer.";

/** The owner's decision and what the last pass did about it. */
interface Saved {
  /** New with every publish command and every stop, so work begun under an earlier decision can tell. */
  id?: string;
  repository?: string;
  /** A computer connected again, perhaps to another account, must be asked again. */
  deviceId?: string;
  fingerprint?: string;
  commit?: string;
  publishedAt?: string;
  error?: string;
  failedAt?: number;
}
/** A repository named by the command, saved only once its first publish succeeds. */
export interface FirstPublish {
  repository: string;
  /** The decision in force when the command started. */
  after: string | undefined;
}
/** Most failures wait for someone to change a setting, and the sync worker passes about once a minute. */
const retryAfter = 10 * 60_000;

export interface GitHub {
  /** Asks about a repository, or posts to it, as the account Git on this computer is signed in to. */
  api: (path: string, body?: object) => Promise<{ status: number; body: any }>;
  remote: (repository: string) => string;
}
const github: GitHub = {
  api: async (path, body) => {
    const response = await fetch(`https://api.github.com/repos/${path}`, {
      method: body ? "POST" : "GET",
      headers: { accept: "application/vnd.github+json", "user-agent": "equip", authorization: `Bearer ${await gitHubToken(path)}` },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  },
  remote: repository => `https://github.com/${repository}.git`,
};
export async function gitHubToken(path: string) {
  const [name, repository] = path.split("/");
  const answer = await runGit(["credential", "fill"], { input: `protocol=https\nhost=github.com\npath=${name}/${repository}.git\n\n` })
    .catch(error => { if (error.message === noGit) throw error; return ""; });
  const token = answer.match(/^password=(.+)$/m)?.[1];
  if (!token) throw new Error("Git on this computer isn't signed in to GitHub over HTTPS. Sign in, for example with gh auth login, and try again.");
  return token;
}

const savedPath = (home: string) => join(home, "claude-plugin.json");
async function read(home: string): Promise<Saved | undefined> {
  const text = await readFile(savedPath(home), "utf8").catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  try { return text === undefined ? undefined : JSON.parse(text); }
  catch { throw new Error(`${savedPath(home)} is damaged. Run equip claude publish <owner/repo> again, or equip claude stop.`); }
}
/** A damaged file holds no decision. */
const decision = (home: string) => read(home).then(saved => saved?.id, () => undefined);

/** Saves unless the owner has decided something else since `after`. */
async function save(home: string, value: Saved, after?: { id: string | undefined }) {
  await mkdir(home, { recursive: true });
  const busy = "The Claude plugin settings are in use.";
  const release = await whenFree(busy, async () => acquireLock(join(home, "claude-plugin.lock.sqlite"), busy));
  const temporary = `${savedPath(home)}.${randomUUID()}.tmp`;
  try {
    if (after && await decision(home) !== after.id) return;
    await writeFile(temporary, json(value), { mode: 0o600 });
    await renameReplacing(temporary, savedPath(home));
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
    release();
  }
}
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export async function firstPublish(home: string, repository: string): Promise<FirstPublish> {
  return { repository, after: await decision(home) };
}
export async function stopClaudePlugin(home: string) {
  await save(home, { id: randomUUID() });
}
export async function claudePluginStatus(home: string) {
  const { repository, commit, publishedAt, error } = await read(home) ?? {};
  return repository ? { repository, commit, publishedAt, error } : { repository: null };
}

export function claudeRepository(value: string) {
  const name = value.replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "").replace(/\.git$/, "");
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(name) || /\/\.{1,2}$/.test(name))
    throw new Error("Name a GitHub repository as owner/repo.");
  return name;
}

/** Skills can hold private work, so anything short of a clear "private" stops the push. */
async function requirePrivate(repository: string, from: GitHub) {
  const { status, body } = await from.api(repository);
  if (status === 200 && body?.visibility === "private") return;
  throw new Error(status === 200
    ? `${repository} is ${body?.visibility ?? "not private"}, so nothing was published. Make it private first.`
    : `GitHub could not confirm that ${repository} is private (HTTP ${status}), so nothing was published. Check its name, and that Git on this computer is signed in to an account that can open it.`);
}

/**
 * Keeps the plugin in step with the enabled skills. Contacts GitHub only when they changed.
 * Never throws: it returns what went wrong, and a later pass tries again.
 */
export async function publishClaudePlugin(home: string, deviceId: string | undefined, desired: DesiredState, { first, from = github }: { first?: FirstPublish; from?: GitHub } = {}): Promise<string | undefined> {
  try {
    const last: Saved | undefined = first ? { id: randomUUID(), repository: first.repository, deviceId } : await read(home);
    if (!last?.repository) return;
    const { repository } = last;
    const after = { id: first ? first.after : last.id };
    const wanted = async () => await decision(home) === after.id;
    if (!await wanted()) return;
    try {
      if (last.deviceId !== deviceId)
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
      const commit = await push(repository, skills, from, wanted);
      if (commit) await save(home, { id: last.id, repository, deviceId, fingerprint, commit, publishedAt: new Date().toISOString() }, after);
    } catch (error) {
      // Stopped or changed meanwhile, so there is nothing left to put right.
      if (!await wanted()) return;
      if (!first) await save(home, { ...last, error: message(error), failedAt: Date.now() }, after);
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

/** Never asks for a password: a sync pass has nobody to answer. */
function runGit(args: string[], { input, work, about = "GitHub" }: { input?: string | Buffer; work?: string; about?: string }) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GCM_INTERACTIVE: "never" };
  // A sync started from a Git hook inherits variables that point at that repository.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[name];
  // Some computers let Git use a bare repository only when it is named.
  const named = work ? ["--git-dir", work, ...args] : args;
  return new Promise<string>((done, fail) => {
    const child = execFile("git", named, { cwd: work ?? tmpdir(), env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return done(stdout.trim());
      fail(new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? noGit
        : `git ${args[0]} failed for ${about}: ${stderr.trim() || error.message}`));
    });
    // When Git stops early, its own message says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** Builds the commit straight from the published bytes: no checkout, so this computer's Git setup can't filter, sign or add to it. */
async function push(repository: string, skills: Skill[], from: GitHub, wanted: () => Promise<boolean>) {
  const remote = from.remote(repository);
  const work = await mkdtemp(join(tmpdir(), "equip-claude-"));
  const git = (args: string[], input?: Buffer) => runGit(args, { input, work, about: repository });
  try {
    await git(["init", "--quiet", "--bare", "--template="]);
    await git(["remote", "add", "origin", remote]);
    // This computer's Git setup can read from, or push to, somewhere other than the repository just checked.
    for (const direction of [[], ["--push"]])
      for (const url of (await git(["remote", "get-url", ...direction, "--all", "origin"])).split("\n"))
        if (url !== remote && !isGitHubAddress(url, repository))
          throw new Error(`this computer's Git settings send ${repository} to another address, so nothing was published.`);

    const refs = await git(["ls-remote", "--symref", "origin", "HEAD", proposal]);
    const branch = refs.match(/^ref: (refs\/heads\/\S+)\tHEAD$/m)?.[1] ?? "refs/heads/main";
    const proposed = refs.split("\n").find(line => line.endsWith(`\t${proposal}`))?.split("\t")[0];
    let parent: string | undefined;
    if (/^[0-9a-f]+\tHEAD$/m.test(refs)) {
      await git(["fetch", "--quiet", "--depth", "1", "--no-tags", "origin", "HEAD"]);
      parent = await git(["rev-parse", "FETCH_HEAD"]);
      await requireRoom(git, parent, repository);
      if (proposed && proposed !== parent) await git(["fetch", "--quiet", "--depth", "1", "--no-tags", "origin", proposal]);
      if (branch === proposal || proposed && !(await git(["cat-file", "commit", proposed])).includes(`\ncommitter ${committer} `))
        throw new Error(`${repository} already uses the branch equip/publish. Choose an empty repository.`);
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
    if (parent) {
      // Claude syncs a merged pull request within seconds and ignores a plain push:
      // https://github.com/anthropics/claude-code/issues/93825. GitHub counts one as merged once its commit is on the branch.
      await git(["push", "--quiet", `--force-with-lease=${proposal}:${proposed ?? ""}`, "origin", `${branch}:${proposal}`]);
      const { status, body } = await from.api(`${repository}/pulls`, {
        title: "Update skills from Equip", head: proposal.replace("refs/heads/", ""), base: branch.replace("refs/heads/", ""),
        body: "Equip opens and merges this itself, because Claude syncs a marketplace when a pull request is merged.",
      });
      // One left open by an interrupted pass now carries this commit.
      if (status !== 201 && !JSON.stringify(body ?? "").includes("already exists"))
        throw new Error(`GitHub would not open a pull request in ${repository} (HTTP ${status}), so the change waits on its branch equip/publish and Claude does not have it.`);
      if (!await wanted()) return;
    }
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
    const content = await git(["cat-file", "blob", `${commit}:${path}`]);
    try { return JSON.parse(content); } catch { /* Equip didn't write it. */ }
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
    `commit ${branch}\ncommitter ${committer} ${Math.floor(Date.now() / 1000)} +0000\ndata ${Buffer.byteLength(text)}\n${text}`,
    parent ? `from ${parent}\nD ${pluginPath}\n` : "",
  ];
  for (const file of files) {
    const data = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
    const path = file.path.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\n");
    parts.push(`M ${(file.mode ?? 0) & 0o111 ? "100755" : "100644"} inline "${path}"\ndata ${data.length}\n`, data, "\n");
  }
  return Buffer.concat(parts.map(part => Buffer.from(part as string)));
}
