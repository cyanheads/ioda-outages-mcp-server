<div align="center">
  <h1>@cyanheads/ioda-outages-mcp-server</h1>
  <p><b>Investigate Internet outages with IODA events, alerts, and connectivity signals via MCP. STDIO or Streamable HTTP.</b>
  <div>6 Tools • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.3.3-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/ioda-outages-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.4.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/ioda-outages-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/ioda-outages-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.0.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/ioda-outages-mcp-server/releases/latest/download/ioda-outages-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22ioda-outages-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fioda-outages-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://ioda-outages.caseyjhand.com/mcp](https://ioda-outages.caseyjhand.com/mcp)

</div>

---

## Overview

Internet outage evidence from [IODA](https://ioda.inetintel.cc.gatech.edu/), using its public v2 API. Resolve countries, regions, and autonomous systems; inspect recent detections and measurement coverage; then investigate events, alert transitions, per-entity outage rankings, and numeric signals. Runs over stdio, stateless Streamable HTTP, or the public hosted endpoint above, without an API key.

### Tools

| Tool | Description |
|:---|:---|
| `ioda_search_entities` | Resolve country, region, ASN, or geoasn names and codes |
| `ioda_get_status` | Inspect recent detection evidence and coverage across three numeric sources |
| `ioda_find_outages` | Retrieve overlapping outage events for an entity or globally |
| `ioda_summarize_outages` | Rank the entities of one type by IODA's per-window outage score |
| `ioda_get_signals` | Fetch BGP, active IPv4 /24 probing, Merit telescope, or country-level Google Transparency Report traffic numeric series |
| `ioda_get_alerts` | Retrieve detection and recovery transitions with source baselines |

### Skills

| Skill | Description |
|:---|:---|
| `ioda-outages-guide` | Investigate Internet outages with the `ioda_*` tools — resolving places and networks to IODA codes, publication lag, signal resolution, and reading detections and rankings without over-claiming |

## Capability reference

### `ioda_search_entities` <sub>tool</sub>

- Required `entityType: country | region | asn | geoasn` (a geoasn is one ASN within a region or country); choose `query` (up to 200 UTF-16 code units after trimming, matched literally as a case-insensitive name substring) or `entityCode`, or omit both to list the type. Country codes use two letters, regions use IODA numeric codes, ASNs use decimal digits with an optional `AS` prefix (`AS58224` or `AS 58224`), and geoasns join an ASN and a region or country code (`40934-576`, `59962-IR`).
- Optional `relatedToType` and `relatedToCode` list `entityType` entities within one country, region, ASN, or geoasn; both or neither, `entityType` required, no `entityCode`, and a scope combines with `query`. Region `0` is a valid direct code for the catch-all “Unknown Region in Unknown Country”. IODA ignores it as a related scope, so the server rejects that scope.
- `limit` is at least 1, default 20, served at most 2,800. Pages start at 0. An exact code lookup ends on page 0, even when `limit` is 1. Returns original `entities`, `pagination`, and `provenance`; a metadata match does not establish measurement coverage. Region pages can include IODA geolocation catch-alls named `[Invalid Region (N)]` or `Unknown Region in <country>`; a notice names their codes, and the rows stay as IODA returns them. An `asn` `entityCode` IODA holds no record of returns a placeholder row with `attrs.ip_count` "0"; a notice names it.

---

### `ioda_get_status` <sub>tool</sub>

- Required `entityType` (`country`, `region`, `asn`, or `geoasn`) and `entityCode`; `lookbackHours` is at least 1, default 6, served at most 24 with a notice naming the uncovered earlier window. Collects events, alerts, and `bgp`, `ping-slash24`, and `merit-nt` summaries within the returned `window`.
- `detection` is `observed`, `none_returned`, or `unknown`; source `coverage` is independently `recent`, `stale`, `no_data`, or `unknown`. `recent` means the latest completed native observation ended within the source's publication allowance, inclusive. Trailing completed null buckets within that allowance count as `pendingCount`. `applied.signals.publicationAllowances` gives the policy in seconds: 1,800 for `bgp` and `ping-slash24`, 10,800 for `merit-nt`. The legacy `applied.signals.publicationAllowanceSeconds` stays at 1,800 for older readers.
- Each `signals` entry carries IODA's `unit` for its source (`Visible /24s`, `Up /24s`, `Unique Source IPs`); `latest`, `minimum`, and `maximum` are in that unit.
- `components` disclose partial failures and standalone-tool recovery. Event/alert pages carry continuation metadata; raw samples come from `ioda_get_signals`. When every component fails, recovery names `ioda_get_status` and preserves the classified failure’s retry guidance; an unknown country, region, or geoasn code fails with `entity_not_found`. IODA answers an unknown `asn` code with a placeholder instead; when no event, alert, or series came back for an `asn`, a notice says a returned `ioda_search_entities` row does not confirm IODA holds data for it.

---

### `ioda_find_outages` <sub>tool</sub>

- Required `from` and `until`; optional `entityType` (`country`, `region`, `asn`, or `geoasn`), `entityCode` or `entityCodes`, and `source: bgp | ping-slash24 | merit-nt | gtr`. Omit entity filters for global scope; a code requires its type. Optional `relatedToType` and `relatedToCode` limit results to `entityType` entities within one country, region, ASN, or geoasn (both or neither, `entityType` required, no direct codes). `limit` is at least 1, default 20, served at most 1,000.
- `order` defaults to `time_asc` (oldest start first). Use `time_desc` for newest starts or `score_desc` for highest raw event scores. Use `source` with `score_desc` to compare events on one score scale. IODA orders the events it evaluated before paging and the response echoes `applied.order`, including on empty pages. Keep it fixed across pages.
- Returns source `events`, `pagination`, and `provenance`. Starts may precede the window and an end clipped at `until` does not establish recovery.
- `includeAlerts` defaults to false; `extendWindowSeconds` is at least 0, served at most 1,209,600. Omitted, it is 1,209,600 with `entityType` and 86,400 without it, because large global extensions can time out; the applied value is echoed, and a notice discloses the global default. Global searches over multi-day windows can still time out: narrow the window or add `entityType`. Zero extension can miss long-running detections.

---

### `ioda_summarize_outages` <sub>tool</sub>

- Required `entityType`, `from`, and `until`; optional `entityCode` for one entity, `entityCodes` for a selected set, or `relatedToType` and `relatedToCode` to rank `entityType` entities within one country, region, ASN, or geoasn (both or neither, no direct codes). `limit` is at least 1, default 20, served at most 1,700; `extendWindowSeconds` is at least 0, default 1,209,600, served at most 1,209,600. There is no `source` input.
- Returns `summaries` in IODA's order, descending `scores.overall`, with `pagination` and `provenance`. Each row carries the `entity`, `event_cnt` (IODA's count of source events before merging), and unmodified `scores`: `overall` plus one sum of event scores per `<source>.<method>` key. For each group of overlapping events, IODA multiplies the highest scores for each fully qualified source identifier. It sums those products into `overall`, excluding `merit-nt`-only groups that started more than three days before `from`. Their events still count toward `event_cnt` and the per-method totals, so a positive telescope score can accompany a zero `overall`.
- Scores are window totals for ranking the rows of one request, not current status, and are not comparable across requests with different windows. Large type-only rankings (every region, for example) can time out; add `entityCode` or a related scope. Region rankings, like region events and alerts, can include the catch-all rows described above; a notice names their codes. An empty result is not an all-clear.

