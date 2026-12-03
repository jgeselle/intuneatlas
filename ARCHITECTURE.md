# Architecture

IntuneAtlas shows an Intune tenant as settings instead of policies. Everything
in the app is either a **layer** — something the app knows or does — or a
**transport** — a way to reach the layers.

## The test for anything new

Does it show more of the tenant as settings, or show those settings more
clearly? Then it belongs in a layer. If it only carries answers the app
already has to somewhere new, it is a transport, and it needs its own reason
to exist.

## Layers

| Layer | What it does | Where |
|---|---|---|
| **Collection** | Reads the tenant from Microsoft Graph. GET only. | [`src/scan`](./src/scan), [`src/graph.ts`](./src/graph.ts) |
| **Index** | Flattens policies into settings: assignments, groups, conflicts and each setting's state. The core of the app. | [`src/scan`](./src/scan) |
| **Evaluation** | Holds the index against baselines. | [`src/baselines`](./src/baselines) |
| **Record** | What people and scans attach to a setting: history, notes, reminders, staged changes. | [`src/storage`](./src/storage) |
| **Action** | Pushes a reviewed change to Intune. The only layer that writes to the tenant, kept apart on purpose. | [`src/push`](./src/push) |
| **Knowledge** | What the outside world says about a setting, tied to it by its setting ID — today, what each release of a baseline changed about it, and what Microsoft changed about its definition in Intune's catalog. | [`src/knowledge`](./src/knowledge) |

Each layer builds on the ones above it. Evaluation reads the Index, never
Graph; Action writes only what the Record holds as reviewed.

## Transports

| Transport | Reaches | Where |
|---|---|---|
| **Web UI** | Every layer, by role | [`web/`](./web) |
| **HTTP API** | What the web UI uses, with roles checked on the server | [`src/server`](./src/server) |
| **CLI** | Collection (`scan`), Index (`search`, `export`), Evaluation (`check`), and serves the web UI (`ui`) | [`src/commands`](./src/commands), [`src/cliMain.ts`](./src/cliMain.ts) |

Rules for every transport:

- It holds no knowledge of its own. What it shows comes from a layer.
- It never reaches around a layer — a transport that needs a setting's
  state asks the Index, it doesn't work it out again.
- It may expose less than the others, never more. Permissions are decided
  once, by the server's own rules (`can()`), whichever transport asks.

Where the app runs — on your machine, as a container, on Azure Container
Apps ([`Dockerfile`](./Dockerfile), [`infra/azure`](./infra/azure)) — is
hosting, neither a layer nor a transport.
