import assert from "node:assert/strict";
import test from "node:test";
import type { DesiredState, Receipt } from "../shared/types.ts";
import { receiptFailureSummary } from "../cli/receipt-summary.ts";

const desired = {
  generation: 1,
  skills: [{ id: "skill-1", name: "ux-council" }, { id: "skill-2", name: "fix" }],
  instructions: [{ id: "doc-1", title: "Global agent instructions" }],
} as unknown as DesiredState;

const receipt = (skillId: string, agent: string, fields: Partial<Receipt> = {}): Receipt => ({
  skillId, agent, revision: "r1", status: "conflicted", timestamp: "2026-12-02T00:00:00.000Z",
  message: "Canonical skill changed locally and was preserved", ...fields,
});

test("groups one failure across many destinations into one line", () => {
  const agents = ["codex", "aider-desk", "claude-code", "antigravity", "cursor", "cline", "amp"];
  const receipts = [
    ...agents.map(agent => receipt("skill-1", agent)),
    receipt("skill-2", "codex", { status: "synchronized", message: undefined }),
  ];
  assert.deepEqual(receiptFailureSummary(desired, receipts), [
    "ux-council: Canonical skill changed locally and was preserved (7 destinations: aider-desk, amp, antigravity, claude-code, cline, … +2 more)",
  ]);
});

test("keeps different skills, messages, and profile or project locations apart", () => {
  const receipts = [
    receipt("skill-1", "codex", { profile: "work" }),
    receipt("skill-1", "claude-code", { message: "Install failed" }),
    receipt("skill-2", "codex", { project: "/repo" }),
    receipt("doc-1", "codex", { kind: "instructions", status: "failed", message: undefined }),
    receipt("unknown-id", "codex", { status: "failed", message: undefined }),
  ];
  assert.deepEqual(receiptFailureSummary(desired, receipts), [
    "ux-council: Canonical skill changed locally and was preserved (1 destination: codex/work)",
    "ux-council: Install failed (1 destination: claude-code)",
    "fix: Canonical skill changed locally and was preserved (1 destination: codex (/repo))",
    "Global agent instructions: failed (1 destination: codex)",
    "unknown-id: failed (1 destination: codex)",
  ]);
});

test("reports nothing when every destination synchronized", () => {
  assert.deepEqual(receiptFailureSummary(desired, [receipt("skill-1", "codex", { status: "synchronized" })]), []);
});

test("counts every destination and never merges a name with another's message", () => {
  const twins = { ...desired, skills: [{ id: "a", name: "demo" }], instructions: [{ id: "b", title: "demo: install" }] } as unknown as DesiredState;
  const receipts = [
    receipt("a", "codex", { profile: "work", message: "install: permission denied" }),
    receipt("a", "codex", { profile: "work", message: "install: permission denied" }),
    receipt("b", "codex", { message: "permission denied" }),
  ];
  assert.deepEqual(receiptFailureSummary(twins, receipts), [
    "demo: install: permission denied (2 destinations: codex/work)",
    "demo: install: permission denied (1 destination: codex)",
  ]);
});
