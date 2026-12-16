# Objective and Context

> I want to consolidate the fork and reflect UI. I basically want all the UI to act like the reflect UI, and for "fork" and "reflect" threads to just vary what's inside the child thread. I still want fork to be able to reuse the cache from the parent thread.

Both kinds become "derived threads" with one origin shape, one creation flow, one lifecycle and one UI (right-pane child, anchor highlight in the source, derived overview, `-` pops a level). The only difference is how the child's conversation is built:

- reflect: a fresh thread seeded with an abridged transcript (`buildReflectSeed`), so it gets a fresh system prompt/tools.
- fork: `Thread.clone` of the source's native log truncated at the anchor, which is a byte-identical prefix of the parent's request and so hits the parent's prompt cache. A selection is added as a quoted prefix of the first user input, not as part of the cloned prefix.

Key entities:

- `ThreadOrigin` / `ReflectAnchor` / `ReflectionOriginAnchor` (`node/server/src/chat-types.ts`) — how a thread was derived; anchors are `ProviderMessage` indices + optional selection.
- `ThreadPreparation` / `ThreadInitialization` (`session.ts`, `thread-assembly.ts`) — `fork` clones, `fresh` + `seed` for reflect.
- `Session.forkThread` / `Session.reflectThread` (`session.ts`) — two creation paths with different lifecycle rules (fork: own sandbox tree, inherits bypass, top level, survives source deletion; reflect: shares source sandbox root, deleted with source).
- Protocol ops `thread.fork` / `thread.reflect` (`protocol/operations.ts`, `protocol/server.ts`); state `forks` / `reflections` (`protocol/state.ts`).
- Client: `RightPane`, `PaneMsg`, `paneTransition`, `reflectNavigateUp`, `selectThreadPanes`, `buildChildrenMap`, forks-nesting in the overview, `handleForkThread` (`nvimclient/chat/chat.ts`); `reflectAndSwitch`, `forkAndSwitchToThread`, `forkAtMessageAndSwitch`, reflections overview sync (`nvimclient/magenta.ts`); `F`/`r` bindings, fork indicators, `fork_notification` rendering, reflection highlights (`nvimclient/chat/thread-view.ts`); `reflections-overview.ts`; `@fork` keyword (`lua/magenta/completion/keywords.lua`).

Files:

- `node/server/src/chat-types.ts` — origin/anchor types.
- `node/server/src/session.ts` — creation, sandbox parent, deletion cascade.
- `node/server/src/thread-assembly.ts` — fork vs seeded construction.
- `node/server/src/reflect/seed.ts` — reflect seed; gains the selection-quote helper shared with fork.
- `node/server/src/thread.ts` — `Thread.clone` (truncation, `fork_notification`).
- `node/server/src/protocol/{operations,state,server}.ts` — wire API.
- `node/server/src/archive.ts` / `archive-renderer.ts` — persisted origin.
- `node/nvimclient/chat/chat.ts`, `magenta.ts`, `thread-view.ts`, `reflections-overview.ts`, `thread.ts` — UI.

# Design

One server entry point `Session.deriveThread(sourceId, kind, anchor?)`. It validates the anchor, records `origin = { type: "derived", kind, sourceThreadId, anchor }`, and builds a preparation:

- `kind: "reflect"` → current reflect preparation (seed + `loadedContextFiles`).
- `kind: "fork"` → current fork preparation, with `nativeMessageIdx` resolved from the anchor: the native index *after* the last native message backing `ProviderMessage[anchor.messageIdx]` (content blocks carry `nativeMessageIdx`; take the max over the message and add 1). The clone must end at a valid boundary: if the anchored message is an assistant message with `tool_use` blocks, extend to include their `tool_result` user message (the existing `fork-message` path already has this concern; reuse whatever `Thread.clone` does, and add a test). With a selection, the session stores the quoted selection as `pendingInput` on the record; the client pre-populates the child's input buffer with it (as `forkAtMessageAndSwitch` does today with `prepopulate`) so it is sent as ordinary user content after the cached prefix.

Lifecycle is unified to the reflect rules: derived threads share the source's sandbox root (`sandboxParentOf` checks `origin.type === "derived"`), are hidden from the top level, nest under their source, and are deleted with it. Fork's "inherits bypass state" special-case goes away because sharing the sandbox root implies it. This is a behavior change for forks (they are no longer independent top-level threads); see Open questions.

