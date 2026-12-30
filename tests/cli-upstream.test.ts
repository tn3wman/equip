import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  getCompatibility,
  getDetectedAgents,
  parseUpstreamSource,
  resolveSkill,
  sourceProcessEnvironment,
} from "../shared/upstream.ts";

test("agent folders follow the requested environment, not this process", async () => {
  const home = await mkdtemp(join(tmpdir(), "equip-environment-test-"));
  const vibe = join(home, "custom-vibe");
  const claude = join(home, "custom-claude");
  await mkdir(vibe);
  const environment = { VIBE_HOME: vibe, CLAUDE_CONFIG_DIR: claude,
    HERMES_HOME: "/data/$GITHUB_TOKEN", GITHUB_TOKEN: "test-only" };
  const scoped = await getCompatibility(home, environment);
  assert.equal(scoped.agents.find((agent) => agent.id === "claude-code")?.globalPath, join(claude, "skills"));
  // Hermes expands variables in its setting; the credential never reaches the library.
  assert.ok(!JSON.stringify(scoped).includes("test-only"));
  assert.ok((await getDetectedAgents(home, environment)).some((agent) => agent.id === "mistral-vibe"));
  assert.ok(!(await getDetectedAgents(home, {})).some((agent) => agent.id === "mistral-vibe"));
  // Detection must notice an agent installed after the first look.
  await mkdir(join(home, ".vibe"));
  assert.ok((await getDetectedAgents(home, {})).some((agent) => agent.id === "mistral-vibe"));
});

test("a runtime that cannot be bound completely is refused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "equip-refused-runtime-"));
  const previous = process.env.EQUIP_SKILLS_ROOT;
  t.after(() => {
    if (previous === undefined) delete process.env.EQUIP_SKILLS_ROOT;
    else process.env.EQUIP_SKILLS_ROOT = previous;
  });
  const agent = (id: string, extra = {}) =>
    ({ id, name: id, projectSkillsDir: ".agents/skills", globalSkillsDir: join(root, id), universal: true, ...extra });
  const complete = [agent("claude-code"), agent("codex")];
  const use = async (name: string, agents: unknown[] | undefined, options: { version?: string; detected?: string[]; parser?: string; reads?: string } = {}) => {
    const directory = join(root, name);
    await mkdir(join(directory, "dist/_chunks"), { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module", version: "99.0.0" }));
    if (agents) await writeFile(join(directory, "dist/index.mjs"),
      `export const version=${JSON.stringify(options.version ?? "99.0.0")};${options.reads ?? "const reads=()=>[process.env.CLAUDE_CONFIG_DIR,process.env.CODEX_HOME]"};export const getSupportedAgents=()=>(reads(),${JSON.stringify(agents)});export const detectAgents=async()=>({agents:${JSON.stringify((options.detected ?? []).map((id) => ({ id })))}});`);
    if (options.parser) await writeFile(join(directory, "dist/_chunks/parser.mjs"), options.parser);
    process.env.EQUIP_SKILLS_ROOT = directory;
  };
  await use("complete", complete, { detected: ["codex"] });
  assert.deepEqual((await getDetectedAgents()).map((item) => item.id), ["codex"]);

  const refused: Array<[string, unknown[] | undefined, object?]> = [
    ["no-library", undefined],
    ["no-agents", []],
    ["no-claude", [agent("codex")]],
    ["codex-without-folder", [agent("claude-code"), agent("codex", { globalSkillsDir: null })]],
    ["renamed-field", [...complete, { id: "other", name: "Other", skillsDir: ".agents/skills", globalSkillsDir: null }]],
    ["relative-folder", [...complete, agent("other", { globalSkillsDir: ".other/skills" })]],
    ["parent-project-folder", [...complete, agent("other", { projectSkillsDir: "../skills" })]],
    ["windows-project-folder", [...complete, agent("other", { projectSkillsDir: "C:\\skills" })]],
    ["other-version", complete, { version: "98.0.0" }],
    ["unknown-detection", complete, { detected: ["unknown"] }],
    ["profile-folders-read-too-early", complete, { reads: "const early=[process.env.CLAUDE_CONFIG_DIR,process.env.CODEX_HOME],reads=()=>early" }],
  ];
  for (const [name, agents, options] of refused) {
    await use(name, agents, options);
    await assert.rejects(getCompatibility(), /bundle signature changed/, name);
  }

  // The server refuses its own local paths by this answer, so a parser that is
  // missing or stops recognizing them must not pass as "not local".
  await use("no-parser", complete);
  await assert.rejects(parseUpstreamSource("owner/repo"), /bundle signature changed/);
  await use("permissive-parser", complete, { parser: 'export const parseSource=()=>({type:"github"});' });
  await assert.rejects(parseUpstreamSource("owner/repo"), /bundle signature changed/);
  await use("renamed-parser-field", complete, { parser:
    'export const parseSource=(source)=>/^(\\.|\\/|[A-Z]:)/i.test(source)?{type:"local",url:source}:{type:"github",repoUrl:"https://github.com/"+source};' });
  await assert.rejects(parseUpstreamSource("owner/repo"), /bundle signature changed/);
});

test("server source subprocess cannot inherit application credentials or Node hooks", async () => {
  const home = await mkdtemp(join(tmpdir(), "equip-isolated-home-"));
  const env = sourceProcessEnvironment(home, {
    ...process.env,
    EQUIP_SOURCE_ENV_PROBE: "test-only",
    GITHUB_TOKEN: "test-only",
    SUPABASE_SECRET_KEY: "test-only",
    SSH_AUTH_SOCK: "test-only",
    NODE_OPTIONS: "--require /does-not-exist/test-only.js",
  });
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "-e",
      'process.stdout.write(JSON.stringify({home:process.env.HOME, inherited:["EQUIP_SOURCE_ENV_PROBE","GITHUB_TOKEN","SUPABASE_SECRET_KEY","SSH_AUTH_SOCK","NODE_OPTIONS"].filter(k=>process.env[k]), gitConfig:process.env.GIT_CONFIG_GLOBAL, interactive:process.env.GIT_TERMINAL_PROMPT}))',
    ],
    { env },
  );
  const result = JSON.parse(stdout);
  assert.deepEqual(result.inherited, []);
  assert.equal(result.home, home);
  assert.equal(result.gitConfig, join(home, ".gitconfig"));
  assert.equal(result.interactive, "0");
});

