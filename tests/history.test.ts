import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createApp } from "../server/app.ts";
import { findVersion, formatDiff, previousVersion } from "../shared/history.ts";
import type { Version } from "../shared/types.ts";

const version = (revision: string, createdAt: string, message = "Published"): Version =>
  ({ id: revision, revision, createdAt, message, files: [] });

test("recovered copies never stand in for the published version before a change", () => {
  const third = version("ccc", "2026-03-01"), second = version("abb", "2026-02-01"), first = version("abc", "2026-01-01");
  const recovered = version("ddd", "2026-02-15", "Recovered from laptop");
  const versions = [third, second, first, recovered];
  assert.equal(previousVersion(versions, third), second);
  assert.equal(previousVersion(versions, first), undefined);
  assert.equal(previousVersion(versions, recovered), second);
  assert.equal(findVersion(versions, "cc"), third);
  assert.equal(findVersion(versions, "ab"), undefined);
});

test("a diff shows changed lines with context and names added, removed and binary files", () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  const before = [{ path: "SKILL.md", content: lines.join("\n") }, { path: "old.md", content: "gone" }];
  const after = [{ path: "SKILL.md", content: lines.map((line, index) => index === 9 ? "changed" : line).join("\n") }, { path: "data.bin", content: "/wA=", encoding: "base64" as const }];
  assert.equal(formatDiff(before, after), [
    "=== SKILL.md (modified)", "@@ line 7 @@", " line 7", " line 8", " line 9", "-line 10", "+changed", " line 11", " line 12", " line 13",
    "=== data.bin (added)", "Binary content differs.",
    "=== old.md (removed)", "@@ line 1 @@", "-gone", "+",
  ].join("\n"));
  assert.equal(formatDiff(before, before), "");
});

test("a computer records why it changed a skill or instructions, and every computer can read it", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "equip-history-"));
  const { app, close } = await createApp({ dataDir: join(root, "server"), autoUpdateIntervalMs: 0 });
  const listener = app.listen(0, "127.0.0.1");
  await new Promise<void>(done => listener.once("listening", done));
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  let cookie = "";
  const request = async (path: string, body?: unknown, method = "POST") => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.json() as Promise<any>;
  };
  const cli = (home: string, args: string[]) => new Promise<{ code: number; output: string }>(done => {
    execFile(process.execPath, ["--import", "tsx", "cli/index.ts", ...args], {
      env: { ...process.env, EQUIP_HOME: home, EQUIP_AGENT_HOME: join(home, "agents"), EQUIP_SKILLS_ROOT: resolve("node_modules/skills"), EQUIP_NO_SERVICE: "1" },
    }, (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, output: stdout + stderr }));
  });
  try {
    await request("/api/auth/register", { name: "History", email: "history@example.com", password: "test-password-123" });
    const source = "---\nname: noted\ndescription: History fixture\n---\nOriginal\n";
    const draft = await request("/api/skills", { name: "noted", title: "Noted", files: [{ path: "SKILL.md", content: source }] });
    await request(`/api/skills/${draft.id}/publish`, {});
    const document = await request("/api/instructions", { title: "Global rules", filename: "AGENTS.md", scope: "global", files: [{ path: "AGENTS.md", content: "Rule one\n" }] });
    await request(`/api/instructions/${document.id}/publish`, { files: [{ path: "AGENTS.md", content: "Rule one\n" }] });
    const [writer, reader] = await Promise.all(["writer", "reader"].map(async name => {
      const authorization = await request("/api/device/authorize", { name, os: "linux", arch: "x64" });
      await request("/api/device/approve", { userCode: authorization.userCode });
      const connected = await request("/api/device/token", { deviceCode: authorization.deviceCode });
      const home = join(root, name);
      await mkdir(join(home, "agents", ".codex"), { recursive: true });
      await writeFile(join(home, "state.json"), JSON.stringify({ ...connected, name, server: base, autoDetect: false, targets: [{ id: "codex", path: join(home, "agents", ".codex", "skills") }] }));
      return { home, deviceId: connected.deviceId as string };
    }));
    await request(`/api/devices/${writer.deviceId}/local-sync`, { enabled: true }, "PATCH");
    for (const { home } of [writer, reader]) assert.equal((await cli(home, ["sync"])).code, 0);

    // The note publishes a pending edit, and also reaches an edit the background worker already published.
    const skillPath = join(writer.home, "skills/noted/SKILL.md");
    await writeFile(skillPath, source.replace("Original", "Second"));
    const noted = await cli(writer.home, ["note", "noted", "Readers misread the first line"]);
    assert.equal(noted.code, 0, noted.output);
    await writeFile(skillPath, source.replace("Original", "Third"));
    assert.equal((await cli(writer.home, ["sync"])).code, 0);
    assert.equal((await cli(writer.home, ["note", "noted", "Published before the note"])).code, 0);
    const rules = join(writer.home, "instructions", document.id, "AGENTS.md");
    await writeFile(rules, "Rule one\nRule two\n");
    const ruleNote = await cli(writer.home, ["note", "AGENTS.md", "Retro finding 2"]);
    assert.equal(ruleNote.code, 0, ruleNote.output);

    const history = await cli(reader.home, ["history", "noted"]);
    assert.match(history.output, /Published from writer {2}\(current\)\n {4}Published before the note\n.*Published from writer\n {4}Readers misread the first line\n/);
    const everything = await cli(reader.home, ["history", "--limit", "1"]);
    assert.match(everything.output, /Global rules {2}Published local edit from writer\n {4}Retro finding 2\n\d older/);
    const diff = await cli(reader.home, ["history", "noted", "--diff"]);
    assert.match(diff.output, /\n-Second\n\+Third\n/);
    const revisions = history.output.match(/^[a-f0-9]{16}/gm)!;
    const range = await cli(reader.home, ["history", "noted", "--diff", revisions[0].slice(0, 8), "--from", revisions[2]]);
    assert.match(range.output, /\n-Original\n\+Third\n/);
    assert.match((await cli(reader.home, ["history", "agents.md", "--diff"])).output, /\n\+Rule two\n/);

    // Only a computer allowed to publish can describe a change, and never one it failed to publish.
    assert.equal((await cli(reader.home, ["sync"])).code, 0);
    const denied = await cli(reader.home, ["note", "noted", "Not mine"]);
    assert.equal(denied.code, 1);
    assert.match(denied.output, /Local publishing is disabled/);
    await writeFile(join(reader.home, "skills/noted/SKILL.md"), source.replace("Original", "Stray"));
    const stray = await cli(reader.home, ["note", "noted", "Unpublished"]);
    assert.equal(stray.code, 1);
    assert.match(stray.output, /was not published/);
    assert.match((await cli(reader.home, ["history", "missing"])).output, /No skill or instructions named missing/);
    assert.equal((await cli(reader.home, ["history", "--diff"])).code, 1);
    assert.equal((await fetch(`${base}/api/device/history`)).status, 401);
    assert.equal(await readFile(skillPath, "utf8"), source.replace("Original", "Third"));
  } finally {
    await new Promise<void>(done => listener.close(() => done()));
    await close();
    await rm(root, { recursive: true, force: true });
  }
});
