import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { syncLocalSkills, type LocalPublication } from "../cli/local.ts";
import type { DesiredState, Skill, SkillFile } from "../shared/types.ts";

function skill(name: string, content: string, revision: string): Skill {
  return {
    id: `skill-${name}`,
    name,
    title: name,
    description: "Fixture",
    author: "test",
    source: "test",
    kind: "custom",
    category: "Test",
    icon: "",
    color: "",
    selected: true,
    enabled: true,
    autoUpdate: true,
    revision,
    versions: [],
    files: [{ path: "SKILL.md", content }],
    requirements: [],
    targets: [],
    updatedAt: new Date(0).toISOString(),
  };
}

function desired(skills: Skill[]): DesiredState {
  return { generation: 1, skills, resolutions: {}, localSync: true };
}

function fileHashes(files: SkillFile[]) {
  return Object.fromEntries(files.map((file) => [
    file.path,
    `${file.mode ?? 0o644}:${createHash("sha256")
      .update(Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8"))
      .digest("hex")}`,
  ]));
}

function contents(name: string, body: string) {
  return `---\nname: ${name}\ndescription: Fixture\n---\n\n${body}\n`;
}

async function localFolder(root: string, directory: string, name: string, body: string) {
  const path = join(root, directory);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "SKILL.md"), contents(name, body));
  return path;
}

test("retained retired folders remain local without being automatically republished", async t => {
  const root = await mkdtemp(join(tmpdir(), "equip-local-retired-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "equip");
  const target = join(root, "codex");
  const folder = await localFolder(target, "retired", "retired", "# Retained local edit");
  const unrelated = await localFolder(target, "new", "new", "# New skill");
  const publications: LocalPublication[] = [];
  const result = await syncLocalSkills(home, [{ id: "codex", path: target }], {
    ...desired([]), retiredSkills: [{ id: "old-retired", name: "retired", revision: "old-r1" }],
  }, async publication => {
    publications.push(publication);
    return { id: "new-id", revision: "new-r1", changed: true };
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(publications.map(publication => publication.name), ["new"]);
  assert.equal(await readFile(join(folder, "SKILL.md"), "utf8"), contents("retired", "# Retained local edit"));
  assert.equal(await readFile(join(unrelated, "SKILL.md"), "utf8"), contents("new", "# New skill"));
});

test("rw changes are neither local publications nor divergent copies, while executable edits publish", async t => {
  const root = await mkdtemp(join(tmpdir(), "equip-local-permissions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "state"), target = join(root, "codex");
  const path = await localFolder(target, "demo", "demo", "# Same contents");
  const remote = skill("demo", contents("demo", "# Same contents"), "published-r1");
  const publications: LocalPublication[] = [];
  const publish = async (p: LocalPublication) => { publications.push(p); return { id: remote.id, revision: "published-r2", changed: true }; };
  await chmod(join(path, "SKILL.md"), 0o664);
  await syncLocalSkills(home, [{ id: "codex", path: target }], desired([remote]), publish);
  assert.equal(publications.length, 0);
  await chmod(join(path, "SKILL.md"), 0o600);
  await syncLocalSkills(home, [{ id: "codex", path: target }], desired([remote]), publish);
  assert.equal(publications.length, 0);
  await chmod(join(path, "SKILL.md"), 0o755);
  await syncLocalSkills(home, [{ id: "codex", path: target }], desired([remote]), publish);
  assert.equal(publications.length, 1);
  await chmod(join(path, "SKILL.md"), 0o700);
  await syncLocalSkills(home, [{ id: "codex", path: target }], desired([remote]), publish);
  assert.equal(publications.length, 1);
  const other = await localFolder(join(root, "claude"), "copy", "new-skill", "# Same new skill");
  const first = await localFolder(target, "new-skill", "new-skill", "# Same new skill");
  await chmod(join(first, "SKILL.md"), 0o600);
  await chmod(join(other, "SKILL.md"), 0o664);
  const result = await syncLocalSkills(home, [{ id: "codex", path: target }, { id: "claude-code", path: join(root, "claude") }], desired([remote]), publish);
  assert.deepEqual(result.errors, []);
  assert.equal(publications.filter(p => p.name === "new-skill").length, 1);
});

test("an unrelated profile ledger entry is not borrowed as the base for an unknown local copy", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "equip-local-reconcile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "equip");
  const target = join(root, "new-computer");
  const localPath = await localFolder(target, "demo", "demo", "# New computer edit");
  const remote = skill("demo", contents("demo", "# Published"), "remote-r2");
  const otherPath = join(root, "other-computer", "demo");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "ledger.json"), JSON.stringify({
    installs: {
      "skill-demo:codex:work:": {
        skillId: remote.id,
        path: otherPath,
        revision: "other-profile-r1",
        files: fileHashes(remote.files),
      },
    },
  }));
  const publications: LocalPublication[] = [];

  await syncLocalSkills(home, [{ id: "codex", path: target, profile: "personal" }], desired([remote]), async (publication) => {
    publications.push(publication);
    return { id: remote.id, revision: "published-r3", changed: true };
  });

  assert.equal(publications.length, 1);
  assert.equal(publications[0].sourcePath, await realpath(localPath));
  assert.equal(publications[0].baseRevision, undefined);
});

test("a local edit uses the installed copy's latest ledger revision after a dashboard update", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "equip-local-reconcile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "equip");
  const target = join(root, "codex");
  const localPath = await localFolder(target, "demo", "demo", "# Device edit");
  const dashboardFiles = [{ path: "SKILL.md", content: contents("demo", "# Dashboard update") }];
  const remote = { ...skill("demo", dashboardFiles[0].content, "dashboard-r2"), files: dashboardFiles };
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "local-skills.json"), JSON.stringify({
    [localPath]: { name: "demo", hash: "stale-local-hash", revision: "seen-r1" },
  }));
  await writeFile(join(home, "ledger.json"), JSON.stringify({
    installs: {
      "skill-demo:codex:default:": {
        skillId: remote.id,
        path: localPath,
        canonicalPath: localPath,
        revision: "dashboard-r2",
        files: fileHashes(dashboardFiles),
      },
    },
  }));
  const publications: LocalPublication[] = [];

  await syncLocalSkills(home, [{ id: "codex", path: target, profile: "default" }], desired([remote]), async (publication) => {
    publications.push(publication);
    return { id: remote.id, revision: "device-r3", changed: true };
  });

  assert.equal(publications.length, 1);
  assert.equal(publications[0].baseRevision, "dashboard-r2");
  assert.match(publications[0].files[0].content, /# Device edit/);
});

test("different preexisting folders with the same new skill name wait for review before publishing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "equip-local-reconcile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "equip");
  const firstRoot = join(root, "codex");
  const secondRoot = join(root, "claude");
  const first = await localFolder(firstRoot, "first-folder", "shared-name", "# First copy");
  const second = await localFolder(secondRoot, "second-folder", "shared-name", "# Second copy");
  const publications: LocalPublication[] = [];

  const result = await syncLocalSkills(
    home,
    [{ id: "codex", path: firstRoot }, { id: "claude-code", path: secondRoot }],
    desired([]),
    async (publication) => {
      publications.push(publication);
      return { id: "skill-shared-name", revision: "published-r1", changed: true };
    },
  );

  assert.deepEqual(publications, []);
  assert.deepEqual(result.errors, ["shared-name: different local copies need review."]);
  assert.equal(await readFile(join(first, "SKILL.md"), "utf8"), contents("shared-name", "# First copy"));
  assert.equal(await readFile(join(second, "SKILL.md"), "utf8"), contents("shared-name", "# Second copy"));
});