test("local source resolution captures the complete immutable folder", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "equip-source-test-"));
  const root = join(sandbox, "skill");
  process.env.EQUIP_SOURCE_CACHE = join(sandbox, "cache");
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "references"));
  await mkdir(join(root, "node_modules/fixture"), { recursive: true });
  await writeFile(
    join(root, "SKILL.md"),
    "---\nname: source-test\ndescription: Complete source\ncompatibility: Requires Node 24\nmetadata:\n  author: Nested Author\nrequirements:\n  - git\n---\n# Source\n",
  );
  await writeFile(join(root, "scripts/run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(root, "references/info.txt"), "reference");
  await writeFile(
    join(root, "node_modules/fixture/data.bin"),
    Buffer.from([0xff, 0xfe, 0x00]),
  );
  const first = await resolveSkill(root);
  const second = await resolveSkill(root);
  assert.equal(first.name, "source-test");
  assert.equal(first.author, "Nested Author");
  assert.equal(first.revision, second.revision);
  assert.deepEqual(first.files.map((f) => f.path).sort(), [
    "SKILL.md",
    "node_modules/fixture/data.bin",
    "references/info.txt",
    "scripts/run.sh",
  ]);
  assert.equal(
    first.files.find((file) => file.path.endsWith("data.bin"))?.encoding,
    "base64",
  );
  assert.deepEqual(first.requirements, ["git", "Requires Node 24"]);
});

