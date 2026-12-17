# seed-tenant

Write-capable Graph tooling for seeding a dedicated test tenant with real
Settings Catalog data — volume, conflicts, baseline violations, group
settings, and multi-platform policies. See `TESTING.md` at the repo root
for why this exists and how it fits alongside the fixture-based test
suite.

This is dev-only tooling. It is never imported by anything under `src/`
and never ships in the packaged binary.

## Setup

A dedicated Entra app registration, **separate from IntuneAtlas's own**,
with these Application permissions (admin-consented):

- `DeviceManagementConfiguration.ReadWrite.All`
- `Group.ReadWrite.All`
- `Organization.Read.All` (so it can show you which tenant it connected to)
- `User.ReadWrite.All` and `DeviceManagementRBAC.ReadWrite.All` (only for
  `scoped`: a test user, a scope tag and an Intune role assignment)

Point it only at your test tenant. Never reuse a production-tenant
credential here.

## Environment variables

Set these in the shell, or in `.env.live` in the repo root: copy
`.env.live.example`, fill it in, and keep it readable only by you
(`chmod 600`). The file is gitignored and is not part of the container
image's build context. Never commit these, and never put them anywhere
else.

| Variable | Meaning |
|---|---|
| `SEED_TENANT` | Test tenant id or domain to authenticate against |
| `SEED_CLIENT_ID` | The write app registration's client id |
| `SEED_CLIENT_SECRET` | That app's client secret |
| `LIVE_READ_CLIENT_ID`, `LIVE_READ_CLIENT_SECRET` | The read-only app IntuneAtlas scans with — only for `npm run test:live` |

## Usage

```sh
npx tsx scripts/seed-tenant/index.ts <scenario> [arg] [--dry-run]
```

Always try `--dry-run` first for a new scenario or a new tenant — it logs
every write it would make (including the setting definitions it resolved
by search) without calling Graph.

Seeding isn't atomic — confirmed for real: a run that fails partway
(e.g. the group gets created, then the policy create call rejects) can
leave orphaned objects behind. Run `teardown` after any failed or
interrupted run before re-seeding; it only ever touches objects tagged
`[intuneatlas-test]`, so it's always safe to run.

Before any real (non-dry-run) write, the tool resolves the tenant it
actually connected to via a live `/organization` call, prints it, and
asks you to type `yes` to confirm — that's the safety check, done at the
moment it matters against what Graph actually reports, rather than a
second tenant identifier you'd have to pre-type (and could get wrong the
same way as the first).

### Scenarios

- `adminTemplates` — two Administrative Templates (ADMX) profiles for one
  group: one setting enabled in both with different drop-down choices, one
  enabled in one and disabled in the other, one with a number in one only.
- `filters` — three pairs of policies for one group, each pair setting one
  setting differently and told apart only by assignment filters: Dell
  against HP and one filter included against the same filter excluded (no
  conflict), Dell against corporate-owned (a conflict).
- `conflict [keyword]` — two policies, same setting, different values,
  assigned to the same group. Default keyword: `Camera`.
- `groupSetting [keyword]` — a policy built from a real group/nested
  setting definition. Default keyword: `Attack Surface` (resolves
  "Attack Surface Reduction Rules" — confirmed as a real group-collection
  setting; `BitLocker` was tried first and has no group-type matches).
  The wrapping payload shape is confirmed against Microsoft's schema
  docs; a specific group definition's own validation on the guessed
  child values is the part only a live run can confirm.
- `belowBaseline [keyword]` — a policy that sets quality update deferral
  to 14 days, which a baseline expecting 7 or less is not met by (bring
  your own baseline; none ships with the app). Default keyword: `Defer`.
- `volume [count]` — many policies (default 200) spread across a handful
  of settings, for scale/UI testing.
- `multiPlatform [platform]` — one policy per platform (Windows, iOS, macOS,
  Android), each in its own group; name a platform (e.g. `iOS`) for just that one.
- `legacyConflict [keyword]` — a real legacy `deviceConfigurations`
  profile (Device Restrictions) and a real Settings Catalog policy,
  disagreeing on the same setting, assigned to the same group. Default
  keyword: `Camera`. Exercises the cross-source merge in
  `src/scan/deviceConfigurations.ts`.
- `dependentChoice [keyword]` — a choice setting with a *dependent*
  child (a different mechanism from a group's children). Default
  keyword: `Flash`. Exercises the fix in
  `src/scan/configurationPolicies.ts` for a dependent child being
  silently dropped entirely.
- `scoped` — someone who works within an Intune scope tag: a "Berlin"
  scope tag, a policy tagged Berlin only, two policies with the Default
  tag only (one conflicting with Berlin's on the camera, one setting
  something Berlin doesn't), an Administrative Templates profile on each
  side, and a test user holding the built-in
  "Policy and Profile manager" role limited to the Berlin tag. The user's
  password is printed once. For testing scope-aware scanning
  (`src/scan/merge.ts`).
- `teardown` — deletes every Intune role assignment, group, configuration
  policy, legacy device configuration profile, compliance policy, scope
  tag and user this toolkit created (anything tagged `[intuneatlas-test]`),
  nothing else.

Every scenario resolves setting definitions by keyword search at run
time rather than hardcoding a `settingDefinitionId` — there's no way to
confirm an id is still current without live tenant access, so this
toolkit never assumes one is.

### Running the real product against the same tenant

Seeding uses the write credential above. To actually look at the
seeded data, run IntuneAtlas itself with its own **read-only** credential
(mirrors the product's real Application permissions —
`DeviceManagementConfiguration.Read.All` etc., see the main README):

```sh
intuneatlas scan --tenant <test-tenant> --client-id <read-app-id> --client-secret <read-app-secret>
```

Never point the product's own `--client-id`/`--client-secret` at the
write app registration, and never point this toolkit at the product's
read-only one — keeping them structurally separate is the point.
