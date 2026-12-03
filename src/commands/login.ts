import { resolveAuth, type ResolveAuthOptions } from "../auth/index.js";
import { fetchTenantDisplayName } from "../scan/organization.js";

export async function runLogin(options: ResolveAuthOptions): Promise<void> {
  const auth = await resolveAuth(options);
  const token = await auth.getToken();

  // The name needs User.Read (or Organization.Read.All), which is optional.
  const tenant = options.tenant ?? process.env.INTUNEATLAS_TENANT_ID;
  const name = await fetchTenantDisplayName(token);

  console.log(`Signed in to ${name ? `${name} (${tenant})` : tenant} via ${auth.flow}.`);
  if (auth.flow !== "client-credentials") {
    // What you see and may change is up to your Intune role; an Intune or Global Administrator may also manage baselines.
    if ((await auth.getRole()) === "admin") console.log("Intune or Global Administrator: you can also manage baselines.");
  }
}