Client: everything keyed on `"reflect"` is keyed on `origin.type === "derived"`. Rename `RightPane` `reflection`→`derived`, `reflections-overview`→`derived-overview`, `PaneMsg` `reflect-created`/`show-reflection`→`derived-created`/`show-derived`, `reflectNavigateUp`→`derivedNavigateUp`. `reflectAndSwitch` becomes `deriveAndSwitch(sourceId, kind, anchor?, prepopulate?)` and replaces `forkAndSwitchToThread`/`forkAtMessageAndSwitch`/`handleForkThread`. Bindings: `r` = reflect, `F` = fork, both on whole-thread (no selection) or a selection within one content block, both producing the same anchor. The per-message `↳ forked to` indicator and the top-level fork nesting are deleted; the reflection highlight / `↳ N reflections` virt lines render all derived children, labelled with a kind icon (`💭` reflect, `↰` fork). The view-state copy in `handleForkThread` (expanded message state up to the fork point) is dropped: the fork's cloned history is not shown in the right pane's emphasis anyway; keep it only if trivial to port.

## Interfaces

```ts
// chat-types.ts
export type DerivedKind = "fork" | "reflect";
export type ThreadOrigin = {
  type: "derived";
  kind: DerivedKind;
  sourceThreadId: ThreadId;
  anchor: DerivedAnchor;
};
export type SelectionAnchor = { messageIdx: MessageIdx; contentIdx: ContentBlockIdx; selectionText: DisplayBufferText }; // was ReflectAnchor
export type DerivedAnchor = SelectionAnchor | MessageAnchor; // was ReflectionOriginAnchor

// session.ts
deriveThread(sourceThreadId: ThreadId, kind: DerivedKind, anchor?: SelectionAnchor): Promise<ThreadId | Aborted>;
listDerived(id: ThreadId, kind?: DerivedKind): Array<{ threadId: ThreadId; origin: ThreadOrigin }>;

// ThreadPreparation fork variant gains nothing new; nativeMessageIdx is computed by deriveThread.

// protocol/operations.ts — replaces thread.fork and thread.reflect
| { type: "thread.derive"; threadId: ThreadId; kind: DerivedKind; anchor?: SelectionAnchor }
// "thread.derive": Created | Aborted

// protocol/state.ts — replaces forks/reflections
derived: ReadonlyArray<{ threadId: ThreadId; kind: DerivedKind }>;

// nvimclient/chat/chat.ts
export type RightPane = { type: "derived"; threadId: ThreadId } | { type: "derived-overview" };
export type PaneMsg =
  | { type: "derived-created"; parent: ThreadId; child: ThreadId }
  | { type: "show-derived"; parent: ThreadId; child: ThreadId }
  | { type: "show-derived-overview"; thread: ThreadId }
  | { type: "close-right-pane" };

// thread.ts (NvimThread msgs) — replaces fork-message and reflect-selection
| { type: "derive"; kind: DerivedKind; anchor?: SelectionAnchor }
```

Archive: old archives contain `{ type: "fork", nativeMessageIdx }` / `{ type: "reflect", anchor }`. The archive reader maps them to the new shape (fork → `kind: "fork"`, anchor `{ messageIdx }` of the message containing `nativeMessageIdx - 1`).

## Invariants

- A fork's native log is an exact prefix of the source's native log at creation, so the first request reuses the parent's cache. Verified: `ThreadCore.clone` (`thread-core.ts`) truncates the cloned manager, then appends the `<fork-notification>` as a new user message after the prefix, so it doesn't break the prefix.
- Truncation never splits `tool_use` from `tool_result`. Verified: `getTurnEndIdx` extends the cut through the following user messages when every tool_use has a result. Otherwise `computeTruncateEndIdx` (`anthropic-inference.ts`) strips the unmatched `tool_use` blocks from the last assistant message, or drops the message if it ends up empty. In that case the last kept message differs from the parent's, so the cache only hits up to the previous message. That only happens when forking at a turn whose tools haven't finished, which is acceptable. `deriveThread` should pass the anchored message's last native index and let `getTurnEndIdx` do the extension rather than computing it again.
- The truncation point never splits a `tool_use` from its `tool_result`.
- A selection never enters a fork's cloned prefix; it only appears in new user input.
- An anchor's `messageIdx` refers to the source's `ProviderMessage[]` at creation and stays valid as the source grows (append-only); compaction of the source replaces its core, so anchors into a compacted source render nowhere and must not crash (same as reflections today).
- Duplicate check (same anchor + same kind) applies to both kinds.
- Deleting a source deletes all derived children recursively; aborting a source does not abort derived children (unchanged from reflect).
- `nvimclient` still talks only through the protocol.

