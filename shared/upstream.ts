import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import type { Skill, SkillFile } from "./types.ts";

const exec = promisify(execFile);
const localRequire = createRequire(join(process.cwd(), "package.json"));

async function selectedPackage(skillsRoot = process.env.EQUIP_SKILLS_ROOT) {
  const managed = skillsRoot
    ? join(skillsRoot, "package.json")
    : process.env.EQUIP_HOME
      ? join(process.env.EQUIP_HOME, "runtime/node_modules/skills/package.json")
      : "";
  const packagePath = managed || localRequire.resolve("skills/package.json");
  const pkg = JSON.parse(await readFile(packagePath, "utf8")) as {
    version: string;
  };
  return {
    packagePath,
    pkgRoot: dirname(packagePath),
    version: pkg.version,
  };
}

export interface ResolvedSkill {
  name: string;
  title: string;
  description: string;
  author: string;
  source: string;
  category: string;
  icon: string;
  color: string;
  revision: string;
  files: SkillFile[];
  requirements: string[];
  installs?: number;
}

function hashFiles(files: SkillFile[]) {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const bytes = Buffer.from(
      file.content,
      file.encoding === "base64" ? "base64" : "utf8",
    );
    hash
      .update(file.path)
      .update("\0")
      .update(file.encoding ?? "utf8")
      .update("\0")
      .update(String(file.mode ?? 0o644))
      .update("\0")
      .update(bytes)
      .update("\0");
  }
  return hash.digest("hex");
}

async function collect(root: string, dir = root): Promise<SkillFile[]> {
  const files: SkillFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === ".equip-data") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await collect(root, full)));
    else if (entry.isFile()) {
      const data = await readFile(full);
      const path = relative(root, full).split("\\").join("/");
      const binary = !Buffer.from(data.toString("utf8"), "utf8").equals(data);
      const mode = (await stat(full)).mode & 0o777;
      files.push({
        path,
        content: data.toString(binary ? "base64" : "utf8"),
        ...(binary ? { encoding: "base64" as const } : {}),
        ...(mode !== 0o644 ? { mode } : {}),
      });
    } else if (entry.isSymbolicLink())
      throw new Error(
        `Skill source contains unsupported symbolic link: ${relative(root, full)}`,
      );
  }
  return files;
}

function frontmatter(content: string): Record<string, unknown> {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
  return match ? (parseYaml(match[1]) ?? {}) : {};
}

