import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { claudePluginStatus, claudeRepository, firstPublish, gitHubToken, isGitHubAddress, publishClaudePlugin, stopClaudePlugin, type GitHub } from "../cli/claude.ts";
import type { DesiredState, SkillFile } from "../shared/types.ts";

const repository = "owner/skills", deviceId = "device-1";
const skill = (name: string, revision: string, files: SkillFile[] = []) => ({
  name, revision, files: [{ path: "SKILL.md", content: `---\nname: ${name}\n---\n${revision}\n` }, ...files],
});
const desired = (...skills: ReturnType<typeof skill>[]) => ({ generation: 1, skills, resolutions: {} }) as unknown as DesiredState;

async function setup(t: TestContext, branch = "main") {
  const root = await mkdtemp(join(tmpdir(), "equip-claude-test-"));
  const home = join(root, "home"), remote = join(root, "remote.git"), config = join(root, "gitconfig");
  // The computer running the tests has Git settings of its own.
  const before = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  await writeFile(config, "");
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" });
  t.after(async () => {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const bytes = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { stdio: ["ignore", "pipe", "ignore"] });
  const git = (...args: string[]) => bytes(...args).toString("utf8").trim();
  const bare = (path: string) => git("init", "--quiet", "--bare", `--initial-branch=${branch}`, path);
  const commits = (path = remote) => { try { return Number(git("-C", path, "rev-list", "--count", "--all")); } catch { return 0; } };
  bare(remote);
  const visits = { count: 0, status: 200, visibility: "private" };
  const main = (path = remote) => { try { return git("--git-dir", path, "rev-parse", "--verify", `refs/heads/${branch}`); } catch { return undefined; } };
  /** Pull requests asked for, with where the default branch stood at the time. */
  const proposed: Array<{ head: string; base: string; at?: string }> = [];
  const pulls = { status: 201, body: {} as object };
  const from: GitHub = {
    api: async (path, body: any) => {
      if (!body) { visits.count++; assert.equal(path.split("/").length, 2); return { status: visits.status, body: { visibility: visits.visibility } }; }
      assert.match(path, /\/pulls$/);
      proposed.push({ head: git("--git-dir", remote, "rev-parse", body.head), base: body.base, at: main() });
      return pulls;
    },
    remote: () => remote,
  };
  /** A repository published to before, with nothing recorded about it. */
  const choose = async () => {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "claude-plugin.json"), JSON.stringify({ id: "chosen", repository, deviceId }));
  };
  await choose();
  return {
    root, home, remote, config, visits, from, bare, commits, choose, refs: () => git("--git-dir", remote, "for-each-ref"), main, proposed, pulls,
    publish: (state: DesiredState, device = deviceId) => publishClaudePlugin(home, device, state, { from }),
    first: async (state: DesiredState, options: { device?: string; repo?: string; from?: GitHub } = {}) =>
      publishClaudePlugin(home, options.device ?? deviceId, state, { first: await firstPublish(home, options.repo ?? repository), from: options.from ?? from }),
    files: () => git("-C", remote, "ls-tree", "-r", "--name-only", branch).split("\n"),
    show: (path: string) => git("-C", remote, "show", `${branch}:${path}`),
    blob: (path: string) => bytes("-C", remote, "cat-file", "blob", `${branch}:${path}`),
    mode: (path: string) => git("-C", remote, "ls-tree", branch, path).split(" ")[0],
    /** Commits files someone else put in the repository. */
    seed: async (write: (work: string) => Promise<void>) => {
      const work = join(root, "seed");
      git("clone", "--quiet", remote, work);
      await write(work);
      git("-C", work, "add", "--all");
      git("-C", work, "commit", "--quiet", "--message", "seed");
      git("-C", work, "push", "--quiet", "origin", `HEAD:${branch}`);
    },
  };
}

