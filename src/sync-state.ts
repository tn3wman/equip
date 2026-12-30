import type { Device, Instructions, Receipt, Skill, SyncStatus } from "../shared/types";
import { instructionDeployment } from "../shared/instructions";
const agentExcluded = (device: Device, agent: Device["agents"][number]) =>
  (device.excludedAgents ?? []).some(item => item.agent === agent.id &&
    item.profile === agent.profile && item.project === agent.project);
/**
 * Includes or excludes a skill folder: every agent that uses it. Including it also clears
 * exclusions of profiles since merged into one of them; excluding it keeps those.
 */
export function toggledExclusions(device: Device, agent: Device["agents"][number], included: boolean) {
  const shared = device.agents.filter(candidate => candidate.path === agent.path);
  const current = device.excludedAgents ?? [];
  if (included) return current.filter(item => !shared.some(candidate =>
    item.agent === candidate.id && item.project === candidate.project &&
    (item.profile === candidate.profile || candidate.aliases?.some(alias => alias.profile === item.profile))));
  return [...current, ...shared.filter(candidate => !agentExcluded(device, candidate)).map(candidate => ({ agent: candidate.id,
    ...(candidate.profile ? { profile: candidate.profile } : {}), ...(candidate.project ? { project: candidate.project } : {}) }))];
}
export function deployment(
  skill: Skill,
  devices: Device[],
): { status: SyncStatus; complete: number; total: number } {
  const destinations = devices
    .filter((d) => !d.disconnect && !d.disconnectedAt)
    .map((device) => ({
      device,
      agents: device.agents.filter(
        (agent) =>
          !agentExcluded(device, agent) &&
          !skill.targets.some(
            (t) =>
              t.deviceId === device.id &&
              t.agent === agent.id &&
              (!t.profile || t.profile === agent.profile) &&
              (!t.project || t.project === agent.project) &&
              !t.enabled,
          ),
      ),
    }))
    .filter((d) => d.agents.length);
  let complete = 0;
  let issue: SyncStatus | undefined;
  for (const { device, agents } of destinations) {
    let applied = true;
    for (const agent of agents) {
      const receipt = device.receipts.find(
        (r) =>
          r.skillId === skill.id &&
          r.agent === agent.id &&
          r.profile === agent.profile &&
          r.project === agent.project,
      );
      if (receipt?.status === "conflicted" || receipt?.status === "failed")
        issue = receipt.status;
      if (
        !receipt ||
        receipt.status !== "synchronized" ||
        receipt.revision !== skill.revision
      )
        applied = false;
    }
    if (applied) complete++;
  }
  return {
    status:
      issue ||
      (destinations.length && complete === destinations.length
        ? "synchronized"
        : "pending"),
    complete,
    total: destinations.length,
  };
}
export function conflictDevices(skill: Skill, devices: Device[]): Device[] {
  return [...new Map(conflictInstallations(skill, devices).map(({ device }) => [device.id, device])).values()];
}

export function conflictInstallations(skill: Skill, devices: Device[]): { device: Device; receipt: Receipt }[] {
  if (!skill.selected || !skill.enabled || !skill.versions.length) return [];
  return devices.filter(device => !device.disconnect && !device.disconnectedAt).flatMap(device =>
    device.agents.filter(agent => !agentExcluded(device, agent) && !skill.targets.some(target =>
      target.deviceId === device.id && target.agent === agent.id &&
      (!target.profile || target.profile === agent.profile) &&
      (!target.project || target.project === agent.project) && !target.enabled)).flatMap(agent =>
      device.receipts.filter(receipt => !receipt.kind && receipt.skillId === skill.id &&
        receipt.agent === agent.id && receipt.profile === agent.profile &&
        receipt.project === agent.project && receipt.status === "conflicted").map(receipt => ({ device, receipt }))));
}

export function deviceStatus(
  device: Device,
  skills: Skill[],
  generation?: number,
  instructions: Instructions[] = [],
): SyncStatus {
  if (!device.online || device.disconnect) return "offline";
  if (generation !== undefined && device.appliedGeneration !== generation)
    return "pending";
  const published = skills.filter(
    (s) => s.selected && s.enabled && s.versions.length,
  );
  if (!device.agents.length) return "pending";
  const publishedInstructions = instructions.filter(
    (document) => document.selected && document.enabled && document.versions.length,
  );
  if (publishedInstructions.length && device.instructionLocations === undefined)
    return "pending";
  const skillDeployments = published.map(skill => deployment(skill, [device]));
  const instructionDeployments = publishedInstructions.map(document =>
    instructionDeployment(document, [device]));
  const issue = [...skillDeployments, ...instructionDeployments].find(result =>
    result.total > 0 && (result.status === "conflicted" || result.status === "failed"));
  if (issue) return issue.status;
  if (skillDeployments.some(result =>
    result.total > 0 && result.status !== "synchronized"))
    return "pending";
  if (instructionDeployments.some((result) => {
    return result.total > 0 && result.status !== "synchronized";
  })) return "pending";
  return device.lastSync ? "synchronized" : "pending";
}
