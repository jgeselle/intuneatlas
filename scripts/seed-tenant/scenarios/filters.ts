// Assignment filters: pairs of policies that set one setting differently
// for the same group, told apart only by the filter on each assignment.
// What a scan should make of each pair is in its name:
//
//   apart    Dell included / HP included        no device passes both     -> no conflict
//   halves   Dell included / Dell excluded      one filter, both ways     -> no conflict
//   meeting  Dell included / Corporate included a corporate Dell gets both -> Conflict
//
// Each pair gets a setting of its own, so the pairs don't judge each other.
import type { SeedClient } from "../client.js";
import { assignPolicy, createAssignmentFilter, createConfigurationPolicy, createTestGroup, type CreatedFilter } from "../objects.js";
import { choiceSettingInstance, findFirstSimpleOrChoice, isChoice } from "../settingsCatalog.js";

const KEYWORDS = ["Camera", "Bluetooth", "Cortana"];

export async function seedFilters(client: SeedClient): Promise<void> {
  const definitions: Array<Awaited<ReturnType<typeof findFirstSimpleOrChoice>>> = [];
  for (const keyword of KEYWORDS) {
    const definition = await findFirstSimpleOrChoice(client, keyword, "windows10");
    if (!isChoice(definition) || (definition.options?.length ?? 0) < 2) throw new Error(`"${keyword}" resolved to a setting without two choice options.`);
    if (definitions.some((d) => d.id === definition.id)) throw new Error(`"${keyword}" resolved to a setting another keyword already took.`);
    definitions.push(definition);
  }

  const group = await createTestGroup(client, "filters target");
  const dell = await createAssignmentFilter(client, "Dell devices", '(device.manufacturer -eq "Dell Inc.")');
  const hp = await createAssignmentFilter(client, "HP devices", '(device.manufacturer -eq "HP")');
  const corporate = await createAssignmentFilter(client, "Corporate devices", '(device.deviceOwnership -eq "Corporate")');

  const pairs: Array<{ label: string; a: [CreatedFilter, "include" | "exclude"]; b: [CreatedFilter, "include" | "exclude"]; expect: string }> = [
    { label: "apart", a: [dell, "include"], b: [hp, "include"], expect: "no conflict" },
    { label: "halves", a: [dell, "include"], b: [dell, "exclude"], expect: "no conflict" },
    { label: "meeting", a: [dell, "include"], b: [corporate, "include"], expect: "Conflict" },
  ];

  for (const [i, pair] of pairs.entries()) {
    const definition = definitions[i]!;
    const options = definition.options!;
    for (const [side, [filter, mode]] of [pair.a, pair.b].entries()) {
      const option = options[side]!;
      const policy = await createConfigurationPolicy(client, {
        name: `filters ${pair.label} ${side === 0 ? "A" : "B"} (${mode} ${filter.displayName.replace(/^\S+ /, "")})`,
        platforms: "windows10",
        settings: [choiceSettingInstance(definition.id, option.itemId)],
      });
      await assignPolicy(client, policy.id, [{ kind: "group", groupId: group.id, filter: { id: filter.id, mode } }]);
    }
    console.log(`filters: "${definition.displayName}" — ${pair.label}: expect ${pair.expect}.`);
  }
}
