# Homelab tools

One Rust project for the Homelab dashboard, Valheim controls, and idle checker.
Ansible is the installer, not the application's source directory.

The source directory was renamed from `tools/valheim/` to `tools/homelab/`.
This repository-only move needs no deployment. Existing binary names, systemd
services, and installed data paths retain their Valheim names for compatibility.

## Build and test

Install Rust **1.88+** with rustup on your Linux Ansible controller:

```bash
rustup target add x86_64-unknown-linux-musl
cd tools/homelab
cargo test --locked
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
node --test web/*.test.mjs
cargo build --release --locked --target x86_64-unknown-linux-musl
```

The musl target is statically linked using Rust's bundled linker: no system
musl compiler, target-side Rust install, Node runtime, or Python daemon is needed.
The lockfile pins Rust dependencies. Node is only used for optional UI tests.
The deployment controller must be Linux x86_64 for this default build path.

## Where to change things

| Path | Responsibility |
| --- | --- |
| `src/controller.rs` | Lifecycle, state/locking, idle countdown, status |
| `src/engine.rs` | Explicitly scoped Docker commands with timeouts |
| `src/a2s.rs` | Native UDP Steam player-count queries |
| `src/archive.rs` | Private, consistent, non-overwriting backups |
| `src/dashboard.rs` | HTTP API and restricted local broker |
| `src/metrics.rs` | On-demand read-only host/container statistics |
| `src/updates.rs` | Nightly, metadata-only image channel checks and private cache |
| `src/specs.rs` | Allowlisted model/CPU facts, without serial numbers or inventory commands |
| `src/disk.rs` | SSD/RAID filesystem capacity, exact mount checks, no directory scan |
| `src/bin/` | Small controller, dashboard, and update-checker entry points |
| `web/index.html`, `web/app.css`, `web/app.js` | UI, without a frontend framework |
| `web/homelab.html`, `web/homelab.css`, `web/homelab.js` | Host and Docker overview, no background polling |
| `tests/` | Controller and HTTP/Unix-socket regression tests |
| `../../ansible/roles/valheim/` | Configuration, build/install, systemd units |

Frontend files are compiled into the dashboard binary with `include_str!` from
separate files. Edit them normally and rebuild/redeploy; no npm install or asset
bundler. UI testing uses Node's built-in runner with a small DOM/fetch stub.

## Privilege boundary

```text
LAN browser -> private address:8787 (TCP client subnet allowlist)
                         dashboard (valheim-dashboard user)
                             -> /run/valheim-dashboard/control.sock
                                broker (root, Unix socket only)
                                    -> shared Rust controller -> existing Docker Engine
```

The web process has neither Docker access nor sudo authorization. Its account is
locked and has no login shell. A root-owned runtime directory (0750, dedicated
dashboard group) protects a 0660 broker socket. The broker accepts only typed
`metrics`, `status`, `start`, `stop`, `restart`, `worlds`, `world`, `create`, and `delete` requests,
not arbitrary commands/arguments. World mutations accept a validated save name;
deletion additionally requires an exact typed confirmation at the broker boundary.
Manual backup/update actions remain CLI-only through SSH.

## Grouped service overview and image updates

`/homelab` groups containers by allowlisted Compose project/service labels into
Immich, Network (Caddy), Pi-hole, mathijs.se, Valheim Dedicated Server, and Other.
Unknown containers, including non-Compose and stopped containers, appear in Other.
The host-managed portal itself is not a container row. Expanding a group shows
friendly component names, original container/image references, health, and resource
metrics. Expansion survives manual refreshes.

`OK` means all observed/expected members are running and no configured health
check is failing or starting. It is not an application-level acceptance test;
members without health checks explicitly say so. Partially missing Immich groups
retain all four expected components. Entirely absent optional groups cannot be
inferred from Docker discovery and are omitted. A stopped Valheim container is
shown as `Stopped`, not a health failure.

Ansible installs `homelab-updates` alongside the existing binaries and enables
`homelab-updates.timer` only with the dashboard. It runs 2–3 minutes after timer
activation and nightly at 03:00 plus up to one minute of jitter, with catch-up
after downtime. Changed units restart the timer during an authorized deployment.
No browser polling is added.
The separate root oneshot reads Docker metadata and public registry manifests;
it never pulls images, runs container commands, or reconciles services. Results
are atomically cached in root-only `/var/lib/homelab-updates/checks.json`. Only the
existing root broker reads that cache; the web user gains no Docker permissions.