test("the enabled skills become one plugin, and only a change contacts GitHub again", async t => {
  const f = await setup(t);
  await f.seed(async work => {
    await writeFile(join(work, "README.md"), "mine\n");
    await writeFile(join(work, ".gitattributes"), "* text eol=lf\n");
  });
  const alpha = skill("alpha", "1", [
    { path: ".gitattributes", content: "* text\n" },
    { path: ".gitignore", content: "data/\n" },
    { path: "data/kept.bin", content: Buffer.from([0, 255, 13, 10]).toString("base64"), encoding: "base64" },
    { path: "scripts/run.sh", content: "#!/bin/sh\r\n", mode: 0o755 },
  ]);
  assert.equal(await f.publish(desired(alpha, skill("beta", "1"))), undefined);
  assert.deepEqual(f.files(), [
    ".claude-plugin/marketplace.json", ".gitattributes", "README.md", "plugins/equip/.claude-plugin/plugin.json",
    "plugins/equip/skills/alpha/.gitattributes", "plugins/equip/skills/alpha/.gitignore", "plugins/equip/skills/alpha/SKILL.md",
    "plugins/equip/skills/alpha/data/kept.bin", "plugins/equip/skills/alpha/scripts/run.sh",
    "plugins/equip/skills/beta/SKILL.md",
  ]);
  assert.deepEqual(f.blob("plugins/equip/skills/alpha/data/kept.bin"), Buffer.from([0, 255, 13, 10]));
  assert.deepEqual(f.blob("plugins/equip/skills/alpha/scripts/run.sh"), Buffer.from("#!/bin/sh\r\n"));
  assert.equal(f.mode("plugins/equip/skills/alpha/scripts/run.sh"), "100755");
  assert.equal(f.mode("plugins/equip/skills/alpha/SKILL.md"), "100644");
  assert.deepEqual(JSON.parse(f.show(".claude-plugin/marketplace.json")).plugins.map((p: any) => [p.name, p.source]), [["equip", "./plugins/equip"]]);

  await f.publish(desired(skill("beta", "1"), alpha));
  assert.equal(f.visits.count, 1);
  assert.equal(f.commits(), 2);

  // A followed branch keeps its name as the revision while its files change.
  await f.publish(desired(alpha, { ...skill("beta", "1"), files: skill("beta", "moved").files }));
  assert.match(f.show("plugins/equip/skills/beta/SKILL.md"), /moved$/);

  // Beta was removed or disabled in Equip, and alpha has a new revision.
  await f.publish(desired(skill("alpha", "2")));
  assert.deepEqual(f.files().filter(path => path.includes("/skills/")), ["plugins/equip/skills/alpha/SKILL.md"]);
  assert.match(f.show("plugins/equip/skills/alpha/SKILL.md"), /2$/);
  assert.equal(f.show("README.md"), "mine");
  assert.equal(f.commits(), 4);
});

test("nothing is pushed unless GitHub confirms the repository is private", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  for (const [status, visibility, reason] of [[200, "public", /is public/], [200, "internal", /is internal/], [404, "private", /could not confirm/], [403, "private", /could not confirm/]] as const) {
    Object.assign(f.visits, { status, visibility });
    assert.match(await f.publish(state) ?? "", reason);
    assert.match((await claudePluginStatus(f.home)).error ?? "", reason);
    assert.equal(f.commits(), 0);
    await f.choose();
  }
  Object.assign(f.visits, { status: 200, visibility: "private" });
  assert.equal(await f.publish(state), undefined);
  assert.equal((await claudePluginStatus(f.home)).error, undefined);
  assert.equal(f.commits(), 1);

  // Made public later: the next change stays here.
  f.visits.visibility = "public";
  assert.match(await f.publish(desired(skill("alpha", "2"))) ?? "", /is public/);
  assert.equal(f.commits(), 1);
});

