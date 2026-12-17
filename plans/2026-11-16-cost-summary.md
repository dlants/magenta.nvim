# Objective and Context

"I'd like to be able to show how much I spent on a given day and then also how much I spent over a month or so. I think we can do this by saving the cost rollups into the archive and then reconstructing this information off of the archive. I'm thinking maybe a new page off of the thread overview so we have a link from the thread overview to the archive. I think we can add another link that will show a cost summary."

Builds on `plans/2026-11-12-thread-cost-estimate.md` (per-thread `Spend`, `summarizeSpend`, pricing overrides, `Session.getSubtreeSpend`).

- `Thread.spend` / `coreCallbacks().onUsage` (`node/server/src/thread.ts` ~L270, ~L351): one call per completed request with `(model, usage)`.
- `ThreadLogger` / `ThreadLogEntry` (`node/server/src/thread-logger.ts`): append-only `conversation.jsonl` + `meta.json` per thread under `MAGENTA_TEMP_DIR/threads/<id>/`. `archiveThread` wraps `ThreadCallbacks` to feed the logger.
- `thread-assembly.ts` (~L125): every assembled thread (root, subagent, compact, fork, reflect) is archived through `archiveThread`.
- `archive.ts`: `listArchivedThreadIds`, `readThreadMeta`, `readArchivedThreadLog`, `isThreadLogEntry`, `threadCreatedAt`, `listArchivedThreads` (filters to root/script threads).
- `spend.ts`, `providers/pricing.ts`: `addUsage`, `summarizeSpend(spend, overrides)`.
- `node/nvimclient/chat/chat.ts`: `renderThreadOverview` (~L1297, `[ archive]` link → `archive-open`), chat `state` union (~L116) with `archive` / `archive-thread-selected`, archive loading via `listArchivedThreads` (~L923).

# Design

Record usage events, not rollups. Each archived thread appends one `usage` entry per completed request (timestamp, model, usage) to its own `conversation.jsonl`. The cost page scans all archives (including subagent/compact/fork ones, which are archived separately), buckets entries by local day of their timestamp, and prices them with `summarizeSpend`.

Why per-request entries instead of a saved subtree rollup:
- A day/month report needs to attribute cost to *when* it was spent; a thread running across midnight, or resumed days later, would be misattributed by a single total.
- Each request is logged exactly once, by the thread that made it. Summing across all archives therefore counts everything once with no subtree math: subagents and compact children have their own archives, and forks only log requests made after the fork (the copied `source.spend` is never re-logged). Saved subtree rollups would double-count when summed.
- Prices are applied at read time, so pricing overrides/corrections apply retroactively. Trade-off: if list prices change, old days get repriced. Acceptable for an estimate; noted in the view ("estimated at current prices").

Flow:
1. `Thread` gains `ThreadCallbacks.onUsage?(model, usage)`, invoked from the core `onUsage` (after the stale-core guard). `archiveThread` wraps it to call `archive.recordUsage(model, usage)`.
2. `archive.ts` gains `readArchivedUsage(threadId)` (filters `usage` entries) and `buildCostReport({ since, pricing })`. It lists thread ids and skips threads whose `conversation.jsonl` mtime is older than `since` (creation time is not enough, since old threads can be resumed). It reads the rest and buckets `usage` entries by local `YYYY-MM-DD` day.
3. Protocol/client: the client already reads archive files directly (`listArchivedThreads` in chat.ts), so the cost page follows the same pattern and calls `buildCostReport` from the client. Pricing comes from server options, so expose it via an existing read path: add `pricing` to the `global` protocol state (or a `getPricing` query) rather than reading options in the client.
4. View: new chat state `{ state: "cost-summary"; report: CostReport | undefined }`, opened by a `[ cost]` link next to `[ archive]` in `renderThreadOverview` (`cost-summary-open` msg). Navigate-up returns to the overview like archive does. Content:
   - Today: `~$X.XX`
   - Last 7 days / last 30 days / this calendar month totals
   - Per-day list for the last 30 days, newest first (`2026-11-16  ~$4.12`), days with no spend omitted
   - `+?` marker on any bucket with unpriced tokens
   - `r` refreshes (re-scan).

## Interfaces

```ts
// thread-logger.ts
| { type: "usage"; timestamp: string; model: string; usage: Usage }
recordUsage(model: string, usage: Usage): void;

// thread.ts
type ThreadCallbacks = { ...; readonly onUsage?: (model: string, usage: Usage) => void };

// archive.ts
export type DayKey = string; // "YYYY-MM-DD", local time
export type CostReport = {
  days: Array<{ day: DayKey; spend: SpendSummary }>; // newest first, only days with usage
  generatedAt: string;
};
export async function buildCostReport(opts: {
  since: Date;
  pricing?: Record<string, ModelPrice>;
  baseDir?: string;
}): Promise<CostReport>;
```

Range totals (today / 7d / 30d / month) are computed in the view by summing per-day `SpendSummary` values (`usd` and `unpricedTokens` are additive).

## Invariants

- Every completed request produces exactly one `usage` entry, in the archive of the thread that made it; forks never re-log copied spend.
- Archive writes stay best-effort and never block execution.
- Old archives without `usage` entries contribute nothing (no crash); the page notes that spend is only tracked from this version on.
- `isThreadLogEntry` must accept the new variant, or older readers silently drop it.
- Days are bucketed in local time.
- Archive scanning must be bounded: only threads touched since `since` are read.

# Stages

## record usage in the archive
- Goal: `usage` log entries written for every request.
- Tests (tier A/B, real tmp `baseDir`): two-turn root thread writes two `usage` entries with the request models; a subagent's requests land in the subagent's archive, not the parent's; a fork logs only post-fork requests; a forced compaction's compact child logs its own fast-model usage.
- Status: Not implemented.

## cost report from archives
- Goal: `buildCostReport` buckets and prices usage across archives.
- Tests (tier B, tmp dir with seeded jsonl): entries on two days bucket separately; a thread spanning midnight splits across days; pricing overrides apply; unpriced model yields `unpricedTokens`; thread dirs older than `since` are not read; malformed/legacy logs are ignored.
- Status: Not implemented.

## cost summary page
- Goal: `[ cost]` link in the thread overview opens the summary page; navigate-up returns; refresh re-scans.
- Tests: `thread-view`-style node test for the pure render of a `CostReport` (today/7d/30d/month + per-day lines, `+?`); one tier C test following `archive-view.test.ts`: seed archives, press `<CR>` on `[ cost]`, assert totals visible.
- Status: Not implemented.

# Open points
- Per-thread breakdown on the page (top threads per day) needs mapping subagent/compact usage to their root; the archive has no parent link today. v1 shows totals only; adding `parentThreadId` to `meta.json` would enable it later.
- Pricing delivery to the client: global protocol state vs. a one-off query.
