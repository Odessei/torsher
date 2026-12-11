# Appbox maintenance

This directory contains publishable manifests. The live Compose project and its
credentials belong on the host. The image-only manifests do not replace the
live volumes, network or reverse proxy configuration.

## Dependencies and ownership

| Function | Runtime dependencies |
| --- | --- |
| Login, invites and sessions | Provider Apache and TLS, Traefik, Torsher, SQLite, session keys |
| Catalogue | Torsher, TMDB metadata and configured credentials |
| Search and torrent metadata | Torsher, Prowlarr or Jackett, configured indexers, FlareSolverr for selected sources |
| Playback | Traefik, Torsher, persistent library, torrent engine, tracker and peers for live downloads, FFmpeg for HLS |

The host kernel, Apache, host packages and service launcher policy belong to the
provider. Traefik has no Compose project label on the reference host. Treat its
live replacement as a manual operation until the lifecycle owner and supported
procedure are confirmed. The four application services use Compose. Their
settings and library volumes stay attached across image changes.

The running Torsher base image may contain read-only release overrides. The
scanner records their hashes and scans the selected code, TV/web assets and
engine binary separately. Runtime directories, SQLite files, secret files,
indexer settings and invite databases are out of scope for the artifact copy.
JavaScript bundle hashes identify the code even when a binary scan cannot infer
package identities. OSV covers the supported package manifests and lockfiles.

## Reports and update decisions

Run the systemd user timer in report-only mode. The journal lives under
`~/.local/state/appbox-security/`. Read `summary.log` for each run and
`journal.jsonl` for findings, data sources, versions, release identifiers,
errors and decisions. Both rotate after 5 MiB with six archives. The user
systemd journal retains unit exit status. Critical findings appear locally in
the JSONL report. External alert delivery awaits the owner's channel choice.
Install the pinned scanner with `bash ops/appbox/install-security-tools.sh --appbox`.
The user units are `appbox-security.service` and `appbox-security.timer`.
The image scanner records the database timestamp and fails on a missing,
invalid or more than 48-hour-old vulnerability database.

Findings count scanner records. Correlate duplicates and verify the affected
feature against the vendor advisory before assigning an operational priority.
A CISA KEV match, a reachable route and an available fix raise the priority.
An unavailable KEV feed is recorded separately. An advisory without a fix
remains open in the journal. Ubuntu package candidates describe the local apt
index. The provider must verify backports, planned kernel reboots and the
running versions of services outside this rootless Docker account.

Renovate checks npm, Go, Gradle and the pinned container images. A custom
manager extracts tags and digests from the Compose JSON manifests in this
directory. Changes go through a PR. CI scans the pinned Compose images,
records lockfile advisory results and builds a single Torsher image containing
the maintained patches. GitHub can require workflow approval for PRs created
with the repository token. Use a tested registry digest for a rollout.
The Dockerfile pins the base images. Package mirrors and build timestamps can
still change the byte-level output of an independent rebuild.

## Pilot and rollout

The Appbox security workflow packages and scans a single linux/amd64 image
on main pushes. Manual builds remain available through `package_source`.
The package contains OCI and Docker exports from one build, a scan of the
loaded image and checksums. The release tool verifies the artifact, manifest,
layers, image config, scan identity and exact revision before use.

Install the release tool alongside the existing Appbox tools and install the
user units in this directory. Enable `appbox-release-auto.timer`,
`appbox-release-prepare.timer` and `appbox-release.timer`.
The auto timer checks GitHub each minute and releases an eligible build when
viewing is idle. Active or unknown playback schedules the same revision for
another check in one hour. The retry time persists across service restarts.
The nightly timers prepare at 03:45 and apply at 04:00 Kyiv time. The 04:00
run applies an eligible image even if there is active playback or an hourly
retry is pending. Nightly, manual and routine releases share a deployment lock.

