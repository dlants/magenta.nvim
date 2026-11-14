# Objective and Context

"within a thread, I want to provide an estimate of the cost of the thread overall." Follow-up: "Yes, roll up the full cost - subagent subtrees and all."

- `Usage` (`node/server/src/providers/provider-types.ts`): `inputTokens`, `outputTokens`, `cacheHits` (anthropic cache reads / openai cached tokens), `cacheMisses` (anthropic cache writes).
- Usage is produced per request in `providers/anthropic-inference.ts` (~L319, sets `latestUsage` and `messageStopInfo`) and `providers/openai-inference.ts` (~L186, `attachStopInfo`).
- `ThreadCore` (`thread-core.ts`) owns the manager and is replaced on compaction, so its message log does not reflect lifetime spend. `Thread` (`thread.ts`) survives replacement.
- `ThreadCompactor` (`compaction/compactor.ts`) spawns `compact` children with `parentThreadId` and `fastModel`, then deletes them.
- `Session` (`session.ts`) holds records with `parentThreadId`, `buildChildrenMap()`, and deletion.
- `protocol/state.ts` builds `ProtocolThreadState` (has `latestUsage`).
- `node/nvimclient/chat/thread-view.ts` renders usage (`renderUsage`, status line).
- Model per thread comes from `ProviderProfile.model` (`context.profile` in ThreadCore).

# Design

1. Pricing table `providers/pricing.ts`: per-model USD per million tokens for input, output, cacheRead, cacheWrite. Model ids are matched by prefix/normalized substring (e.g. `claude-sonnet-4`, `claude-opus-4`, `claude-haiku-4`, `gpt-5`, bedrock ids like `us.anthropic.claude-...`). Options (`options.json` key `pricing`) can add/override entries; parse in `config/options.ts` like other options. Unknown models yield no estimate.
2. Each `Thread` keeps lifetime `Spend`: accumulated usage per model plus derived cost. ThreadCore reports each completed request's usage+model through a new `ThreadCoreCallbacks.onUsage(model, usage)`; Thread accumulates it only while that core is current, matching the existing notification-forwarding rule. Forks copy the source's spend at construction.
3. Every completed request is counted exactly once: hook at the point where the manager records stop info (one completed request = one usage), not by scanning the log.
4. Subtree roll-up lives in `Session`: `getSubtreeSpend(id)` = own spend + retired spend + sum of live children's subtree spend. When a thread is deleted (including compact children and finished subagents), Session adds its subtree spend into its parent's `retiredSpend` before removing the record, so spend never disappears.
5. Protocol: `ProtocolThreadState` gains `spend: { own: SpendSummary; total: SpendSummary }`. Thread state must republish when a descendant's spend changes: Session notifies ancestors' thread topics on child usage updates.
6. View: status line shows `~$X.XX` (total) and, when total ≠ own, `(this thread ~$Y.YY)`. If any usage was from an unpriced model, suffix `+?`.

## Interfaces

```ts
// providers/pricing.ts
export type ModelPrice = { input: number; output: number; cacheRead: number; cacheWrite: number }; // USD / 1M tokens
export function findModelPrice(model: string, overrides?: Record<string, ModelPrice>): ModelPrice | undefined;
export function usageCost(price: ModelPrice, usage: Usage): number;

// spend.ts
export type Spend = { byModel: Record<string, Usage> };
export type SpendSummary = { usd: number; unpricedTokens: number; usage: Usage };
export function addUsage(spend: Spend, model: string, usage: Usage): Spend;
export function mergeSpend(a: Spend, b: Spend): Spend;
export function summarizeSpend(spend: Spend, overrides?: Record<string, ModelPrice>): SpendSummary;
```

## Invariants

- Spend survives compaction and core replacement.
- Each provider request is counted once (retries that failed without usage add nothing; aborted streams add whatever usage was reported, if any).
- Deleting a descendant never lowers an ancestor's total.
- Compact children are priced with their own (fast) model.
- `forceToolUse` calls (titles, etc.) are out of scope for v1 unless trivially attributable; note in code if skipped.

# Stages

## pricing + spend math
- Goal: `pricing.ts`, `spend.ts`, options override parsing.
- Tests: known model prices a Usage correctly incl. cache read/write; bedrock-style id resolves; override replaces default; unknown model counts as unpriced.
- Status: Done. `providers/pricing.ts`, `spend.ts` (+ `EMPTY_SPEND`), `spend.test.ts`; `ServerOptions.pricing?` parsed by `parsePricing` in `config/options.ts` (user options only, invalid entries warned and skipped).
- Decisions: model ids normalized (lowercase, `.`→`-`) and matched by longest contained key; overrides checked before defaults. `usageCost` assumes `inputTokens` excludes cache tokens (anthropic semantics); stage 2 must verify openai usage (where `cacheHits` may be included in input) and subtract if needed. Default prices are approximate list prices.
- Review fixes: `isModelPrice` type guard in `config/options.ts` (no casts); tests for longest-key match (opus-4-5 vs opus-4, gpt-5-mini vs gpt-5), override precedence over a longer default key, non-object `pricing` warning. Deferred: branded `ModelId`/`ModelIdPattern` keys (low value for now); encoding the inputTokens-excludes-cache semantics — stage 2 should normalize openai usage at the provider boundary (subtract cached tokens from `inputTokens` in `openai-inference.ts`) so `Usage` always has anthropic semantics, and update the `usageCost` comment accordingly.
- Note: `thread-compact-view.test.ts` and `watched-resources.test.ts` (nvim project) failed on HEAD 9bd164e from stale render expectations; fixed during stage 2 review by updating the expected strings (`  compact 1/1:`, `gh: … [ tracked`).

