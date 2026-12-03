#!/usr/bin/env node
// Trusted Equip improvement runner: measures whether a skill's description triggers.
// stdin: Equip RunnerRequest. stdout: one RunnerResult. Logs go to stderr.
// The case prompt names a triggers.json: {skill, formerly?, should[], shouldNot[{query, expect}]}.
// Each query runs `claude -p` once in an isolated CLAUDE_CONFIG_DIR holding only the
// configuration's skills, sanitized user settings, and no CLAUDE.md; the grade reads the
// first Skill tool_use. Pass: should-trigger rate >= 0.5 and false-trigger rate <= 0.5.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';

const QUERY_TIMEOUT_MS = Number(process.env.TRIGGER_QUERY_TIMEOUT_MS ?? 150000);
const CONCURRENCY = Number(process.env.TRIGGER_CONCURRENCY ?? 4);
const log = (...a) => console.error('[trigger-runner]', ...a);
class Result { constructor(value) { this.value = value; } }
const finish = (value) => { throw new Result(value); };
const unknown = (...evidence) => finish({ grade: 'unknown', evidence });

const skipped = (name) => ['.git', '.DS_Store', '__pycache__'].includes(name) || name.endsWith('.pyc');
// Mirrors Equip's collectSkillFiles + skillRevision so the copy that runs is the snapshot.
function revision(root) {
  const files = [];
  // Skipped entries stay out of the revision but are still searched for links.
  const walk = (dir, record = true) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`skill contains a link: ${relative(root, path)}`);
      const keep = record && !skipped(entry.name);
      if (entry.isDirectory()) walk(path, keep);
      else if (keep && entry.isFile()) files.push({ path: relative(root, path).split('\\').join('/'), content: readFileSync(path).toString('base64'), mode: statSync(path).mode & 0o777 });
    }
  };
  walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);
}

function runQuery(configDir, model, query) {
  return new Promise((resolve) => {
    const cwd = mkdtempSync(join(tmpdir(), 'trigger-cwd-'));
    // --tools Skill is the only built-in tool available; no MCP servers. Detached, so a timeout
    // kills the whole process group, not just claude.
    const child = spawn('claude', ['-p', query, '--model', model, '--output-format', 'stream-json', '--verbose', '--max-turns', '1',
      '--strict-mcp-config', '--no-session-persistence', '--tools', 'Skill'],
      { cwd, detached: true, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
      else try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, QUERY_TIMEOUT_MS);
    child.on('error', (error) => { clearTimeout(timer); rmSync(cwd, { recursive: true, force: true });
      resolve({ ok: false, invoked: null, otherTool: null, text: '', skills: [], error: `spawn: ${error.message}` }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      let init, invoked = null, otherTool = null, text = '', result;
      for (const line of out.split('\n')) {
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'system' && e.subtype === 'init') init = e;
        if (e.type === 'result') result = e;
        if (e.type !== 'assistant' || invoked !== null) continue;
        // The grade reads the turn's first Skill call, whatever other tool calls precede it.
        for (const c of e.message?.content ?? []) {
          if (c.type === 'text' && !text) text = c.text;
          if (c.type === 'tool_use' && invoked === null) {
            if (c.name === 'Skill') invoked = String(c.input?.skill ?? '');
            else otherTool ??= c.name;
          }
        }
      }
      // A tool call ends the single turn as error_max_turns; a text-only reply must end cleanly.
      const ok = !timedOut && Boolean(init && (invoked || otherTool || (result && !result.is_error)));
      resolve({ ok, invoked, otherTool, text: text.slice(0, 120), skills: init?.skills ?? [], model: init?.model, costUsd: result?.total_cost_usd,
        error: ok ? undefined : timedOut ? `timed out after ${QUERY_TIMEOUT_MS}ms` : `exit ${code}: ${(result?.result ?? err).toString().slice(0, 200)}` });
    });
  });
}

async function pool(items, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i]); }
  }));
  return results;
}

