import type { DesiredState, Receipt } from "../shared/types.ts";

const listedLocations = 5;

/** One line per skill or instruction and message, naming a few of its destinations. */
export function receiptFailureSummary(desired: DesiredState, receipts: Receipt[]) {
  const names = new Map([
    ...desired.skills.map(skill => [skill.id, skill.name] as const),
    ...(desired.instructions ?? []).map(document => [document.id, document.title] as const),
  ]);
  const groups = new Map<string, { failure: string; locations: string[] }>();
  for (const receipt of receipts) {
    if (receipt.status === "synchronized") continue;
    const name = names.get(receipt.skillId) ?? receipt.skillId;
    const message = receipt.message ?? receipt.status;
    const key = JSON.stringify([name, message]);
    const group = groups.get(key) ?? { failure: `${name}: ${message}`, locations: [] };
    group.locations.push([receipt.agent, receipt.profile].filter(Boolean).join("/") +
      (receipt.project ? ` (${receipt.project})` : ""));
    groups.set(key, group);
  }
  return [...groups.values()].map(({ failure, locations }) => {
    const listed = [...new Set(locations)].sort();
    const more = listed.length - listedLocations;
    const shown = listed.slice(0, listedLocations).join(", ") + (more > 0 ? `, … +${more} more` : "");
    return `${failure} (${locations.length} destination${locations.length === 1 ? "" : "s"}: ${shown})`;
  });
}