test("every edit that stays unpublished names its skill, whatever its folder is called", async (t) => {
  const failures: Record<string, (path: string, root: string) => Promise<unknown>> = {
    "blank description": path => writeFile(join(path, "SKILL.md"), contents("subject", "# Edited").replace("Fixture", "")),
    "unreadable frontmatter": path => writeFile(join(path, "SKILL.md"), "# No frontmatter"),
    "missing SKILL.md": path => rm(join(path, "SKILL.md")),
    "refused by Equip": path => writeFile(join(path, "SKILL.md"), contents("subject", "# Refused")),
    "two different edits": async (path, root) => {
      await writeFile(join(path, "SKILL.md"), contents("subject", "# Edited"));
      await localFolder(root, "zz-copy", "subject", "# Edited differently");
    },
  };
  for (const folder of ["subject", "other-folder"]) for (const [failure, edit] of Object.entries(failures))
    await t.test(`${failure} in ${folder}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "equip-local-unpublished-"));
      try {
        const home = join(root, "equip"), target = join(root, "codex");
        const path = await localFolder(target, folder, "subject", "# Original");
        await localFolder(target, "valid", "valid", "# Original");
        let skills: Skill[] = [];
        const publish = async (publication: LocalPublication) => {
          const content = publication.files[0].content;
          if (content.includes("# Refused")) throw new Error("The Equip revision changed.");
          const revision = createHash("sha256").update(content).digest("hex");
          skills = [...skills.filter(item => item.name !== publication.name), skill(publication.name, content, revision)];
          return { id: `skill-${publication.name}`, revision, changed: true };
        };
        const sync = () => syncLocalSkills(home, [{ id: "codex", path: target }], desired(skills), publish);
        assert.deepEqual((await sync()).unpublished, []);
        await edit(path, target);
        await localFolder(target, "valid", "valid", "# Edited");
        const { errors, unpublished } = await sync();
        assert.ok(errors.length);
        assert.ok(unpublished.includes("subject"), JSON.stringify(unpublished));
        assert.ok(!unpublished.includes("valid"), JSON.stringify(unpublished));
      } finally { await rm(root, { recursive: true, force: true }); }
    });
});