For an immediate manual rollout run
`systemctl --user start appbox-release@manual.service` on Appbox. This asks
for the latest verified main release and can interrupt an active stream.
The service journal records the result of a manual run.
For a reviewed database migration, run `appbox_release.py` with the same
settings as the service, adding `--reviewed-database-transition FROM_SHA TO_SHA manual`.
Use the full running and target revisions. This keeps the normal artifact checks,
the preflight on a database copy, and the backup before switching.
Every rollout mode backs up the data and uses the same verification and
rollback. A failed post-check restores the previous Compose configuration and
holds the failed revision for review.

Keep the private `release.json` settings file with mode 0600 on the host.
It supplies `repository`, `state`, `journal`, `lock`, `token_file` and the
bare `owner` and `guest` probe hosts. The GitHub token requires read access
to Actions artifacts only if public metadata is otherwise available. The
Appbox obtains artifacts over outbound HTTPS. The workflow receives no
Appbox credentials. Use the `prepare` mode for a rehearsal and check the
existing private journal for the selected revision and outcome.

For the owner-only proxy, prepare the new file-provider configuration from
the live routing settings with `proxy_config.py`. Preserve the allowlist,
trusted forwarding, loopback published port and shared backend network.
Mount the new configuration directory read-only and omit the Docker socket.
Use the old image and launch configuration for rollback. The public example
values in the pilot are for its isolated test only.

`compose.logging.json` is an opt-in overlay for the four managed services.
Render Compose before use and inspect its logging settings after the approved
recreation. Before setting CPU, memory or PID limits, verify the runtime cgroup
driver and controllers. Compose configuration alone does not prove that a
limit is enforced.

## Encrypted offsite backups

The optional `appbox-backup.timer` runs the backup service daily. Configure
`backup.json` and the referenced rclone config as private files. Use an age
recipients file with only the public recipient. Keep the identity outside
Appbox. The private settings are `recipients_file`, `rclone_config`,
`rclone_destination` and an optional `container` override.

The isolated backup process reads a consistent SQLite snapshot and both
keys from a read-only mount, checks the database, then encrypts the archive.
It retains 14 local archives and uses rclone copy, with a downloaded content
check on the new copy. Download and decrypt a real offsite archive with the
owner's identity in a private workspace before calling the backup verified.

`pilot.py` checks the pinned Traefik candidate in an isolated network
namespace. On Appbox it starts the previous local digest against the same
fixture to check rollback. The fixture covers trusted access, outside denial
with a supplied forwarding header, Range and HLS manifest transport. It does
not use production labels, tracker accounts or private hostnames.

`gate.py` is report-only. It reads the Torsher open-stream counter, connected
device activity and recent playback events. A live Range request counts even
when the viewer made no recent API request. By default the probe runs inside
the container through the host's existing Docker access. It reads the owner
record without writing to the database, authenticates the two loopback reads
with the application's signer, and returns only activity counts. The probe
uses the token only for those loopback reads and never prints or stores it.
`--stdin` and `--cookie-file` can still provide an explicit owner session.
Unknown activity and active viewing defer routine automatic deployment for
one hour. The nightly and manual modes record the same activity observation
before switching.

The nightly tool selects the exact main revision from a merged pull request
with passing Dependency Review and CodeQL checks. It also requires green CI,
Secret Scan and Appbox security runs on that main revision. Changes to the
database, managed service image pins or sources hidden by a live mount require
a coordinated rollout plan. The tool preserves the running Compose mounts
and recreates Torsher only.

Before any application rollout, use isolated copies or synthetic data to test
actual Torsher login, removed-access denial, active guest routes if enabled,
configured indexer search and metadata, local and test torrent playback,
seek, Range, HLS and preserved viewer state. Test restore with a compatible
backup before any migration. Keep the prior image and matching configuration.
After rollout verify the actual image digest and rerun the relevant probes.
Roll back and hold the dependency group if a post-rollout check fails. Remove
release overrides only after the fork image is shown to contain their behavior.

Keep real service addresses, keys and registry credentials outside this repo.
Use Compose `env_file` or mounted secrets at runtime. The Appbox image workflow
does not supply a TMDB key or other production secret to the build.

## GitHub evidence in the private journal

Use Dependabot alerts for detection and Renovate for update PRs. Keep
Dependabot security-update PRs disabled. GitHub manages its own notifications.
The journal collector adds context to existing scanner findings and sends no
additional notifications.

