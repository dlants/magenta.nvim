# Spec / inference layers: case studies

Related design doc: [2026-12-16-spec-inference-layers.md](./2026-12-16-spec-inference-layers.md)

## git-ai (github.com/git-ai-project/git-ai)

- What it is: an open source git extension (Rust) that records line-level AI vs human authorship.
- Mechanism:
  - Agent hooks call `git-ai checkpoint` on each edit. A checkpoint is a small diff in `.git/ai/` marked AI or human.
  - On commit, the checkpoints are reduced to an "authorship log" that maps line ranges to agent sessions (agent, model, prompt hash, transcript). The log is attached as a git note under `refs/notes/ai`, so history isn't rewritten.
  - A git proxy wrapper rewrites the logs across rebase, squash, cherry-pick, reset, stash and amend. Server-side merges (e.g. the GitHub UI) aren't covered without CI help.
  - Explicitly doesn't detect AI code heuristically. Attribution comes only from hooks.
  - UX: `git ai blame`, `git ai stats` (percentage of AI code, acceptance rate, "halflife"), plus a PR stats bot.
  - There's an open spec for the format (Git AI Standard v3).
- Against our problems:
  - Layer separation: partial. It answers "who typed this line" (AI vs human), not "what did a human comprehend or decide". It's provenance, not a spec layer.
  - Transcript retention: yes, linked per line range, though the transcript itself may be stored elsewhere.
  - Mechanical linking: strong at line granularity, and survives history rewrites. The unit of linkage is line ranges per commit.
  - Gaps: no first-class spec artifact, and no notion of human-endorsed intent. A human edit to an AI line just flips its attribution.

## Delta / DeltaDB (delta.dev, Zed)

- What it is: a standalone multiplayer, agent-first app built on DeltaDB, a CRDT-based version control layer that runs alongside git. It's a git companion, not a replacement.
- Mechanism:
  - DeltaDB records every edit operation between commits with a stable identity, and ties each one to the conversation (thread) that produced it.
  - Anchors (comments, references) attach to operations rather than line numbers, so they follow code as it moves.
  - Agents connect via ACP (Claude Code, Codex, Gemini CLI, ...). Terminal sessions sync live into Delta threads.
  - Review happens in place: guided reviews of changes, and inline comments on live code instead of on a commit-based PR.
  - Collaborators who only use git see a normal repo.
- Against our problems:
  - Layer separation: the thread is the first-class artifact, and code is derived from it. That's close to "the transcript is the source", but there's no distilled spec layer either.
  - Transcript retention: yes, it's central to the design.
  - Mechanical linking: the strongest of the three. Linking is at operation granularity and is robust to code motion. The cost is that it needs its own database and app, and the links don't live in git.
  - Gaps: it's a proprietary platform. The raw transcript is a noisy stand-in for "what was decided".

## Entire (entire.com)

- What it is: a platform from the former GitHub CEO. It began as the open source Checkpoints CLI (Feb 2026) and became a git-compatible forge (Oct 2026).
- Mechanism:
  - Checkpoints: on commit, capture the full agent session (transcript, prompts, files touched, tool calls, token usage) and pair it with the commit.
  - Storage: shadow branches during a session, then permanent metadata on a hidden `entire/checkpoints/v1` branch so main history stays clean.
  - Continuous Memory: sessions are kept in the repo and indexed (entire-graph, entire-brain) so later agents can recall why the code looks the way it does.
  - Trails: replaces PRs with agent-scored evaluations, and treats the idea, the agent trace and the outcome as reviewable artifacts.
  - Stated vision: a git-compatible database that unifies code, intent, constraints and reasoning.
- Against our problems:
  - Layer separation: Trails' "idea / trace / outcome" split is the closest to a comprehension vs inference split, but it's at the level of a review unit, not persistent spec artifacts.
  - Transcript retention: yes, versioned in git on a side branch.
  - Mechanical linking: coarse. The unit is commit to session, not line or spec clause.
  - Gaps: the main use of the transcripts is machine memory (agent context reuse) rather than human comprehension boundaries.

## Takeaways

- All three treat the transcript as the thing worth keeping. None of them makes a distilled, human-endorsed spec layer first-class. The comprehension layer is still implicit in raw transcripts.
- They differ on linkage granularity and storage:
  - Entire: commit to session, on a side branch.
  - git-ai: line range to session, in git notes, rewritten across history operations.
  - Delta: edit operation to thread, in a CRDT outside git.
- Robustness to code motion is the hard part. git-ai solves it by rewriting logs on git operations, Delta by owning the edit history.
- Open niche: a spec artifact (human-authored or human-endorsed) as the link target, with transcripts as supporting evidence rather than the primary layer.

