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
import { assignPolicy, createAssignmentFilter, createConfigurationPolicy, createTestGroup, type CreatedFilter, type CreatedGroup } from "../objects.js";
import { choiceSettingInstance, findFirstSimpleOrChoice, isChoice } from "../settingsCatalog.js";

// Full names: "Bluetooth" alone finds a Chrome setting first, whose options need dependent settings (confirmed live).
const KEYWORDS = ["Allow Camera", "Allow Bluetooth", "Allow Cortana"];

/** What the scenario created, so a caller can check a scan against it and remove exactly this again. */
export interface SeededFilters {
  group?: CreatedGroup;
  filters: CreatedFilter[];
  pairs: Array<{ label: string; definitionId: string; policyIds: string[]; conflict: boolean }>;
}

/** `created` is filled in as objects come into being, so it says what to remove even if a later step fails. */
export async function seedFilters(client: SeedClient, created: SeededFilters = { filters: [], pairs: [] }): Promise<SeededFilters> {
  const definitions: Array<Awaited<ReturnType<typeof findFirstSimpleOrChoice>>> = [];
  for (const keyword of KEYWORDS) {
    const definition = await findFirstSimpleOrChoice(client, keyword, "windows10");
    if (!isChoice(definition) || (definition.options?.length ?? 0) < 2) throw new Error(`"${keyword}" resolved to a setting without two choice options.`);
    // Checked here, before anything exists in the tenant: Graph refuses such an option without its dependent settings.
    if (definition.options!.slice(0, 2).some((o) => o.dependedOnBy?.some((d) => d.required))) throw new Error(`"${keyword}" resolved to "${definition.displayName}", whose options need dependent settings.`);
    if (definitions.some((d) => d.id === definition.id)) throw new Error(`"${keyword}" resolved to a setting another keyword already took.`);
    definitions.push(definition);
  }

  const group = (created.group = await createTestGroup(client, "filters target"));
  const filter = async (label: string, rule: string) => {
    const made = await createAssignmentFilter(client, label, rule);
    created.filters.push(made);
    return made;
  };
  const dell = await filter("Dell devices", '(device.manufacturer -eq "Dell Inc.")');
  const hp = await filter("HP devices", '(device.manufacturer -eq "HP")');
  const corporate = await filter("Corporate devices", '(device.deviceOwnership -eq "Corporate")');

  const pairs: Array<{ label: string; a: [CreatedFilter, "include" | "exclude"]; b: [CreatedFilter, "include" | "exclude"]; expect: string }> = [
    { label: "apart", a: [dell, "include"], b: [hp, "include"], expect: "no conflict" },
    { label: "halves", a: [dell, "include"], b: [dell, "exclude"], expect: "no conflict" },
    { label: "meeting", a: [dell, "include"], b: [corporate, "include"], expect: "Conflict" },
  ];

  for (const [i, pair] of pairs.entries()) {
    const definition = definitions[i]!;
    const options = definition.options!;
    const record = { label: pair.label, definitionId: definition.id, policyIds: [] as string[], conflict: pair.expect === "Conflict" };
    created.pairs.push(record);
    for (const [side, [filter, mode]] of [pair.a, pair.b].entries()) {
      const option = options[side]!;
      const policy = await createConfigurationPolicy(client, {
        name: `filters ${pair.label} ${side === 0 ? "A" : "B"} (${mode} ${filter.displayName.replace(/^\S+ /, "")})`,
        platforms: "windows10",
        settings: [choiceSettingInstance(definition.id, option.itemId)],
      });
      record.policyIds.push(policy.id);
      await assignPolicy(client, policy.id, [{ kind: "group", groupId: group.id, filter: { id: filter.id, mode } }]);
    }
    console.log(`filters: "${definition.displayName}" — ${pair.label}: expect ${pair.expect}.`);
  }
  return created;
}