# Stages

## Server: unified origin and deriveThread

- Goal: `Session.deriveThread` creates both kinds; `ThreadOrigin` is the single derived shape; forks follow reflect lifecycle; `forkThread`/`reflectThread` removed (or kept as thin wrappers until the client stage lands, then removed).
- Tests (tier A, harness + mock Anthropic):
  - Fork at an anchor, submit: the first mock request's `messages` equal the source's native messages up to the boundary, followed by the new user message — i.e. a byte-identical prefix (and the cache_control breakpoint placement lets it hit).
  - Fork anchored on an assistant message with pending tool_use includes the tool_result message.
  - Fork with a selection: the cloned prefix doesn't contain the selection text.
  - Reflect unchanged: seed equals `buildReflectSeed` output.
  - Deleting the source deletes both derived kinds; a derived fork shares the source's sandbox bypass toggle.
  - Archive round-trip of a legacy fork origin maps to the new shape.
- Status: Done.
- Done:
  - [x] `chat-types.ts`: `SelectionAnchor` (field `selectionText`, was `reflectionText`), `MessageAnchor`, `DerivedAnchor`, `DerivedKind`, single-variant `ThreadOrigin { type: "derived", kind, sourceThreadId, anchor }`. Renames applied repo-wide (incl. client) mechanically.
  - [x] `Session.deriveThread(source, kind, selection?)`; fork resolves `nativeMessageIdx` = max content `nativeMessageIdx` of the anchored message and `ThreadCore.clone` extends via `getTurnEndIdx`. Whole-thread fork (no selection) uses `source.thread.nativeMessageIdx` and allows an empty source (anchor `{ messageIdx: -1 }`); reflect still requires an existing message.
  - [x] `ThreadPreparation` fork variant carries `anchor`; record origin built uniformly; fork bypass special-case removed; `sandboxParentOf` uses any origin; deletion cascades through `listDerived(id)` (all kinds).
  - [x] `listDerived(id, kind?)` returns `ThreadOrigin` entries (server `Session` and client `SessionView`).
  - [x] `forkThread(source, nativeMessageIdx?)` / `reflectThread` kept as thin wrappers. `forkThread` with an explicit native index keeps that exact index and records anchor `{ messageIdx }` of the last message whose blocks are all at or before it (-1 if none).
  - [x] Tests: `node/server/src/derive-thread.test.ts` (prefix equality ignoring `cache_control`, selection not in prefix, tool_use anchor keeps tool_result, reflect seeded, shared sandbox + recursive deletion). Updated `session.test.ts`, `harness-sandbox.test.ts` (forks now follow source bypass), client tests for the new origin shape.
- Decisions/deviations:
  - Review follow-up: anchors never hold a branded -1. `MessageAnchor.messageIdx` is `MessageIdx | undefined`; `undefined` means the derivation started before any message (whole-thread fork of an empty thread, or `forkThread` at a native index before the first message). Empty forks are still allowed (many tests and compact-thread forks rely on them); reflecting an empty thread throws `Cannot reflect an empty thread`; an out-of-range selection anchor throws. Client sites treat `undefined` as "before message 0" (no fork indicator). Chose this over a separate `{ type: "whole" }` variant to keep the anchor shape flat. Tests in `derive-thread.test.ts` cover the empty fork, empty reflect, invalid anchor, and forkThread anchor mapping (mid-thread and native index 0). Deletion cascade test already uses a fork.
  - Archive: `ThreadOrigin` was never persisted (only a `forkedFrom` log event with `nativeMessageIdx`, which nothing reads back as an origin), so there is no legacy origin to map; that test was dropped.
  - Selection-quote `pendingInput` for forks not added on the server: the client already pre-populates input; left for the client stage.
  - Minimal client adaptation only (`origin.type === "reflect"` → `origin.kind === "reflect"`, fork indicators use `anchor.messageIdx`). Client fork UI (top-level fork nesting, `↳ forked to`, `handleForkThread` view-state copy, now keyed on `anchor.messageIdx`) is unchanged otherwise and belongs to the client stage. Protocol still exposes `forks`/`reflections` and `thread.fork`/`thread.reflect` (stage 2).