## per-thread spend
- Goal: `onUsage` from ThreadCore, accumulation on Thread, fork copy.
- Tests (tier A harness): two turns accumulate; spend persists after a forced compaction; fork starts with source spend.
- Status: Done. New `StreamEvent` variant `{ type: "usage" }` emitted by both managers exactly where `latestUsage` is set (once per completed request); `runToolLoop` forwards it via `ToolLoopDeps.onUsage` (handled before the streaming-activity guard); ThreadCore calls `ThreadCoreCallbacks.onUsage(profile.model, usage)`; `Thread.spend` accumulates only for the current core and calls `handleUpdate`. Forks copy `source.spend`; rewinds/compaction keep it.
- Decisions: OpenAI normalization already existed in `usageFromResponse` (`providers/openai.ts`, subtracts cached tokens), so no change in `openai-inference.ts`. Compact children's spend is on their own Thread (fast model) and is not yet rolled up into the parent — stage 3. `forceToolUse` calls (titles) are not counted.
- Tests: `thread-compact-flow.test.ts` "accumulates spend across turns and keeps it through compaction"; `fork-flow.test.ts` "fork starts with the source thread's spend".
- Review fixes: added "sums spend over every request of a tool loop" (tool_use request + follow-up, `thread-compact-flow.test.ts`); OpenAI usage emission asserted in `openai-inference.test.ts` via new `onUsage` option on the test agent (`test-helpers.ts`). Deferred: no test for the stale-core guard in `Thread` `onUsage` (needs a retired core reporting late usage; low priority).

## subtree roll-up in Session
- Goal: `getSubtreeSpend`, retired spend on deletion, ancestor notifications.
- Tests: subagent usage appears in parent total; compact children's cost is in parent total after they're deleted; deleting a finished subagent keeps the total.
- Status: Done. `Session.getSubtreeSpend(id)` (`session.ts`) = `retiredSpend[id]` + own `thread.spend` + live children recursively. `deleteThread` (children deleted first, recursively) folds the deleted thread's subtree spend into the parent's `retiredSpend` before removing the record. In the per-thread `onUpdate` callback, Session compares `thread.spend` by reference (`lastSeenSpend`; `addUsage` returns a new object) and on change emits `"changed"` for each ancestor id, so ancestor thread topics republish only on spend changes, not every streaming update.
- Decisions: compact children are not deleted by the compactor after a run in the current code (they persist as `parentThreadId` children), so they're counted as live children; deletion still folds them. Forks are not children (`origin`, not `parentThreadId`), so their spend is not rolled into the source.
- Tests: `spawn-subagents-flow.test.ts` "rolls subagent spend into the parent's subtree total, also after deletion"; `thread-compact-flow.test.ts` "keeps compact children's spend in the parent total after they are deleted".
- Review fixes: `spawn-subagents-flow.test.ts` "notifies ancestors only when a descendant's spend changes" (streaming without usage emits nothing for the root; the yielding request does) and "keeps a grandchild's spend in the root total when the middle thread is deleted" (root → subagent → nested subagent).

## protocol + view
- Goal: `spend` in `ProtocolThreadState`, rendered in thread-view status.
- Tests: protocol state includes spend and updates when a child completes a request; a tier C render test only if an existing thread-view test pattern makes it cheap.
- Status: Done. `ProtocolThreadState.spend: { own, total }` (`protocol/state.ts`) from `summarizeSpend(thread.spend | session.getSubtreeSpend(id), session.getPricing())`. Pricing overrides flow via optional `SessionHost.getPricing?()` (implemented by `ServerSessionHost` from `ServerHostOptions.pricing`); `Session.getPricing()` forwards it. `SpendSummary`/`Spend` exported from the server barrel. View: `renderStatus` now takes `spend` and appends `renderSpend(spend)` (`thread-view.ts`) to every status line: `~$X.XX`, `+?` if unpriced tokens, `(this thread ~$Y.YY)` when the formatted totals differ; nothing when there's no usage at all.
- Decisions: the ancestor republish already comes from stage 3's `"changed"` emits. Mock-provider model is unpriced, so 3 `thread.test.ts` snapshots now end with `~$0.00+?` (patched by hand; the snap file also has 7 pre-existing obsolete entries left untouched).
- Tests: `spawn-subagents-flow.test.ts` "includes own and subtree spend in protocol thread state"; `thread-view.node.test.ts` "renders spend with own cost and unpriced marker".
- Review fixes: `renderStatus` `spend` param is required (no `| undefined`); `SessionHost.getPricing()` is required (`TestSessionHost.pricing` field + `getPricing`); test "prices spend with host pricing overrides" (`spawn-subagents-flow.test.ts`, via `Session.getPricing` → `threadState`; does not exercise `ServerSessionHost` options reading, which is a one-line passthrough); `renderSpend` empty-spend assertion added. Not done: model-id-keyed pricing record — no `ModelId` type exists and pricing keys are substring patterns, not model ids.
