import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../cli/index.ts", import.meta.url));

// Any network call or child process records a denial and throws.
const offlineGuard = `
const cp = require('node:child_process');
const net = require('node:net');
const deny = () => { require('node:fs').appendFileSync(process.env.EQUIP_TEST_GUARD_LOG, 'denied\\n'); throw new Error('OFFLINE_TEST'); };
globalThis.fetch = deny;
net.Socket.prototype.connect = deny;
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[name] = deny;
require('node:module').syncBuiltinESMExports();
`;

test("help prints usage and exits 0 before reading state or touching the network", async t => {
  const root = await mkdtemp(join(tmpdir(), "equip-cli-help-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const guard = join(root, "offline.cjs"), log = join(root, "guard.log");
  await writeFile(guard, offlineGuard);
  // Unparseable state makes any command that reads it fail.
  await writeFile(join(root, "state.json"), "NOT JSON");
  const cli = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, reject) => {
    execFile(process.execPath, ["--experimental-transform-types", entry, ...args], {
      cwd: root, timeout: 10_000,
      env: {
        PATH: dirname(process.execPath), HOME: root, EQUIP_HOME: root, EQUIP_AGENT_HOME: root,
        EQUIP_SERVER: "https://offline.invalid", EQUIP_NO_SERVICE: "1",
        EQUIP_TEST_GUARD_LOG: log, NODE_OPTIONS: `--require=${guard}`, NODE_NO_WARNINGS: "1",
      },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolveRun({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });

  for (const args of [["--help"], ["-h"], ["help"], ["sync", "--help"], ["connect", "-h"], ["local", "add", "--help"], ["disconnect", "--remove", "--help"]]) {
    const result = await cli(args);
    assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stdout, /^Usage: equip <command>/, args.join(" "));
    for (const command of ["connect", "sync", "tidy", "status", "local add", "claude publish", "claude stop", "library", "profile", "project", "disconnect", "improve", "compatibility", "worker", "bootstrap"])
      assert.ok(result.stdout.includes(`  ${command}`), `${args.join(" ")} lists ${command}`);
  }
  const improve = await cli(["improve", "--help"]);
  assert.equal(improve.code, 0, improve.stderr);
  assert.equal(JSON.parse(improve.stdout).feature, "improvement-loop");
  assert.equal(await readFile(log, "utf8").catch(() => ""), "", "no network or child process was attempted");
  assert.equal(await readFile(join(root, "state.json"), "utf8"), "NOT JSON");
  // Without --help, the same state breaks status, proving the fixture would catch a state read.
  assert.notEqual((await cli(["status"])).code, 0);
  // An option value of -h is data, not a help request: the command proceeds to read state.
  const value = await cli(["profile", "add", "work", "--path", "-h"]);
  assert.doesNotMatch(value.stdout, /^Usage:/);
  assert.notEqual(value.code, 0);
});
