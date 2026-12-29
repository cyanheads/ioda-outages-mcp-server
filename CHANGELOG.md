# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.3.5](changelog/0.3.x/0.3.5.md) — 2026-12-29

Add local folded country/region search, cross-source merged outage events, multi-entity and active-probing loss/latency signals, open-event notices, and compact content formatting.

## [0.3.4](changelog/0.3.x/0.3.4.md) — 2026-12-20

Compare selected entities in one IODA ranking, event search, or alert feed. Outage windows can span 31 days for up to 20 explicit codes and 28 days otherwise.

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-12-10

Page through more IODA entities, alerts, and rankings per call, and resolve exact entity codes in one page.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-11-21

Find outage events newest-first or by score, and account for source-specific publication lag in status coverage.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-11-01

Count inputs take one served cap each (limit 1000, maxPoints 10000) with no response byte budget, and IODA_CLAMP_LIMITS=false enforces the caps; ioda_get_signals serves gtr for countries; notices name IODA placeholder regions and ASNs, pre-2022 archive gaps, and trailing buckets not yet published; entity queries match literally.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-28

Publishes the ioda-outages-guide agent skill over MCP (skill://ioda-outages-guide/SKILL.md) and in the npm package, Docker image, and .mcpb bundle, and moves to mcp-ts-core 0.13.18, which stops the HTTP transport retaining memory per request under Bun and drops repo-local and framework build-only files from the bundle.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-10-24

Adds method exclusions for outage investigations and clarifies detection boundaries, related-scope membership, and coarse signal evidence.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-21

Adds ioda_summarize_outages for IODA's ranked per-entity outage scores, relatedTo scopes for listing a country's regions and networks, and geoasn entities. Fixes unknown-entity status, unscoped event timeouts, and trailing-bucket freshness.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-10-21

Internet outage investigation with keyless IODA evidence.