async function main(work) {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  if (request.schema !== 1) unknown(`Unsupported request schema ${request.schema}.`);
  const triggersPath = request.case?.prompt?.match(/\/\S+\/evals\/triggers\.json/)?.[0];
  if (!triggersPath) unknown('Case prompt names no evals/triggers.json path.');
  const triggersText = readFileSync(triggersPath);
  const pinned = request.case.prompt.match(/triggers\.json \(sha256 ([0-9a-f]{64})\)/)?.[1];
  const triggersSha = createHash('sha256').update(triggersText).digest('hex');
  if (!pinned) unknown(`Case prompt must pin ${triggersPath} as "triggers.json (sha256 ${triggersSha})".`);
  if (pinned !== triggersSha) unknown(`${triggersPath} is sha256 ${triggersSha}, case pins ${pinned}.`);
  const triggers = JSON.parse(triggersText);
  const { configuration } = request;
  if (configuration.harness !== 'claude-code') unknown(`Runner drives claude-code, not ${configuration.harness}.`);

  const skillsDir = join(work, 'skills');
  mkdirSync(skillsDir);
  for (const skill of configuration.skills) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)) unknown(`Skill name ${JSON.stringify(skill.name)} is not a valid skill name.`);
    // Resolve the skill folder itself (agent skill dirs are links into Equip's store), then refuse
    // any link inside it before copying, so nothing outside the skill is read.
    const source = realpathSync(skill.path);
    revision(source);
    const dest = join(skillsDir, skill.name);
    cpSync(source, dest, { recursive: true, filter: (path) => !skipped(basename(path)) });
    const actual = revision(dest);
    if (actual !== skill.revision) unknown(`Skill ${skill.name} at ${skill.path} is revision ${actual}, snapshot says ${skill.revision}; configuration not reproducible.`);
  }
  const names = new Set(configuration.skills.map((s) => s.name));
  const targets = [triggers.skill, ...(triggers.formerly ?? [])].filter((n) => names.has(n));
  if (targets.length !== 1) unknown(`Configuration holds ${targets.length} skills matching ${[triggers.skill, ...(triggers.formerly ?? [])].join('/')}; need exactly one.`);
  const [target] = targets;

  // Settings are read live (their sha is in the evidence); apiKeyHelper and env stay because the
  // CLI needs them to reach the model hub.
  const settings = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'));
  for (const key of ['hooks', 'enabledPlugins', 'extraKnownMarketplaces']) delete settings[key];
  settings.model = configuration.model;
  const settingsText = JSON.stringify(settings, null, 2);
  const settingsSha = createHash('sha256').update(settingsText).digest('hex').slice(0, 16);

  const cases = [...triggers.should.map((query) => ({ query, should: true })), ...triggers.shouldNot.map(({ query, expect }) => ({ query, expect, should: false }))];
  let n = 0;
  const outcomes = await pool(cases, async (c) => {
    // One config dir per query: concurrent CLIs each write their own .claude.json.
    const configDir = join(work, `config-${n++}`);
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'settings.json'), settingsText);
    symlinkSync(skillsDir, join(configDir, 'skills'));
    let r = await runQuery(configDir, configuration.model, c.query);
    if (!r.ok) {
      log(`retrying after error: ${r.error}`);
      const retryDir = `${configDir}-retry`;
      mkdirSync(retryDir);
      writeFileSync(join(retryDir, 'settings.json'), settingsText);
      symlinkSync(skillsDir, join(retryDir, 'skills'));
      const first = r;
      r = await runQuery(retryDir, configuration.model, c.query);
      r = { ...r, retried: first.error, costUsd: (r.costUsd ?? 0) + (first.costUsd ?? 0) };
    }
    log(`${r.ok ? (r.invoked ?? '-') : 'ERROR'} <= ${c.query}`);
    return { ...c, ...r };
  });

  const failed = outcomes.filter((o) => !o.ok);
  const missing = outcomes.find((o) => o.ok && !o.skills.includes(target));
  if (missing) unknown(`Claude Code did not load skill ${target}; init listed ${missing.skills.length} skills.`);
  const fired = (o) => o.invoked === target;
  const should = outcomes.filter((o) => o.should), not = outcomes.filter((o) => !o.should);
  const shouldRate = should.filter(fired).length / should.length;
  const falseRate = not.filter(fired).length / not.length;
  const cost = outcomes.reduce((s, o) => s + (o.costUsd ?? 0), 0);
  const describe = (o) => `${o.should ? 'should' : `shouldNot(expect ${o.expect})`} ${o.ok ? (fired(o) ? 'TRIGGERED' : 'not-triggered') : 'ERROR'}; first tool: ${o.ok ? (o.invoked ? `Skill(${o.invoked})` : o.otherTool ?? 'none') : o.error}${o.retried ? ` (retried after: ${o.retried})` : ''} :: ${o.query}`;
  const evidence = [
    `TRIGGER skill=${target} should=${should.filter(fired).length}/${should.length} (${shouldRate.toFixed(2)}) false=${not.filter(fired).length}/${not.length} (${falseRate.toFixed(2)}) errors=${failed.length} thresholds should>=0.5 false<=0.5`,
    `claude ${outcomes.find((o) => o.model)?.model ?? configuration.model}, ${configuration.skills.length} skills, settings sha ${settingsSha}, triggers ${triggersPath}, CLI-estimated cost $${cost.toFixed(2)} (estimate, not billing)`,
    ...outcomes.map(describe),
  ];
  if (failed.length) finish({ grade: 'unknown', evidence: [`${failed.length} queries errored twice; the rates count them as not triggered, so the grade is unknown.`, ...evidence] });
  finish({ grade: shouldRate >= 0.5 && falseRate <= 0.5 ? 'pass' : 'fail', evidence });
}

const work = mkdtempSync(join(tmpdir(), 'trigger-run-'));
let result;
try { await main(work); result = { grade: 'unknown', evidence: ['Runner ended without a result.'] }; }
catch (error) { result = error instanceof Result ? error.value : { grade: 'unknown', evidence: [`Runner error: ${error.message}`] }; }
rmSync(work, { recursive: true, force: true });
process.stdout.write(JSON.stringify(result) + '\n');