## Protocol

- Goal: `thread.derive` op and `derived` state replace the fork/reflect ops and fields.
- Tests: protocol test that `execute({ type: "thread.derive", kind: "fork" })` returns `Created` and the source's `derived` state lists the child with its kind.
- Status: Done.
- Done:
  - [x] `thread.derive` op (`operations.ts`, `server.ts`) replaces `thread.fork`/`thread.reflect`; routes to `Session.deriveThread`.
  - [x] `ProtocolThreadState.derived` is now `ReadonlyArray<{ threadId, kind }>` (from `listDerived(id)`), replacing `{ forks, reflections }`. No client code read the old fields.
  - [x] Client call sites (`chat.ts` `createThread`/`handleForkThread`, `magenta.ts` reflect) send `thread.derive`.
  - [x] Test in `protocol/server.test.ts` ("thread.derive creates a fork listed in the source's derived state"); unknown-thread error test uses `thread.derive`.
- Decisions/deviations:
  - Review follow-up: the transitional native-index cut is its own op `thread.forkAtIndex { threadId, nativeMessageIdx }` (routes to `session.forkThread`) instead of an optional field on `thread.derive`, so invalid combinations are unrepresentable and the runtime guard is gone. Client `createThread` types its derive op as `Extract<Operation, { type: "thread.derive" }>`. Tests: derived state lists both a fork and a reflection with correct kinds; `thread.forkAtIndex` creates a listed fork. The client stage should switch `forkAtMessageAndSwitch`/`handleForkThread` to an anchor, then delete `thread.forkAtIndex` and the `forkThread`/`reflectThread` wrappers.
  - An unstaged pruning of `thread.test.ts.snap` (vitest partial run artifact) was discarded, not committed.

## Client: single derived UI

- Goal: `F` and `r` (normal and visual) open the child in the right pane with focus in its input (fork pre-populated with the quoted selection); highlights, `↳ N` counts, overview, `-` navigation and thread-list nesting work identically for both; fork indicators, `forkAndSwitchToThread`, `forkAtMessageAndSwitch`, `handleForkThread` removed; `@fork` routes to `deriveAndSwitch(source, "fork")` anchored at the last message.
- Tests:
  - Node-tier: `paneTransition` / `derivedNavigateUp` / `selectThreadPanes` for a fork origin behave like reflect (pure functions).
  - Tier C: visual-select inside a block, press `F`: right pane shows the fork, source block has the highlight with the fork label, input buffer contains the quoted selection; `-` pops back; the derived overview lists both a fork and a reflection of the same thread.
  - Tier C: `@fork` creates a derived fork shown in the right pane.
  - Update existing fork/reflect tests and snapshots (`thread.test.ts.snap`).
- Status: Done.
- Done:
  - [x] `RightPane` `derived`/`derived-overview`; `PaneMsg` `derived-created`/`show-derived`/`show-derived-overview`; `derived-navigate-up` + `derivedNavigateUp`; root-msg `show-derived-overview`. Pane selection, navigate-up, overview tree (`buildChildrenMap`, `reflectionRoot`, `orderedReflections`) and source focusing key on any origin, not `kind === "reflect"`.
  - [x] NvimThread msg `{ type: "derive"; kind; anchor? }` replaces `fork-message`/`reflect-selection`. Block bindings `F`/`r` share one `derive(kind)` helper (normal = whole thread, visual within one block = `SelectionAnchor`); the thread-level wrapper in `chat.ts` binds both `r` and `F`.
  - [x] `Magenta.deriveAndSwitch(source, kind, anchor?)` replaces `reflectAndSwitch`/`forkAndSwitchToThread`/`forkAtMessageAndSwitch`; `Chat.handleForkThread` (and its view-state copy) deleted. Duplicate check per kind. A fork with a selection pre-populates the child's input with the quoted `selectionText`.
  - [x] Per-message `↳ forked to` indicators and top-level fork nesting removed; forks are hidden from the top level like reflections. Highlights/`↳ N` labels render all derived kinds with an icon (`💭` reflect, `↰` fork): `↳ 💭 1 reflection`, `↳ ↰ 2 forks`, mixed = `derived threads`. Overview line icon unified; SANDBOX OFF only shown at depth 0.
  - [x] Server: `thread.forkAtIndex` op and `Session.forkThread`/`reflectThread` deleted. Tests that forked at an earlier native index now anchor on a message via `lastMessageAnchor(thread)` (`test-helpers.ts`); whole-thread forks use `deriveThread(id, "fork")`.
  - [x] Tests: `pane-state.node.test.ts` fork case; `fork-keybinding.test.ts` rewritten (visual F → right pane, origin, prefix excludes later turns, quoted input, cursor in right input, `↳ ↰ 1 fork` label; normal F whole-thread; tool_use keeps tool_result; source with fork + reflection, select/`-`); `fork-thread.test.ts` keeps the `forked from` <CR> test.