Supported channels are Pi-hole `latest`, Immich server/ML `release`, Valkey `9`,
stock Caddy `2-alpine`, and the Valheim container image `latest`. Comparison uses
the running container's image config digest and its OS/architecture/variant.
For containerd-backed image stores, an image ID may instead represent a manifest
or index. The checker resolves the running image's exact allowlisted `RepoDigest`
to its platform config before comparing; it never resolves a mutable local tag
as evidence of what is running. Registry manifests only are fetched, not layers.
`Update available` means the tracked channel differs, not a vulnerability finding,
proof that it is newer than a locally built image, or permission to install it.
Valheim game binaries are separate from its container image.

Custom-built Cloudflare Caddy, website releases, compatibility-pinned Immich
Postgres, and unknown repositories deliberately report `N/A`: they need
separately defined version/compatibility policies. Registry failures and unsupported
manifest formats show `Check failed`, with a fixed diagnostic reason in the
expanded row and the oneshot journal (never raw CLI errors or credentials).
Checks older than 36 hours or future timestamps show `Stale`; absent results or
replaced containers/images show `Not checked`. None can produce a checkmark. A group gets
a checkmark only when every member has a fresh successful check; any known update
takes precedence over unverified members. Groups mixing current and unsupported
members show `Partial`. Expanded rows show the check time/channel and reason.

For owner-authorized deployment use the existing dashboard deployment procedure.
After deployment, inspect `systemctl list-timers homelab-updates.timer` and the
oneshot journal. An explicitly authorized `systemctl start homelab-updates.service`
can populate the cache before the first nightly run. Verify real registry access,
platform handling, container grouping and health on the host; local fixture tests
are not a live update audit. No automatic installation or reboot is implemented.

## Dashboard access and operation safeguards

HTTP binds to one explicit **RFC1918 LAN or loopback IPv4 address**, never a
wildcard/public address. The homelab uses `192.168.68.111:8787` and allows
`192.168.68.0/24`; reusable defaults stay loopback-only. The real TCP peer must
match the configured private CIDR allowlist (or loopback); forwarding headers
are ignored. Missing connection metadata fails closed. Host checks
reject DNS rebinding, mutations require a same-origin request plus a random token,
and CSP denies framing/inline scripts. This is not a public, multi-user auth
system: **anyone on the allowed LAN can control the game**, over unencrypted HTTP.
Use only a trusted LAN. Do not forward the port, publish it in Caddy, or use a
public proxy that rewrites public client addresses to trusted LAN addresses.

Operations share the existing filesystem lock; the broker reports busy rather
than queuing simultaneous browser operations. CLI operations can also hold the
lock. A failed/timed-out request is not proof that a game operation was canceled:
check status before retrying. A2S split/compressed or malformed packets return
unknown, never zero; monitoring uncertainty resets the idle countdown.

## Deployment and migration

Follow [dashboard deployment/access](../../docs/valheim.md#private-dashboard).
Ansible preserves existing `world.json`, saves, and manual archives. The Rust
controller reads the existing config/state shapes; Ansible adds `query_address`.
The next idle sample safely resets any incompatible countdown. Manual backup
archive layout remains `world.json`, `saves/`, `config/`, `docker-compose.yml`.
Old Python runtime code is removed only after the Rust binaries are installed.

The Home Tools shell redirects `/` to `/valheim`. It includes status/player count,
start/stop/restart, saved-world discovery, world selection/creation, and confirmed
deletion. There is no public authentication, backup UI, or extra reverse proxy.
The new-world form accepts an optional case-sensitive seed (1–10 letters/numbers).
Blank uses native random generation; existing worlds cannot be reseeded. See
[seeded world creation](docs/world-seeds.md) for the metadata format, safeguards,
and real-game acceptance steps. No mods or extra services are required.
`--allow-host lab.mathijs.se` explicitly allows that DNS name without relaxing
the real-peer network allowlist. `--trusted-proxy 172.18.0.2/32` separately trusts
that exact private proxy peer and its HTTPS forwarding scheme; Ansible discovers
these addresses from the configured Caddy container. Forwarded client addresses
are never trusted. See [private DNS and trusted HTTPS](../../docs/home-tools.md).