`github_journal.py collect --repo OWNER/REPO` reads alerts and CodeQL results.
Supply a credential over stdin or use `--token-file` with a private file for
read-only unattended collection. Restrict a dedicated credential to the
selected repositories and the GitHub permissions needed to read Dependabot,
code scanning, secret scanning, pull requests and Actions. Secret Scanning
requests use GitHub's redacted response mode. The output contains allowlisted
metadata only.

Pass the collector's JSON to `github_journal.py ingest --state <state-dir>`
over stdin on Appbox. Run the importer with the same account and state
directory as `security.py`. It records GitHub URLs, alert and advisory IDs,
analysis SHAs and release evidence in the existing JSONL journal. Related CVE
and GHSA identifiers are grouped into one incident. Identical polls reuse the
existing evidence entry. A read failure leaves the previous evidence in place
and records the failed query.

Use `--plan <private-fixes.json>` on the collector to associate an advisory
or alert with a fix. This example shows the input format. The repository names,
SHA and digest are placeholders.

```json
[
  {
    "repository": "example/project",
    "advisories": ["GHSA-xxxx-yyyy-zzzz"],
    "advisoryRepository": "example/vendor",
    "pr": 12,
    "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "workflows": [".github/workflows/ci.yml"],
    "target": {
      "service": "proxy",
      "digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  }
]
```

For an individual GitHub alert, supply its `kind` (`dependabot`,
`code-scanning` or `secret-scanning`) and `number`. Use the tested PR head
while the PR is open. After merge, record the exact merge SHA and evidence
from CI on the base branch. The importer marks Appbox `confirmed` only
after successful CI for that merged revision and a matching running image.
Supply a digest for a rebuild or fork and use a version only for a distinct
vendor release. Keep the plan and the journal outside the public repository.

## Cross-seeding

The Appbox cross-seed timer searches enabled Prowlarr and configured Jackett
indexers for each completed Torsher download. New torrents and tracker sources
enter the next scan. Misses are revisited daily. Transient failures retry after
15 minutes. Results are recorded in the private state directory.

Install the three `cross_seed*.py` modules under
`~/.local/state/torsher-cross-seed/tools` and the service and timer under the
user systemd configuration. The host needs `qbittorrent-nox`, `bwrap` and
access to the Torsher Compose deployment. Keep `policy.json` in the state
directory with mode `0600`. Its optional `trackers` object maps
`manager:definition` or `manager:display name` to an `instance` name and
allowed announce `domains`. Use the same instance name for two definitions
of the same site. Set `work_per_scan` to control the batch size. Run
`cross_seed.py --inventory` to check discovery before activating the timer.

The scanner uses complete, piece-verified BitTorrent v1 data. It starts a
loopback-only client per destination and provides read-only access to existing
files. Each client receives only the announce URLs assigned to that tracker.
Existing Torsher jobs are preserved. Check the tracker response and uploaded
bytes in the seed client to distinguish a registered seed from a transfer.

To stop the scanner, disable `appbox-cross-seed.timer` and stop the service.
The `torsher-cross-seed@` instances can also be stopped independently.

## Torrent inventory

`torrent_ui.mjs` serves the Torsher and cross-seed job lists together at
`/torrent-ui/`. It displays progress and transfer rates and links to the
Torsher Downloads page for management. The two processes share a Unix socket.

- On the host, run `node torrent_ui.mjs bridge SOCKET CROSS_SEED_STATE` with
  the existing cross-seed account. Keep the socket in a directory with mode
  `0700`. Use a service manager to start it and clean up stale socket files.
- In a front-end container, run `node torrent_ui.mjs web SOCKET TORSHER_ORIGIN`.
  Mount the socket directory read-only and use Torsher's internal HTTP origin.
  The process listens on port 8080. Configure its health check to expect a
  redirect from an unauthenticated request to `/torrent-ui/`.
- Scope the route to the owner's host and IP allowlist. Use the same HTTPS
  origin as the Torsher panel so its owner session applies to both paths.
  Keep the bridge, internal service ports and local instance settings private.