const folder = async (work: string, path: string, files: Record<string, string>) => {
  await mkdir(join(work, path), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(work, path, name), content);
};
const marketplace = (name: string, ...sources: string[]) => JSON.stringify({ name, owner: { name: "Equip" }, plugins: sources.map(source => ({ name: "equip", source })) });
const occupied: Array<[string, (work: string) => Promise<unknown>]> = [
  ["another marketplace", work => folder(work, ".claude-plugin", { "marketplace.json": marketplace("theirs", "./plugins/equip") })],
  ["a marketplace with the same name", work => folder(work, ".claude-plugin", { "marketplace.json": marketplace("equip-skills", "./elsewhere") })],
  ["another author's marketplace with the same name", work => folder(work, ".claude-plugin", { "marketplace.json": marketplace("equip-skills", "./plugins/equip").replace("Equip", "Someone") })],
  ["another plugin in a marketplace with the same name", work => folder(work, ".claude-plugin", { "marketplace.json": marketplace("equip-skills", "./plugins/equip").replace('"equip"', '"personal"') })],
  ["a different plugin where Equip's goes", async work => {
    await folder(work, ".claude-plugin", { "marketplace.json": marketplace("equip-skills", "./plugins/equip") });
    await folder(work, "plugins/equip/.claude-plugin", { "plugin.json": '{"name":"personal"}' });
  }],
  ["a second plugin in the marketplace", work => folder(work, ".claude-plugin", { "marketplace.json": marketplace("equip-skills", "./plugins/equip", "./plugins/theirs") })],
  ["an unreadable marketplace", work => folder(work, ".claude-plugin", { "marketplace.json": "{" })],
  ["a marketplace that isn't an object", work => folder(work, ".claude-plugin", { "marketplace.json": "null" })],
  ["a folder where the marketplace file goes", work => folder(work, ".claude-plugin/marketplace.json", { "theirs.txt": "x" })],
  ["its own equip plugin", work => folder(work, "plugins/equip", { "theirs.txt": "x" })],
  ["a file named plugins", work => writeFile(join(work, "plugins"), "x")],
  ["a file named .claude-plugin", work => writeFile(join(work, ".claude-plugin"), "x")],
  ...process.platform === "win32" ? [] : [["a link named plugins", work => symlink("elsewhere", join(work, "plugins"))] as [string, (work: string) => Promise<unknown>]],
];
for (const [what, write] of occupied) test(`a repository that already has ${what} is left alone`, async t => {
  const f = await setup(t);
  await f.seed(async work => { await write(work); });
  const before = f.files();
  assert.match(await f.publish(desired(skill("alpha", "1"))) ?? "", /already has its own/);
  assert.equal(f.commits(), 1);
  assert.deepEqual(f.files(), before);
});

test("other files beside Equip's own are kept", async t => {
  const f = await setup(t);
  await f.seed(async work => {
    await folder(work, ".claude-plugin", { "notes.md": "theirs" });
    await folder(work, "plugins/theirs", { "file.txt": "theirs" });
  });
  for (const revision of ["1", "2"]) {
    assert.equal(await f.publish(desired(skill("alpha", revision))), undefined);
    assert.equal(f.show(".claude-plugin/notes.md"), "theirs");
    assert.equal(f.show("plugins/theirs/file.txt"), "theirs");
  }
});

test("Git settings can't send the push to another repository", async t => {
  const f = await setup(t);
  const other = join(f.root, "other.git");
  f.bare(other);
  const slashes = (path: string) => path.replaceAll("\\", "/");
  const from = { ...f.from, remote: () => slashes(f.remote) };
  const elsewhere = `[url "${slashes(other)}"]\n\t`, here = `[url "${slashes(f.remote)}"]\n\t`;
  for (const config of [
    `${elsewhere}pushInsteadOf = ${slashes(f.remote)}\n`,
    `${elsewhere}insteadOf = ${slashes(f.remote)}\n`,
    // Pushes stay, but the repository's present contents would be read from the other one.
    `${elsewhere}insteadOf = ${slashes(f.remote)}\n${here}pushInsteadOf = ${slashes(f.remote)}\n`,
  ]) {
    await writeFile(f.config, config);
    await f.choose();
    assert.match(await publishClaudePlugin(f.home, deviceId, desired(skill("alpha", "1")), { from }) ?? "", /to another address/, config);
    assert.equal(f.commits(other), 0);
    assert.equal(f.commits(), 0);
  }

  for (const url of ["https://github.com/Owner/skills.git", "https://me@github.com/owner/skills", "git@github.com:owner/skills.git", "ssh://git@github.com/owner/skills.git", "ssh://git@ssh.github.com:443/owner/skills.git"])
    assert.ok(isGitHubAddress(url, repository), url);
  for (const url of ["https://github.com/owner/skills-public.git", "https://github.com/x/owner/skills", "https://github.com.example.test/owner/skills", "https://example.test/github.com/owner/skills", "git@example.test:owner/skills.git", "git@github.com:other/skills.git", "git@github.com:443/owner/skills.git",
    "https://example.test?@github.com/owner/skills.git", "https://example.test#@github.com/owner/skills.git", "https://example.test\\@github.com/owner/skills.git", "https://github.com:8443/owner/skills.git", "http://github.com/owner/skills.git"])
    assert.ok(!isGitHubAddress(url, repository), url);
});

