import type { DesiredState, Receipt } from "../shared/types.ts";

const listedLocations = 5;

/** One line per skill or instruction and message, naming a few of its destinations. */
export function receiptFailureSummary(desired: DesiredState, receipts: Receipt[]) {
  const names = new Map([
    ...desired.skills.map(skill => [skill.id, skill.name] as const),
    ...(desired.instructions ?? []).map(document => [document.id, document.title] as const),
  ]);
  const groups = new Map<string, Set<string>>();
  for (const receipt of receipts) {
    if (receipt.status === "synchronized") continue;
    const failure = `${names.get(receipt.skillId) ?? receipt.skillId}: ${receipt.message ?? receipt.status}`;
    const location = [receipt.agent, receipt.profile].filter(Boolean).join("/") +
      (receipt.project ? ` (${receipt.project})` : "");
    groups.set(failure, (groups.get(failure) ?? new Set()).add(location));
  }
  return [...groups].map(([failure, set]) => {
    const locations = [...set].sort();
    const more = locations.length - listedLocations;
    const listed = locations.slice(0, listedLocations).join(", ") + (more > 0 ? `, … +${more} more` : "");
    return `${failure} (${locations.length} destination${locations.length === 1 ? "" : "s"}: ${listed})`;
  });
}