test("agent detection uses upstream global definitions and installation markers", async () => {
  const home = await mkdtemp(join(tmpdir(), "equip-agents-test-"));
  const hostConfig = await mkdtemp(join(tmpdir(), "equip-host-config-"));
  const codex = join(home, "custom-codex");
  const claude = join(home, "custom-claude");
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousCodex = process.env.CODEX_HOME;
  const previousClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CODEX_HOME = codex;
  process.env.CLAUDE_CONFIG_DIR = claude;
  process.env.XDG_CONFIG_HOME = hostConfig;
  await mkdir(codex);
  await mkdir(claude);
  await mkdir(join(home, ".codex"));
  await mkdir(join(home, ".claude"));
  await mkdir(join(hostConfig, "opencode"));
  try {
    const compatibility = await getCompatibility(home);
    assert.equal(
      compatibility.agents.find((agent) => agent.id === "codex")?.globalPath,
      join(home, ".agents/skills"),
    );
    assert.equal(
      compatibility.agents.find((agent) => agent.id === "claude-code")
        ?.globalPath,
      join(home, ".claude/skills"),
    );
    assert.equal(
      compatibility.agents.find((agent) => agent.id === "codex")?.name,
      "Codex",
    );
    assert.ok(
      compatibility.agents
        .filter((agent) => agent.globalPath)
        .every(
          (agent) =>
            agent.globalPath === home ||
            agent.globalPath.startsWith(`${home}${sep}`),
        ),
    );
    const detected = await getDetectedAgents(home);
    assert.ok(detected.some((agent) => agent.id === "codex"));
    assert.ok(detected.some((agent) => agent.id === "claude-code"));
    assert.ok(!detected.some((agent) => agent.id === "universal"));
    assert.ok(!detected.some((agent) => agent.id === "opencode"));
  } finally {
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    if (previousCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodex;
    if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaude;
  }
});

test("upstream parser accepts SSH source syntax", async () => {
  const parsed = (await parseUpstreamSource(
    "git@github.com:vercel-labs/agent-skills.git",
  )) as { type?: string; url?: string };
  assert.equal(parsed.type, "git");
  assert.match(parsed.url ?? "", /vercel-labs\/agent-skills/);
  for (const local of ["/etc", "./skill", "../skill", ".", "github:/etc", "github:./skill", "C:\\skill"])
    assert.equal((await parseUpstreamSource(local)).type, "local", local);
});

test(
  "live upstream executable installs a public repository skill",
  { timeout: 120_000 },
  async () => {
    const resolved = await resolveSkill(
      "vercel-labs/agent-skills",
      "vercel-react-best-practices",
      { isolate: true },
    );
    assert.equal(resolved.name, "vercel-react-best-practices");
    assert.ok(resolved.files.some((file) => file.path === "SKILL.md"));
    assert.ok(resolved.revision.length >= 40);
  },
);

test("compatibility hot-loads an atomically promoted managed package path", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "equip-runtime-test-"));
  const modules = join(sandbox, "node_modules");
  await mkdir(modules);
  await cp(resolve("node_modules/skills"), join(modules, "skills"), {
    recursive: true,
  });
  for (const dependency of Object.keys(JSON.parse(await readFile(resolve("node_modules/skills/package.json"), "utf8")).dependencies))
    await cp(resolve("node_modules", dependency), join(modules, dependency), { recursive: true });
  const packageFile = join(modules, "skills/package.json");
  const original = JSON.parse(await readFile(packageFile, "utf8"));
  process.env.EQUIP_SKILLS_ROOT = join(modules, "skills");
  const before = await getCompatibility(join(sandbox, "home-a"));
  const promoted = `${original.version}-promoted`;
  const library = join(modules, "skills/dist/_chunks/pipeline.mjs");
  await writeFile(library, (await readFile(library, "utf8")).replace(`version = "${original.version}"`, `version = "${promoted}"`));
  await writeFile(packageFile, JSON.stringify({ ...original, version: promoted }));
  const after = await getCompatibility(join(sandbox, "home-a"));
  assert.equal(before.version, original.version);
  assert.equal(after.version, promoted);
  delete process.env.EQUIP_SKILLS_ROOT;
});