---

### `ioda_get_signals` <sub>tool</sub>

- Required entity pair (`entityType` may be `geoasn`), `from`, `until`, and `source: bgp | ping-slash24 | merit-nt | gtr` (`gtr` covers countries only; `ucsd-nt` is not supported). `maxPoints` is at least 1, default 200, served at most 10,000: an upstream aggregation target, not a hard returned-sample cap.
- Returns every numeric subtype in `series`, source-specific `semantics` (measurement, IODA's `unit`, caveat; `gtr` reads `Traffic`, to compare a country with its own history), and `provenance`. An unknown country, region, or geoasn code fails with `entity_not_found`. Returned `until` is an exclusive bucket bound; alignment can extend beyond requested bounds. Coarse series carry a notice: values need not equal an unweighted mean of finer returned buckets, and non-null aggregates cannot establish complete finer-resolution coverage. Values, nulls, and units remain unchanged; status coverage stays `unknown` for coarse series.
- Trailing nulls are not zero connectivity. A notice counts each series' trailing nulls as not yet ended, pending (ended within the publication allowance before the call: 1,800 seconds for `bgp` and `ping-slash24`, 10,800 for `merit-nt` and `gtr`), or missing; the first two are usually unpublished, so end the window at least the allowance plus one bucket step before the call, since the last returned bucket can end after `until`. A coarse last non-null bucket inside the allowance can aggregate only the samples published so far. Interior nulls stay missing observations.
- An empty `series` gets a notice by case: `gtr` for a region, ASN, or geoasn (it covers countries only); a window ending by the source's archive start, which says IODA holds nothing earlier instead of suggesting another code or window; a window starting inside the publication allowance, which IODA may not have published yet; an `asn`, where a returned search row does not confirm data and `attrs.ip_count` "0" marks IODA's placeholder.

---

### `ioda_get_alerts` <sub>tool</sub>

- Required `from` and `until`; optional entity, source, and related-scope filters match `ioda_find_outages`; a related scope is served at page 0 only, because IODA cannot continue scoped alerts. `limit` is at least 1, default 20, served at most 1,600; `extendWindowSeconds` is at least 0, default 0, served at most 1,209,600.
- Returns `alerts`, `pagination`, and `provenance`, retaining source `level`, `condition`, `value`, and `historyValue` when reported. `value` and `historyValue` are in the source unit for `bgp`, `ping-slash24`, and `merit-nt`; for `gtr` IODA divides the detector’s Traffic measurements by 1,000,000 and truncates them. The raw bucket at the same time can differ after scaling. Use the alert’s paired values to measure a drop. A recovery's `historyValue` can be a baseline IODA re-based during a long event; compare its `value` with the detection's `historyValue` and `condition`. A missing transition does not establish health or rule out an event that began earlier.

---

### `ioda-outages-guide` <sub>skill</sub>

- Helps an agent investigate a shutdown or outage, check whether a place or network is degraded now, rank the worst-hit entities, and chart connectivity: where each IODA code comes from, `asn` versus `geoasn`, getting the clock from the server, publication lag, native signal resolution, and which conclusions the evidence supports
- Served over MCP as the resource `skill://ioda-outages-guide/SKILL.md` under the template `skill://{+path}`; also ships in `skills/` for plugin installs and the `.mcpb` bundle

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

IODA-specific:

- Keyless reads from a fixed HTTPS API origin; no local database or native helper.
- Historical windows use integer Unix seconds UTC: `from < until <= now`. Signals allow 31 days. Rankings, events and alerts allow 28 days, or 31 days with 1–20 distinct explicit codes. Alerts include transitions at both bounds (widened by extension); events and summaries include starts at `until`. Adjacent windows can duplicate boundary detections. Signal bounds describe aligned buckets; status echoes the requested window across components with different selection rules. IODA's API holds no outage detections before 2022-01-26 UTC and no `merit-nt`, `bgp`, or `ping-slash24` observations before 2022-01-09, 2022-01-18, and 2022-02-02 (`gtr` has no start); an empty result for a window ending by then says so instead of suggesting another code or a wider window.
- `ignoreMethods: string[]` on events, alerts, and rankings excludes detections upstream before event construction and scoring: `source.method`, `source.*`, or `*.method`, with sources `bgp`, `ping-slash24`, `merit-nt`, and `gtr`. Case/whitespace normalize and duplicates collapse; an empty array excludes nothing. Known pairs are `bgp.median`, `ping-slash24.median`, `merit-nt.median`, and `gtr.sarima`. Well-formed exclusions that match none of those pairs are forwarded and echoed in `applied.ignoreMethods`, with a notice naming them as unlikely to exclude detections. Malformed terms and `*.*` fail `invalid_arguments`; an explicit `source` plus its own `source.*` fails `invalid_ignore_methods`. Keep exclusions fixed across pages and ranking drill-downs; provider scores and order are preserved.
- To compare countries, for example, pass `"entityType": "country", "entityCodes": ["CI", "PF", "TV"]` to rankings, events or alerts. Provide 1–500 distinct codes of one type without `entityCode` or a related scope. The server normalizes and deduplicates the list in `applied.entityCodes`, sends one request per page and preserves IODA’s order. Explicit alert selections can continue past page 0. Only a complete first page names codes without rows. IODA can silently omit unknown codes, so absence proves neither coverage nor an all-clear.
- Every related-scope outage response warns that membership coverage is unverified, even on short or empty pages. Page `ioda_search_entities` with the same entity type, scope, and limit, then remove the scope and pass selected codes together in `entityCodes` with the original window, source/exclusions, event order, extension, and paging limit; each response supplies the concrete calls. `pagination.more` describes row pages, not scope completeness.
- Pagination is zero-based; follow `nextPage` with filters and `limit` unchanged. `more: "possible"` signals possible continuation, not a known total; restart at page 0 after changing the limit.
- When resuming an entity, ranking, or alert search started on v0.3.2 with a requested `limit` above 1,000, use `limit: 1000` to keep the old page offsets. To use larger pages, restart at page 0.
- Numeric inputs have no advertised maximum: a larger `limit` (2,800 for entity search, 1,700 for rankings, 1,600 for alerts, and 1,000 for events), `maxPoints` (10,000), `lookbackHours` (24), or `extendWindowSeconds` (1,209,600) is served at the cap, and a notice names the requested value, the served value, and the route to the rest. Minimums and non-integers fail argument validation. With `IODA_CLAMP_LIMITS=false`, each cap is the schema maximum and a larger value fails `invalid_arguments`.
- Shared request pacing allows one in-flight request and at least two seconds between starts, with a 45-second invocation deadline. Each standalone request with an entity type gets up to 30 seconds, including the body. Global requests and each status component get up to 10 seconds. Avoid concurrent investigations.
- IODA describes macroscopic connectivity. Missing detections are not an all-clear; source scores are not universal severity, and observations cannot establish a shutdown cause or one office's connectivity.

Agent-friendly output:

- Provenance — endpoint links, fetch times, and the original Georgia Tech Research Corporation attribution accompany returned evidence; `applied` echoes effective inputs.
- Explicit uncertainty — null samples, missing fields, source coverage, and partial component failures stay distinct.
- Complete responses — `content[]` and `structuredContent` carry the same data, enrichment included, and a page is never shortened to fit a size budget. An upstream body over 4 MiB fails `upstream_schema`.

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http ioda-outages-mcp-server https://ioda-outages.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add ioda-outages-mcp-server -- npx -y @cyanheads/ioda-outages-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "ioda-outages-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/ioda-outages-mcp-server"]
    }
  }
}
```

IODA needs no API key or account, only outbound HTTPS to `api.ioda.inetintel.cc.gatech.edu`. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

One server-specific variable, then the common framework variables:

| Variable | Description | Default |
|:---|:---|:---|
| `IODA_CLAMP_LIMITS` | Serve an over-cap `limit`, `maxPoints`, `lookbackHours`, or `extendWindowSeconds` at its cap with a notice. `false` rejects it with `invalid_arguments` and advertises each cap as the schema maximum. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` | HTTP bind address. | `127.0.0.1` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | Literal MCP route path, with no route patterns, query, or fragment. | `/mcp` |
| `MCP_PUBLIC_URL` | Public HTTP(S) base URL, with an optional path prefix. Omit credentials, query, and fragment. | — |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). Relative paths resolve from the server package. | `<app-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | Opt in to a daily summary of tool-call counts, failure types, and latency. Reports exclude argument values, results, and error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of framework overrides.

### Usage reports

Usage reporting is **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. Setting `DO_NOT_TRACK` to any value other than `0`, `false`, `no`, or `off` keeps reports off.

When enabled, the server sends tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown. Reports identify an install by a keyed hash of a random ID and exclude argument values, results, error messages, environment values, and hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/ioda-outages-mcp-server.git
  cd ioda-outages-mcp-server && bun install
  cp .env.example .env   # optional: `IODA_CLAMP_LIMITS` and framework overrides
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/ioda-outages-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/ioda-outages-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/ioda-outages-mcp-server:latest"]`. To build locally, `docker build -t ioda-outages-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | Server identity, tool registration, published skill, service lifecycle |
| `skills/` | `ioda-outages-guide/SKILL.md`, the published agent skill |
| `src/mcp-server/tools/definitions/` | Six read-only tools |
| `src/config/server-config.ts` | Server-specific environment configuration (`IODA_CLAMP_LIMITS`) |
| `src/mcp-server/tools/ioda-common.ts` | Shared input normalization, served caps and notices, rendering |
| `src/services/ioda/` | Fixed-origin API client, schemas, pacing, status assessment |
| `tests/` | Contract, service, and formatting tests |
| `docs/design.md` | Domain contracts, design decisions, API evidence |
| `docs/tree.md` | Generated directory inventory |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules, and [`docs/design.md`](./docs/design.md) for the domain contracts. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.signal` for cancellation, and `ctx.enrich` for applied inputs and notices
- Register new tools in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields, and keep both response surfaces complete

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0; see [LICENSE](./LICENSE). IODA data retains its Georgia Tech Research Corporation copyright and remains subject to the source's terms.

