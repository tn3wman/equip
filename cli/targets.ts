import { resolve } from "node:path";
import type { DesiredState, InstructionLocation } from "../shared/types.ts";
import type { AgentTarget } from "./sync.ts";

export interface CompatibleAgent {
  id: string;
  name?: string;
  globalPath: string;
  projectPath: string;
  profile?: string;
  aliases?: Array<{ profile: string; path: string }>;
  detection?: "installation" | "configuration";
  detectionPath?: string;
}

export function retainedConfiguredTargets(
  autoDetect: boolean | undefined,
  targets: AgentTarget[],
) {
  return autoDetect === false
    ? targets
    : targets.filter((target) => target.profile || target.project);
}

export function selectAgentTargets(
  compatible: CompatibleAgent[],
  detected: CompatibleAgent[],
  ids?: string[],
  project?: string,
  profile?: string,
): AgentTarget[] {
  const selected = ids?.length
    ? ids.map((id) => {
        const agent = compatible.find((item) => item.id === id);
        if (!agent) throw new Error(`Unknown agent: ${id}`);
        return agent;
      })
    : detected;
  return selected.flatMap((agent): AgentTarget[] => {
    if (project)
      return [
        {
          id: agent.id,
          ...(agent.name ? { name: agent.name } : {}),
          path: resolve(project, agent.projectPath),
          profile,
          project,
        },
      ];
    if (!agent.globalPath) {
      if (ids?.length)
        throw new Error(
          `${agent.id} supports project skills only; provide --project`,
        );
      return [];
    }
    return [
      {
        id: agent.id,
        ...(agent.name ? { name: agent.name } : {}),
        path: resolve(agent.globalPath),
        profile: profile ?? agent.profile,
        ...(agent.aliases ? { aliases: agent.aliases } : {}),
        ...(agent.detection ? { detection: agent.detection } : {}),
        ...(agent.detectionPath ? { detectionPath: agent.detectionPath } : {}),
      },
    ];
  });
}

export function includedTargets(targets: AgentTarget[], desired: DesiredState) {
  return targets.filter(target => !(desired.excludedAgents ?? []).some(excluded =>
    excluded.agent === target.id && excluded.profile === target.profile &&
    excluded.project === target.project));
}
/** Excluding a skill folder also keeps the instructions of every profile merged into it as they are. */
export function withMergedExclusions(desired: DesiredState, targets: AgentTarget[]): DesiredState {
  const included = new Set(includedTargets(targets, desired));
  return withRetainedInstructionDestinations(desired, targets.filter(target => !included.has(target)).flatMap(target =>
    (target.aliases ?? []).map(alias => ({agent:target.id,profile:alias.profile,project:target.project}))));
}
export function locationsForTargets(locations: InstructionLocation[], targets: AgentTarget[], desired: DesiredState) {
  return locations.filter(location => !(desired.excludedAgents ?? []).some(excluded => excluded.agent === location.agent &&
    excluded.profile === location.profile && excluded.project === location.project) && targets.some(target =>
    target.id === location.agent && target.project === location.project &&
    (target.profile === location.profile || target.aliases?.some(alias => alias.profile === location.profile))));
}
export function withRetainedInstructionDestinations(
  desired: DesiredState,
  unavailable: Array<{agent:string;profile?:string;project?:string}>,
): DesiredState {
  if (!unavailable.length) return desired;
  const excludedAgents = [...(desired.excludedAgents ?? [])];
  for (const destination of unavailable) {
    if (!excludedAgents.some(excluded => excluded.agent === destination.agent &&
      excluded.profile === destination.profile && excluded.project === destination.project))
      excludedAgents.push({agent:destination.agent,profile:destination.profile,project:destination.project});
  }
  return {...desired,excludedAgents};
}