export async function resolveSkill(
  source: string,
  name?: string,
  options: { isolate?: boolean } = {},
): Promise<ResolvedSkill> {
  const upstream = await selectedPackage();
  const skillsCli = join(upstream.pkgRoot, "bin/cli.mjs");
  const root = await mkdtemp(join(tmpdir(), "equip-source-"));
  await writeFile(join(root, "package.json"), '{"private":true}');
  try {
    const isolatedHome = join(root, "home");
    if (options.isolate) await mkdir(isolatedHome);
    const args = [
      skillsCli,
      "add",
      source,
      "--copy",
      "--agent",
      "universal",
      "--yes",
      "--json",
    ];
    if (name) args.push("--skill", name);
    await exec(process.execPath, args, {
      cwd: root,
      // Device resolution retains local repository credentials. Server resolution
      // must not inherit application secrets, credential helpers, or agent accounts.
      env: options.isolate
        ? sourceProcessEnvironment(isolatedHome)
        : process.env,
      timeout: 180_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    const installed = join(root, ".agents/skills");
    const dirs = (await readdir(installed, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory(),
    );
    if (!dirs.length)
      throw new Error(
        `Upstream skills executable installed no skills from ${source}`,
      );
    if (!name && dirs.length > 1)
      throw new Error(
        `Source contains multiple skills; specify one of: ${dirs.map((entry) => entry.name).join(", ")}`,
      );
    const selected = name ? dirs.find((entry) => entry.name === name) : dirs[0];
    if (!selected)
      throw new Error(`Skill ${name} was not installed from ${source}`);
    const skillDir = join(installed, selected.name);
    const files = await collect(skillDir);
    const md = files.find((f) => f.path.toLowerCase() === "skill.md");
    if (!md) throw new Error("Skill is missing SKILL.md");
    const meta = frontmatter(md.content);
    const skillName = String(meta.name || basename(skillDir));
    const requirements = Array.isArray(meta.requirements)
      ? meta.requirements.map(String)
      : [];
    if (typeof meta.compatibility === "string" && meta.compatibility.trim())
      requirements.push(meta.compatibility.trim());
    const metadata =
      meta.metadata && typeof meta.metadata === "object"
        ? (meta.metadata as Record<string, unknown>)
        : {};
    const lock = JSON.parse(
      await readFile(join(root, "skills-lock.json"), "utf8").catch(
        () => '{"skills":{}}',
      ),
    ) as { skills?: Record<string, { computedHash?: string; ref?: string }> };
    const locked = lock.skills?.[selected.name];
    const resolved = {
      name: skillName,
      title: String(meta.title || skillName),
      description: String(meta.description || ""),
      author: String(
        meta.author || metadata.author || source.split("/")[0] || "Unknown",
      ),
      source,
      category: String(meta.category || "Other"),
      icon: String(meta.icon || "Sparkles"),
      color: String(meta.color || "#7067CF"),
      revision: locked?.ref || locked?.computedHash || hashFiles(files),
      files,
      requirements,
    };
    const cache = resolve(
      process.env.EQUIP_SOURCE_CACHE ||
        join(process.env.EQUIP_DATA_DIR || ".equip-data", "source-cache"),
    );
    await mkdir(cache, { recursive: true });
    const artifact = join(
      cache,
      `${resolved.revision}-${createHash("sha256").update(`${source}\0${skillName}`).digest("hex").slice(0, 16)}.json`,
    );
    const temp = `${artifact}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(resolved), { mode: 0o600 });
    await rename(temp, artifact);
    return resolved;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export const resolveSource = resolveSkill;

export function sourceProcessEnvironment(
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "Path",
    "SystemRoot",
    "SYSTEMROOT",
    "SystemDrive",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
  ]) {
    if (environment[key]) result[key] = environment[key];
  }
  return {
    ...result,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND:
      "ssh -F none -o BatchMode=yes -o IdentityAgent=none -o IdentityFile=none -o IdentitiesOnly=yes",
  };
}

export async function checkSkill(
  source: string,
  currentRevision: string,
  name?: string,
  options: { isolate?: boolean } = {},
) {
  const next = await resolveSkill(source, name, options);
  return next.revision === currentRevision
    ? { revision: currentRevision }
    : { revision: next.revision, files: next.files };
}

export type UpstreamEnvironmentOverrides = Record<
  string,
  string | undefined
>;

interface UpstreamAgent {
  id: string;
  name: string;
  globalPath: string;
  projectPath: string;
}
interface UpstreamBinding {
  version: string;
  agents: UpstreamAgent[];
  detected: string[];
  /** Environment variables this runtime consulted to locate and detect agents. */
  environmentNames: string[];
}
type Upstream = Awaited<ReturnType<typeof selectedPackage>>;
interface Inspection {
  binding: Promise<UpstreamBinding>;
  started: number;
  running: boolean;
}

// The skills library reads the home folder and environment of the process it runs
// in, so each home is inspected in its own process. The variables it consults are
// learned with none set, and only those are passed on: a setting that refers to
// another variable can neither reveal that variable nor carry it into a service.
const inspection = `const skills = await import(process.argv[1]);
const read = new Set();
process.env = new Proxy(process.env, {
  get(environment, name) {
    if (typeof name === "string") read.add(name);
    return environment[name];
  },
});
const { agents: detected } = await skills.detectAgents();
const agents = skills.getSupportedAgents();
process.stdout.write(JSON.stringify({
  version: skills.version,
  agents,
  detected: detected.map((agent) => agent.id),
  environmentNames: [...read].sort(),
}));`;

function pick(environment: UpstreamEnvironmentOverrides, names: string[]) {
  return Object.fromEntries(
    names.filter((name) => environment[name]).map((name) => [name, environment[name]]),
  );
}

// profiles.ts discovers these two by name. A release without them would look like
// every Claude and Codex profile had been uninstalled, and remove its skills.
const requiredAgents = ["claude-code", "codex"];
const profileVariables = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"];

function insideProject(path: unknown) {
  return typeof path === "string" && !!path && !win32.isAbsolute(path) && !/^[A-Za-z]:/.test(path) &&
    !path.split(/[/\\]/).includes("..");
}

function parseBinding(output: string, version: string): UpstreamBinding | undefined {
  const text = (value: unknown): value is string => typeof value === "string" && !!value;
  let value: any;
  try { value = JSON.parse(output); } catch { return undefined; }
  if (value?.version !== version || !Array.isArray(value.agents) ||
      !Array.isArray(value.detected) || !Array.isArray(value.environmentNames)) return undefined;
  const complete = value.agents.every((agent: any) =>
    text(agent?.id) && text(agent.name) && insideProject(agent.projectSkillsDir) &&
    (agent.globalSkillsDir === null || text(agent.globalSkillsDir)));
  if (!complete) return undefined;
  const agents: UpstreamAgent[] = value.agents.map((agent: any) => ({
    id: agent.id,
    name: agent.name,
    globalPath: agent.globalSkillsDir ?? "",
    projectPath: agent.projectSkillsDir,
  }));
  const known = new Map(agents.map((agent) => [agent.id, agent]));
  if (known.size !== agents.length || !requiredAgents.every((id) => known.get(id)?.globalPath) ||
      !value.detected.every((id: unknown) => known.has(id as string))) return undefined;
  return { version, agents, detected: value.detected, environmentNames: value.environmentNames };
}

function signatureChanged(version: string, part: string) {
  return new Error(
    `skills ${version} bundle signature changed (${part}); refusing an incomplete compatibility binding`,
  );
}

const inspections = new Map<string, Inspection>();
const probes = new Map<string, Promise<string[]>>();
let clock = 0;

/** Agent definitions for one home. Definitions are reused; `fresh` detects installed agents again. */
async function upstreamBinding(
  requestedHome?: string,
  requestedEnvironment?: UpstreamEnvironmentOverrides,
  { fresh = false }: { fresh?: boolean } = {},
) {
  const home = requestedHome ?? homedir();
  // Another home never inherits this session's folder settings.
  const environment = requestedEnvironment ?? (requestedHome ? {} : process.env);
  const asked = ++clock;
  const upstream = await selectedPackage();
  const names = await environmentNames(upstream, home);
  return inspect(upstream, home, pick(environment, names), fresh ? asked : 0);
}

function environmentNames(upstream: Upstream, home: string) {
  const key = `${upstream.packagePath}\0${upstream.version}`;
  let probe = probes.get(key);
  if (!probe) {
    probe = inspect(upstream, home, {}, 0).then((binding) => {
      // Without overrides, every global folder comes from the runtime itself.
      if (binding.agents.some((agent) => agent.globalPath && !isAbsolute(agent.globalPath)))
        throw signatureChanged(upstream.version, "agent definitions");
      // A runtime that settles these before it is asked would ignore each profile's own folder.
      if (!profileVariables.every((name) => binding.environmentNames.includes(name)))
        throw signatureChanged(upstream.version, "profile folders");
      return binding.environmentNames;
    });
    probes.set(key, probe);
    probe.catch(() => probes.delete(key));
  }
  return probe;
}

/** Reuses an inspection that is still running or began after `since`. */
function inspect(
  upstream: Upstream,
  home: string,
  overrides: UpstreamEnvironmentOverrides,
  since: number,
) {
  const selected = resolve(home);
  const env = {
    ...pick(process.env, ["PATH", "SystemRoot", "SystemDrive", "TEMP", "TMP", "TMPDIR"]),
    ...overrides,
    HOME: selected,
    USERPROFILE: selected,
  };
  const key = createHash("sha256")
    .update(JSON.stringify([upstream.packagePath, upstream.version, Object.entries(env).sort()]))
    .digest("hex");
  const existing = inspections.get(key);
  if (existing && (existing.running || existing.started > since)) return existing.binding;
  const binding = (async () => {
    const library = join(upstream.pkgRoot, "dist/index.mjs");
    if (!(await stat(library).catch(() => null)))
      throw signatureChanged(upstream.version, "library entry point");
    const { stdout } = await exec(
      process.execPath,
      ["--input-type=module", "-e", inspection, pathToFileURL(library).href],
      { env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    );
    const parsed = parseBinding(stdout, upstream.version);
    if (!parsed) throw signatureChanged(upstream.version, "agent definitions");
    return parsed;
  })();
  const record: Inspection = { binding, started: ++clock, running: true };
  inspections.set(key, record);
  binding.then(
    () => { record.running = false; },
    // Retry on the next call; a failed inspection may be temporary.
    () => { inspections.delete(key); },
  );
  return binding;
}

/** The selected runtime's version, readable even when Equip cannot bind that runtime. */
export async function getSkillsVersion() {
  return (await selectedPackage()).version;
}

export async function getCompatibility(
  home?: string,
  environment?: UpstreamEnvironmentOverrides,
) {
  const { version, agents } = await upstreamBinding(home, environment);
  return { version, agents, checkedAt: new Date().toISOString() };
}

export async function getDetectedAgents(
  home?: string,
  environment?: UpstreamEnvironmentOverrides,
) {
  const { agents, detected } = await upstreamBinding(home, environment, { fresh: true });
  return agents.filter((agent) => detected.includes(agent.id));
}

/** Variables a background service must keep so it finds the same agent folders as this session. */
export async function getAgentPathEnvironmentNames(skillsRoot: string, home: string = homedir()) {
  return environmentNames(await selectedPackage(skillsRoot), home);
}

/** A repository or website address, as opposed to anything git could read from this computer. */
export const isNetworkSource = (parsed?: { type?: string; url?: string }) =>
  parsed?.type !== "local" && /^(?:(?:https?|ssh|git):\/\/|[^\s/:@]+@[^\s/:]+:)/i.test(parsed?.url ?? "");

/**
 * Classifies a source the way the skills executable will. The library does not export
 * its parser, and the server relies on it to refuse local paths, so a release where it
 * is missing or no longer tells a local path from a repository is refused.
 */
export async function parseUpstreamSource(source: string): Promise<{ type?: string; url?: string }> {
  const upstream = await selectedPackage();
  const { parseSource } = await import(
    pathToFileURL(join(upstream.pkgRoot, "dist/_chunks/parser.mjs")).href
  ).catch(() => ({}) as { parseSource?: unknown });
  if (typeof parseSource !== "function" ||
      [".", "./skill", "../skill", resolve("skill")].some((path) => parseSource(path)?.type !== "local") ||
      !isNetworkSource(parseSource("owner/repository")))
    throw signatureChanged(upstream.version, "source parser");
  return parseSource(source);
}

export const compatibility = getCompatibility;
