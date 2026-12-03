# Baselines

IntuneAtlas compares a tenant against baselines stored as **Settings Catalog
policies exported from Intune** — the JSON exactly as exported, nothing
converted.

Nothing ships in this folder. It is replaced on every update, so put your own
baselines in your user folder instead. Each tenant has its own, named by the
tenant id or domain IntuneAtlas was started with (`--tenant`), lower-cased:

- Windows: `%USERPROFILE%\.intuneatlas\tenants\<tenant>\baselines`
- Linux/macOS: `~/.intuneatlas/tenants/<tenant>/baselines`

## Layout

```
baselines/
  <source>/
    <name-and-version>/        <- one baseline ("pack")
      baseline.yml             <- optional
      **/*.json                <- exported policies, at any depth
```

Drop a downloaded baseline in whole. Two kinds of exported policy are read:
Settings Catalog policies and compliance policies. Everything else (scripts,
docs, other policy types) is skipped.

A compliance policy's settings are its properties, so their definition ids
are made of the policy type and the property name, for example
`compliance.windows10.passwordMinimumLength`. Properties left unset (null,
`false`, an empty list, or an enum's default) are not part of the baseline.
Linux compliance policies are in the Settings Catalog format; their
definition ids are Intune's own with `compliance.catalog.` in front, for
example `compliance.catalog.linux_passwordpolicy_minimumlength`.
The tenant-wide compliance settings can be part of a baseline too: save what
`GET deviceManagement/settings` returns as a JSON file in the pack. Their ids
are `compliance.tenant.secureByDefault`, `compliance.tenant.enhancedJailBreak`
and `compliance.tenant.deviceComplianceCheckinThresholdDays`.
A policy's actions for noncompliance are one setting,
`compliance.<type>.scheduledActionsForRule`, when the export includes them.

## baseline.yml

An exported policy says what a setting should be, not why, how much it
matters, or whether a lower number is fine too. That goes here, keyed by the
setting's definition id, and never changes the stored values:

```yaml
name: Contoso baseline – Windows 2026.1
settings:
  device_vendor_msft_policy_config_update_deferqualityupdatesperiodindays:
    compare: atMost        # exact (default), atMost, atLeast
    severity: high         # critical, high, medium, low
    rationale: Security patches should not wait longer than a week.
    reference: CIS Windows 11 Benchmark 5.0.0, 87.1
  device_vendor_msft_policy_config_experience_allowcortana:
    ignore: true           # leave this setting out of the baseline
```

## Releases

A baseline is usually published again and again — Windows v4.0, then
v4.0.1. Three more fields in `baseline.yml` say which release a pack is:

```yaml
baseline: windows        # the baseline it is a release of, within its source
version: "4.0.1"         # the publisher's own version, quoted so 4.0 stays 4.0
released: 2026-11-05     # YYYY-MM-DD
```

Packs under the same source with the same `baseline` are releases of one
baseline. They are put in order by `released`, never by their version
strings, and each is compared with the one before it: a setting's panel
then shows what each release changed about it. The version is what is
shown. A pack needs all three to be a release. Adding a baseline from the
web UI fills them in.
