import assert from "node:assert/strict";
import test from "node:test";
import {
  includedTargets,
  locationsForTargets,
  retainedConfiguredTargets,
  selectAgentTargets,
  withMergedExclusions,
} from "../cli/targets.ts";

const agents = [
  {
    id: "codex",
    globalPath: "/home/.codex/skills",
    projectPath: ".agents/skills",
  },
  { id: "eve", globalPath: "", projectPath: "agent/skills" },
];

test("default target selection skips detected project-only agents", () => {
  assert.deepEqual(selectAgentTargets(agents, agents), [
    { id: "codex", path: "/home/.codex/skills", profile: undefined },
  ]);
});

test("detected profile labels flow into targets unless explicitly overridden", () => {
  const detected = [
    {
      id: "codex",
      globalPath: "/home/.codex_nova/skills",
      projectPath: ".agents/skills",
      profile: "nova",
    },
  ];
  assert.deepEqual(selectAgentTargets(agents, detected), [
    {
      id: "codex",
      path: "/home/.codex_nova/skills",
      profile: "nova",
    },
  ]);
  assert.equal(
    selectAgentTargets(agents, detected, undefined, undefined, "override")[0]
      .profile,
    "override",
  );
});

test("explicit project-only agent requires and respects a project root", () => {
  assert.throws(
    () => selectAgentTargets(agents, agents, ["eve"]),
    /provide --project/,
  );
  const selected = selectAgentTargets(agents, agents, ["eve"], "/workspace");
  assert.equal(selected[0].path, "/workspace/agent/skills");
  assert.equal(selected[0].project, "/workspace");
});

test("auto detection drops cached globals but retains explicit profiles and projects", () => {
  const targets = [
    { id: "opencode", path: "/old-host-config/opencode/skills" },
    { id: "codex", path: "/profiles/work", profile: "work" },
    { id: "claude-code", path: "/project/.claude/skills", project: "/project" },
  ];
  assert.deepEqual(retainedConfiguredTargets(true, targets), targets.slice(1));
  assert.deepEqual(retainedConfiguredTargets(false, targets), targets);
});

test("exclusions cover the instructions of profiles merged into one skill folder", () => {
  const targets = [{ id: "codex", path: "/agents", aliases: [{ profile: "default", path: "/agents" }, { profile: "work", path: "/agents" }] }];
  const locations = [undefined, "work"].map(profile => ({ agent: "codex", profile, filename: "AGENTS.md" as const, path: `/${profile}/AGENTS.md` }));
  const profiles = (excludedAgents: Array<{ agent: string; profile?: string }>) => {
    const desired = withMergedExclusions({ generation: 1, skills: [], resolutions: {}, excludedAgents }, targets);
    return { active: locationsForTargets(locations, includedTargets(targets, desired), desired).map(location => location.profile), excluded: desired.excludedAgents };
  };
  assert.deepEqual(profiles([]).active, [undefined, "work"]);
  assert.deepEqual(profiles([{ agent: "codex", profile: "work" }]).active, [undefined]);
  const folder = profiles([{ agent: "codex" }]);
  assert.deepEqual(folder.active, []);
  assert.ok(folder.excluded?.some(item => item.profile === "work"), "the merged profile's file is retained, not removed");
});