- Decisions/deviations:
  - Normal-mode `F` on a block now forks the whole thread (per plan: same as `r`). Forking at an earlier message requires a visual selection in that message. This drops the old "fork at message under cursor" behavior.
  - `@fork` has no handler anywhere (it's only a completion entry in `keywords.lua`); nothing to route. Cleanup should either wire it to `deriveAndSwitch(source, "fork")` or delete the keyword.
  - `reflections-overview.ts`, `ReflectionsOverview`, `showReflectionsOverview`, `reflectionLabel` and the `:Magenta reflections` command keep their names (Cleanup stage renames them).
  - Review follow-up: derived-highlight `rowLabel` resolves its ids through `session.listDerived(thread.id)`, so there are no `as ThreadId` casts. `NodeHighlight` was not made generic because that would touch the whole tea highlight layer. `deriveAndSwitch` keeps `anchor?` independent of `kind`: both kinds accept either a selection anchor or no anchor, so a discriminated parameter would add nothing. Added tier-C tests: per-kind duplicate detection (reflect and fork on the same selection both succeed, a second fork is rejected), and `dd` on a fork in the overview deletes it and clears the source's `↳` label. Replaced the test non-null assertions with explicit throws.

## Cleanup

- Goal: rename `reflect/seed.ts` helpers and `reflections-overview.ts` to derived naming, delete dead `fork_notification` view code if the right pane makes it redundant, update `context.md`/docs and keyword docs.
- Tests: `npx tsc -b`, `npx biome check .`, full `npx vitest run`.
- Status: Done.
- Done:
  - [x] `reflections-overview.ts` (+ node and tier-C tests) → `derived-overview.ts`; `ReflectionsOverview`→`DerivedOverview`, `showReflectionsOverview`→`showDerivedOverview`, `reflectionLabel`→`derivedLabel`, `reflectionTree`/`orderedReflections`/`reflectionRoot`→`derived*`.
  - [x] `:Magenta reflections` → `:Magenta derived`; lua `set_reflections_buffer_keymaps`/`show_reflections` → `*_derived*`.
  - [x] `@fork` keyword removed (no handler) from `keywords.lua`, docs and README input command list.
  - [x] Docs: `F` keymap documented; overview section titled derived overview. `context.md` gained a "Derived threads" section. Obsolete `thread.test.ts` snapshots pruned.
- Decisions/deviations:
  - `buildReflectSeed`/`renderReflectHistory` keep their names: they build only the reflect-kind seed, so "reflect" is accurate.
  - `fork_notification` is not dead: `ThreadCore.clone` still appends it and views/archive render it. Kept.
  - Reflection-focused prose in the REFLECTIONS help section left as is beyond the `F` addition.
  - Review follow-up: lua `show_derived`/`set_derived_buffer_keymaps` renamed to camelCase `showDerived`/`setDerivedBufferKeymaps` (caller in `derived-overview.ts` updated). Other `M.set_*_buffer_keymaps` left as is.

# Open questions

- Forks becoming non-top-level and deleted with their source is a real behavior change. Alternative: keep fork lifecycle independent (own sandbox tree, top-level) while sharing only the UI. Plan assumes full unification.
- Should a fork with a selection auto-submit the quoted selection, or only pre-populate input (plan: pre-populate, matching current `F` and reflect's "nothing sent until submit")?
