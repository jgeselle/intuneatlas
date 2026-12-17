#!/usr/bin/env node
// Entrypoint for the seeding toolkit. Run with tsx, e.g.:
//   tsx scripts/seed-tenant/index.ts conflict
//   tsx scripts/seed-tenant/index.ts volume 50 --dry-run
//   tsx scripts/seed-tenant/index.ts teardown
// See scripts/seed-tenant/README.md for required environment variables.
import { createSeedClient, loadLiveEnv } from "./client.js";
import { seedBelowBaseline } from "./scenarios/belowBaseline.js";
import { seedCompliance } from "./scenarios/compliance.js";
import { seedAdminTemplates } from "./scenarios/adminTemplates.js";
import { seedConflict } from "./scenarios/conflict.js";
import { seedFilters } from "./scenarios/filters.js";
import { seedDependentChoice } from "./scenarios/dependentChoice.js";
import { seedGroupSetting } from "./scenarios/groupSetting.js";
import { seedLegacyConflict } from "./scenarios/legacyConflict.js";
import { seedMultiPlatform } from "./scenarios/multiPlatform.js";
import { seedScoped } from "./scenarios/scoped.js";
import { seedVolume } from "./scenarios/volume.js";
import { teardown } from "./teardown.js";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const positional = args.filter((a) => a !== "--dry-run");
const [scenario, arg] = positional;

const SCENARIOS: Record<string, (client: Awaited<ReturnType<typeof createSeedClient>>) => Promise<void>> = {
  conflict: (client) => seedConflict(client, arg),
  adminTemplates: async (client) => void (await seedAdminTemplates(client)),
  filters: async (client) => void (await seedFilters(client)),
  groupSetting: (client) => seedGroupSetting(client, arg),
  belowBaseline: (client) => seedBelowBaseline(client, arg),
  volume: (client) => seedVolume(client, arg ? Number(arg) : undefined),
  multiPlatform: (client) => seedMultiPlatform(client, arg),
  legacyConflict: (client) => seedLegacyConflict(client, arg),
  dependentChoice: (client) => seedDependentChoice(client, arg),
  compliance: (client) => seedCompliance(client),
  scoped: async (client) => {
    const { user } = await seedScoped(client);
    // The only place it is shown: it is kept nowhere.
    if (user) console.log(`  Password of ${user.upn} (shown once): ${user.password}`);
  },
  teardown: (client) => teardown(client),
};

async function main() {
  loadLiveEnv();
  if (!scenario || !SCENARIOS[scenario]) {
    console.error(`Usage: tsx scripts/seed-tenant/index.ts <${Object.keys(SCENARIOS).join("|")}> [arg] [--dry-run]`);
    process.exitCode = 1;
    return;
  }

  const client = await createSeedClient({ dryRun });
  if (dryRun) console.log("--dry-run: no Graph writes will be made.\n");
  await SCENARIOS[scenario](client);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