test("a computer connected again publishes nothing until it is asked again", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  assert.equal(await f.publish(state), undefined);
  for (const again of [state, desired(skill("alpha", "2"))]) {
    assert.match(await f.publish(again, "device-2") ?? "", /was connected again/);
    assert.match((await claudePluginStatus(f.home)).error ?? "", /was connected again/);
  }
  assert.equal(f.commits(), 1);
  assert.equal(await f.first(desired(skill("alpha", "2")), { device: "device-2" }), undefined);
  assert.equal(await f.publish(desired(skill("alpha", "2")), "device-2"), undefined);
  assert.equal(f.commits(), 2);
});

const unsafe: Array<[string, string]> = [
  ["alpha", "../../../../.claude-plugin/marketplace.json"], ["../../../.claude-plugin", "marketplace.json"], ["..", "x"], ["alpha/beta", "x"],
  ["alpha", "/x"], ["alpha", "a//x"], ["alpha", "./x"], ["alpha", "..\\x"], ["alpha", "sub/.git/HEAD"], ["alpha", "sub/.GIT"],
];
test("a file that would leave its skill's folder, or that Git reserves, is named and nothing is pushed", async t => {
  const f = await setup(t);
  for (const [name, path] of unsafe) {
    await f.choose();
    assert.match(await f.publish(desired({ name, revision: "1", files: [{ path, content: "x" }] }, skill("beta", "1"))) ?? "", /has a file that can't be published/, `${name} ${path}`);
  }
  assert.equal(f.commits(), 0);
  await f.choose();
  assert.equal(await f.publish(desired(skill("alpha", "1", [{ path: ".github/..notes/.gitignore", content: "x" }]))), undefined);
  assert.ok(f.files().includes("plugins/equip/skills/alpha/.github/..notes/.gitignore"));
});

test("a failure waits before asking GitHub again, and choosing the repository retries at once", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  f.visits.status = 403;
  const first = await f.publish(state);
  f.visits.status = 200;
  assert.equal(await f.publish(state), first);
  assert.equal(f.visits.count, 1);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  assert.equal(await f.publish(state), undefined);
  assert.equal(f.visits.count, 2);
  t.mock.timers.reset();

  f.visits.status = 403;
  assert.match(await f.publish(desired(skill("alpha", "2"))) ?? "", /could not confirm/);
  f.visits.status = 200;
  assert.equal(await f.first(desired(skill("alpha", "2"))), undefined);
  assert.equal((await claudePluginStatus(f.home)).error, undefined);
});

test("a repository replaces the working one only once its first publish has succeeded", async t => {
  const f = await setup(t);
  await f.publish(desired(skill("alpha", "1")));
  const before = await claudePluginStatus(f.home);
  assert.ok(before.commit);
  const looking: GitHub = { ...f.from, api: async (path, body) => {
    // What an interruption here would leave behind.
    assert.deepEqual(await claudePluginStatus(f.home), before);
    return f.from.api(path, body);
  }, remote: () => join(f.root, "absent.git") };
  assert.match(await f.first(desired(skill("alpha", "1")), { repo: "owner/typo", from: looking }) ?? "", /git ls-remote failed for owner\/typo/);
  assert.deepEqual(await claudePluginStatus(f.home), before);

  assert.equal(await f.first(desired(skill("alpha", "1")), { repo: "owner/other" }), undefined);
  const after = await claudePluginStatus(f.home);
  assert.deepEqual([after.repository, after.commit], ["owner/other", before.commit]);
});

