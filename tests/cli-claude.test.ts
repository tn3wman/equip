import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { claudePlugin, claudeRepository, publishClaudePlugin, saveClaudePlugin, type GitHub } from "../cli/claude.ts";
import type { DesiredState, SkillFile } from "../shared/types.ts";

const repository = "owner/skills";
const skill = (name: string, revision: string, files: SkillFile[] = []) => ({
  name, revision, files: [{ path: "SKILL.md", content: `---\nname: ${name}\n---\n${revision}\n` }, ...files],
});
const desired = (...skills: ReturnType<typeof skill>[]) => ({ generation: 1, skills, resolutions: {} }) as unknown as DesiredState;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "equip-claude-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), remote = join(root, "remote.git");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "--quiet", "--bare", "--initial-branch=main", remote);
  const visits = { count: 0, status: 404 };
  const from: GitHub = { anonymousStatus: async () => { visits.count++; return visits.status; }, remote: () => remote };
  await saveClaudePlugin(home, { repository });
  return {
    root, home, visits, from,
    publish: (state: DesiredState) => publishClaudePlugin(home, state, from),
    commits: () => { try { return Number(git("-C", remote, "rev-list", "--count", "main")); } catch { return 0; } },
    files: () => git("-C", remote, "ls-tree", "-r", "--name-only", "main").split("\n"),
    show: (path: string) => git("-C", remote, "show", `main:${path}`),
    mode: (path: string) => git("-C", remote, "ls-tree", "main", path).split(" ")[0],
    /** Commits files someone else put in the repository. */
    seed: async (write: (work: string) => Promise<void>) => {
      const work = join(root, "seed");
      git("clone", "--quiet", remote, work);
      await write(work);
      git("-C", work, "add", "--all");
      git("-C", work, "commit", "--quiet", "--message", "seed");
      git("-C", work, "push", "--quiet", "origin", "HEAD:main");
    },
  };
}

test("the enabled skills become one plugin, and only a change contacts GitHub again", async t => {
  const f = await setup(t);
  await f.seed(work => writeFile(join(work, "README.md"), "mine\n"));
  const alpha = skill("alpha", "1", [
    { path: ".gitignore", content: "data/\n" },
    { path: "data/kept.bin", content: Buffer.from([0, 255, 13, 10]).toString("base64"), encoding: "base64" },
    { path: "scripts/run.sh", content: "#!/bin/sh\r\n", mode: 0o755 },
  ]);
  assert.equal(await f.publish(desired(alpha, skill("beta", "1"))), undefined);
  assert.deepEqual(f.files(), [
    ".claude-plugin/marketplace.json", "README.md", "plugins/equip/.claude-plugin/plugin.json",
    "plugins/equip/skills/alpha/.gitignore", "plugins/equip/skills/alpha/SKILL.md",
    "plugins/equip/skills/alpha/data/kept.bin", "plugins/equip/skills/alpha/scripts/run.sh",
    "plugins/equip/skills/beta/SKILL.md",
  ]);
  assert.equal(f.mode("plugins/equip/skills/alpha/scripts/run.sh"), "100755");
  assert.equal(f.mode("plugins/equip/skills/alpha/SKILL.md"), "100644");
  assert.deepEqual(JSON.parse(f.show(".claude-plugin/marketplace.json")).plugins.map((p: any) => [p.name, p.source]), [["equip", "./plugins/equip"]]);

  await f.publish(desired(skill("beta", "1"), alpha));
  assert.equal(f.visits.count, 1);
  assert.equal(f.commits(), 2);

  // Beta was removed or disabled in Equip, and alpha has a new revision.
  await f.publish(desired(skill("alpha", "2")));
  assert.deepEqual(f.files().filter(path => path.includes("/skills/")), ["plugins/equip/skills/alpha/SKILL.md"]);
  assert.match(f.show("plugins/equip/skills/alpha/SKILL.md"), /2$/);
  assert.equal(f.show("README.md"), "mine");
  assert.equal(f.commits(), 3);
});

test("nothing is pushed unless GitHub confirms strangers can't see the repository", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  for (const [status, reason] of [[200, /is public/], [403, /could not confirm/]] as const) {
    f.visits.status = status;
    assert.match(await f.publish(state) ?? "", reason);
    assert.match((await claudePlugin(f.home))?.error ?? "", reason);
    assert.equal(f.commits(), 0);
  }
  f.visits.status = 404;
  assert.equal(await f.publish(state), undefined);
  assert.equal((await claudePlugin(f.home))?.error, undefined);
  assert.equal(f.commits(), 1);

  // Made public later: the next change stays here.
  f.visits.status = 200;
  assert.match(await f.publish(desired(skill("alpha", "2"))) ?? "", /is public/);
  assert.equal(f.commits(), 1);
});

test("a repository that holds someone else's marketplace is left alone", async t => {
  const f = await setup(t);
  await f.seed(async work => {
    await mkdir(join(work, ".claude-plugin"));
    await writeFile(join(work, ".claude-plugin", "marketplace.json"), '{"name":"theirs"}');
  });
  assert.match(await f.publish(desired(skill("alpha", "1"))) ?? "", /already holds another plugin marketplace/);
  assert.equal(f.commits(), 1);
});

test("a link inside the repository can't move the written files outside it", { skip: process.platform === "win32" }, async t => {
  const f = await setup(t);
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await f.seed(work => symlink(outside, join(work, "plugins")));
  assert.equal(await f.publish(desired(skill("alpha", "1"))), undefined);
  assert.deepEqual(await readdir(outside), []);
  assert.ok(f.files().includes("plugins/equip/skills/alpha/SKILL.md"));
});

test("stopping during a push stays stopped, and a failed push is tried again", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  const broken = { ...f.from, remote: () => join(f.root, "absent.git") };
  assert.match(await publishClaudePlugin(f.home, state, broken) ?? "", /git clone failed for owner\/skills/);
  assert.equal(await f.publish(state), undefined);
  assert.equal(f.commits(), 1);

  const stopping = { ...f.from, anonymousStatus: async () => { await saveClaudePlugin(f.home, undefined); return 404; } };
  await publishClaudePlugin(f.home, desired(skill("alpha", "2")), stopping);
  assert.equal(await claudePlugin(f.home), undefined);
});

test("a repository is named as owner/repo or its GitHub address", () => {
  for (const value of ["owner/skills", "https://github.com/owner/skills", "https://github.com/owner/skills.git"])
    assert.equal(claudeRepository(value), "owner/skills");
  for (const value of ["skills", "https://example.test/owner/skills", "owner/..", "--upload-pack=x/y", "owner/a b"])
    assert.throws(() => claudeRepository(value), /owner\/repo/);
});
