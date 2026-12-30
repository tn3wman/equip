import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DesiredState } from "../shared/types.ts";
import { renameReplacing } from "./atomic.ts";
import { writeFiles } from "./sync.ts";

const exec = promisify(execFile);
const marketplace = "equip-skills";
const plugin = "equip";
const pluginPath = `plugins/${plugin}`;

/** Which repository this computer keeps current, and what it last put there. */
export interface ClaudePlugin {
  repository: string;
  published?: { fingerprint: string; commit: string; at: string };
  error?: string;
}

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

const configPath = (home: string) => join(home, "claude-plugin.json");

export async function claudePlugin(home: string): Promise<ClaudePlugin | undefined> {
  const saved = await readFile(configPath(home), "utf8").catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return saved === undefined ? undefined : JSON.parse(saved);
}

export async function saveClaudePlugin(home: string, value: ClaudePlugin | undefined) {
  if (!value) return rm(configPath(home), { force: true });
  await mkdir(home, { recursive: true });
  const temporary = `${configPath(home)}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await renameReplacing(temporary, configPath(home));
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
 * Returns the reason when it could not, and tries again on the next pass.
 */
export async function publishClaudePlugin(home: string, desired: DesiredState, from: GitHub = github): Promise<string | undefined> {
  const config = await claudePlugin(home);
  if (!config) return;
  const skills = [...desired.skills].sort((a, b) => a.name < b.name ? -1 : 1);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([config.repository, skills.map(skill => [skill.name, skill.revision])]))
    .digest("hex");
  if (config.published?.fingerprint === fingerprint && !config.error) return;
  let next: ClaudePlugin;
  try {
    await requirePrivate(config.repository, from);
    const commit = await push(from.remote(config.repository), config.repository, skills);
    next = { repository: config.repository, published: { fingerprint, commit, at: new Date().toISOString() } };
  } catch (error) {
    next = { ...config, error: error instanceof Error ? error.message : String(error) };
  }
  // The owner may have stopped publishing, or chosen another repository, during the push.
  if ((await claudePlugin(home))?.repository === config.repository) await saveClaudePlugin(home, next);
  return next.error && `Claude apps plugin: ${next.error}`;
}

async function push(remote: string, repository: string, skills: DesiredState["skills"]) {
  const root = await mkdtemp(join(tmpdir(), "equip-claude-"));
  const work = join(root, "work");
  // A sync started from a Git hook inherits variables that point at that repository.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  const git = async (...args: string[]) => {
    try {
      return (await exec("git", [
        "-c", "core.autocrlf=false", "-c", "core.fileMode=false", "-c", "core.longPaths=true",
        "-c", `core.hooksPath=${join(root, "no-hooks")}`, "-c", "commit.gpgSign=false",
        "-c", "user.name=Equip", "-c", "user.email=equip@localhost", ...args,
      ], { env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
    } catch (error) {
      const { code, stderr } = error as { code?: string | number; stderr?: string };
      if (code === "ENOENT") throw new Error("Git is not installed on this computer.");
      throw new Error(`git ${args.find(arg => /^[a-z]/.test(arg))} failed for ${repository}: ${stderr?.trim() || code}`);
    }
  };
  const inside = (...args: string[]) => git("-C", work, ...args);
  try {
    // Without a checkout, nothing in the repository can redirect where these files are written.
    await git("clone", "--quiet", "--depth", "1", "--no-tags", "--no-checkout", remote, work);
    const started = await inside("rev-parse", "--verify", "--quiet", "HEAD").then(() => true, () => false);
    if (started) {
      await inside("read-tree", "HEAD");
      const manifest = await inside("show", "HEAD:.claude-plugin/marketplace.json").catch(() => undefined);
      if (manifest !== undefined && marketplaceName(manifest) !== marketplace)
        throw new Error(`${repository} already holds another plugin marketplace. Choose an empty repository.`);
      await inside("rm", "-r", "--quiet", "--cached", "--ignore-unmatch", "--", ".claude-plugin", pluginPath);
    }
    await writeFiles(work, [
      { path: ".claude-plugin/marketplace.json", content: json({
        name: marketplace, description: "Skills published from Equip", owner: { name: "Equip" },
        plugins: [{ name: plugin, source: `./${pluginPath}`, description: "Skills published from Equip" }],
      }) },
      { path: `${pluginPath}/.claude-plugin/plugin.json`, content: json({
        name: plugin, description: "Skills published from Equip",
      }) },
    ]);
    const executables: string[] = [];
    for (const skill of skills) {
      const folder = `${pluginPath}/skills/${skill.name}`;
      const files = skill.files.map(file => ({ ...file, path: `${folder}/${file.path}` }));
      await writeFiles(work, files);
      executables.push(...files.filter(file => (file.mode ?? 0) & 0o111).map(file => file.path));
    }
    // A skill's own ignore file must not leave its other files out.
    await inside("add", "--force", "--all", "--", ".claude-plugin", pluginPath);
    // Windows has no executable bit to read back from the files.
    if (executables.length) await inside("update-index", "--chmod=+x", "--", ...executables);
    if (!started || await inside("diff", "--cached", "--name-only", "HEAD")) {
      await inside("commit", "--quiet", "--message", "Update skills from Equip");
      await inside("push", "--quiet", "origin", "HEAD");
    }
    return await inside("rev-parse", "HEAD");
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
function marketplaceName(manifest: string): unknown {
  try { return JSON.parse(manifest)?.name; } catch { return undefined; }
}