test("a stop cancels a first publish that was still waiting, whether or not one was set up", async t => {
  const f = await setup(t);
  for (let round = 0; round < 2; round++) {
    const first = await firstPublish(f.home, repository);
    await stopClaudePlugin(f.home);
    assert.equal(await publishClaudePlugin(f.home, deviceId, desired(skill("alpha", "1")), { first, from: f.from }), undefined);
    assert.deepEqual(await claudePluginStatus(f.home), { repository: null });
    assert.equal(f.visits.count, 0);
    assert.equal(f.commits(), 0);
  }
  assert.equal(await f.first(desired(skill("alpha", "1"))), undefined);
  assert.equal((await claudePluginStatus(f.home)).repository, repository);
});

test("Git that uses a bare repository only when it is named still publishes", async t => {
  const f = await setup(t);
  await writeFile(f.config, "[safe]\n\tbareRepository = explicit\n");
  assert.equal(await f.publish(desired(skill("alpha", "1"))), undefined);
  assert.equal(await f.publish(desired(skill("alpha", "2"))), undefined);
  await writeFile(f.config, "");
  assert.equal(f.commits(), 2);
});

test("two skills with one name are refused instead of mixed", async t => {
  const f = await setup(t);
  assert.match(await f.publish(desired(skill("alpha", "1"), skill("beta", "1"), skill("alpha", "2"))) ?? "", /two enabled skills are named alpha/);
  assert.equal(f.commits(), 0);
});

test("the repository's own default branch is used", async t => {
  const f = await setup(t, "trunk");
  await f.seed(work => writeFile(join(work, "README.md"), "mine\n"));
  assert.equal(await f.publish(desired(skill("alpha", "1"))), undefined);
  assert.ok(f.files().includes("plugins/equip/skills/alpha/SKILL.md"));
  assert.equal(f.show("README.md"), "mine");
  assert.equal(f.proposed[0].base, "trunk");
});

test("choosing the repository again adds no commit when it is already current", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  await f.publish(state);
  const { commit } = await claudePluginStatus(f.home);
  assert.equal(await f.first(state), undefined);
  assert.equal(f.commits(), 1);
  assert.equal((await claudePluginStatus(f.home)).commit, commit);
});

test("stopping during a push stays stopped, and a failed push is tried again", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  const broken = { ...f.from, remote: () => join(f.root, "absent.git") };
  assert.match(await publishClaudePlugin(f.home, deviceId, state, { from: broken }) ?? "", /git ls-remote failed for owner\/skills/);
  await f.choose();
  assert.equal(await f.publish(state), undefined);
  assert.equal(f.commits(), 1);

  const stopping: GitHub = { ...f.from, api: async (path, body) => { await stopClaudePlugin(f.home); return f.from.api(path, body); } };
  assert.equal(await publishClaudePlugin(f.home, deviceId, desired(skill("alpha", "2")), { from: stopping }), undefined);
  assert.deepEqual(await claudePluginStatus(f.home), { repository: null });
  assert.equal(f.commits(), 1);
  await f.choose();
  assert.equal(await publishClaudePlugin(f.home, deviceId, desired(skill("alpha", "2")), { from: { ...stopping, remote: broken.remote } }), undefined);
  assert.deepEqual(await claudePluginStatus(f.home), { repository: null });
  const commits = f.commits();
  assert.equal(await f.publish(desired(skill("alpha", "3"))), undefined);
  assert.equal(f.commits(), commits);
});

test("a damaged saved file neither breaks a sync nor prevents a stop or a new start", async t => {
  const f = await setup(t);
  const state = desired(skill("alpha", "1"));
  await writeFile(join(f.home, "claude-plugin.json"), "{");
  assert.match(await f.publish(state) ?? "", /^Claude apps plugin: .*is damaged/);
  await assert.rejects(claudePluginStatus(f.home), /is damaged\. Run equip claude publish/);
  await stopClaudePlugin(f.home);
  assert.equal(await f.publish(state), undefined);
  assert.equal(f.commits(), 0);
  await writeFile(join(f.home, "claude-plugin.json"), "{");
  assert.equal(await f.first(state), undefined);
  assert.equal((await claudePluginStatus(f.home)).repository, repository);
});

test("a change reaches the default branch as a pull request, which is what Claude syncs", async t => {
  const f = await setup(t);
  await f.publish(desired(skill("alpha", "1")));
  // An empty repository has nothing to open one against.
  assert.equal(f.proposed.length, 0);
  const first = f.main();
  await f.publish(desired(skill("alpha", "2")));
  assert.deepEqual(f.proposed, [{ head: f.main(), base: "main", at: first }]);

  // One was left open by a pass that was interrupted.
  Object.assign(f.pulls, { status: 422, body: { errors: [{ message: "A pull request already exists for owner:equip/publish." }] } });
  assert.equal(await f.publish(desired(skill("alpha", "3"))), undefined);
  const third = f.main();
  assert.equal(f.proposed[1].head, third);

  Object.assign(f.pulls, { status: 403, body: { message: "Resource not accessible" } });
  assert.match(await f.publish(desired(skill("alpha", "4"))) ?? "", /would not open a pull request in owner\/skills \(HTTP 403\)/);
  assert.equal(f.main(), third);
});

test("a branch named equip/publish that Equip didn't make is left alone", async t => {
  for (const [name, state] of [["main", "beside the default branch"], ["equip/publish", "as the default branch"]]) {
    const f = await setup(t, name);
    await f.seed(work => writeFile(join(work, "README.md"), "theirs"));
    const work = join(f.root, "seed");
    if (name === "main") for (const args of [["commit", "--quiet", "--allow-empty", "--message", "unique"], ["push", "--quiet", "origin", "HEAD:refs/heads/equip/publish"]])
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "-C", work, ...args], { stdio: "ignore" });
    const before = f.refs();
    assert.match(await f.publish(desired(skill("alpha", "1"))) ?? "", /already uses the branch equip\/publish/, state);
    assert.equal(f.refs(), before, state);
  }
});

test("a stop at any point of a push keeps the default branch and stays stopped", async t => {
  const f = await setup(t);
  await f.publish(desired(skill("alpha", "1")));
  const first = f.main();
  for (const when of ["asking whether it is private", "opening the pull request"]) {
    await f.choose();
    const stopping: GitHub = { ...f.from, api: async (path, body) => {
      if (Boolean(body) === (when === "opening the pull request")) await stopClaudePlugin(f.home);
      return f.from.api(path, body);
    } };
    assert.equal(await publishClaudePlugin(f.home, deviceId, desired(skill("alpha", "2")), { from: stopping }), undefined, when);
    assert.equal(f.main(), first, when);
    assert.deepEqual(await claudePluginStatus(f.home), { repository: null }, when);
  }
});

test("Git's own GitHub sign-in is used, and a missing one is explained without asking", async t => {
  const f = await setup(t);
  await assert.rejects(gitHubToken("owner/skills/pulls"), /isn't signed in to GitHub/);
  await writeFile(f.config, '[credential "https://github.com"]\n\thelper = "!f() { echo username=someone; echo password=synthetic; }; f"\n');
  assert.equal(await gitHubToken("owner/skills"), "synthetic");
  // Some computers keep one sign-in for each repository.
  await writeFile(f.config, '[credential]\n\tuseHttpPath = true\n\thelper = "!f() { grep -qx path=owner/skills.git && echo username=someone && echo password=only-this; }; f"\n');
  assert.equal(await gitHubToken("owner/skills/pulls"), "only-this");
  await assert.rejects(gitHubToken("owner/other"), /isn't signed in to GitHub/);
});

test("a computer without Git is told so, not told to sign in", async t => {
  const path = process.env.PATH, empty = await mkdtemp(join(tmpdir(), "equip-no-git-"));
  t.after(async () => { process.env.PATH = path; await rm(empty, { recursive: true, force: true }); });
  process.env.PATH = empty;
  await assert.rejects(gitHubToken("owner/skills"), /Git is not installed/);
});

test("a repository is named as owner/repo or its GitHub address", () => {
  for (const value of ["owner/skills", "https://github.com/owner/skills", "https://github.com/owner/skills.git"])
    assert.equal(claudeRepository(value), "owner/skills");
  for (const value of ["skills", "https://example.test/owner/skills", "owner/..", "--upload-pack=x/y", "owner/a b"])
    assert.throws(() => claudeRepository(value), /owner\/repo/);
});
