# Spec / inference layers: design exploration

## Motivation

We translate human comprehension into natural language, and the AI infers code from it. This resembles compilation: for well-constrained leaf code, we increasingly trust the "compiler" (the AI) and stop reading its output closely. Current workflows don't reflect this shift.

The goal is a system that keeps two layers distinct and mechanically linked:

- Comprehension layer: natural-language specs and decisions, authored or endorsed by a human, reviewed as the source of truth.
- Inference layer: code generated from the specs, traceable back to the spec (and transcript) that produced it, reviewed at a level that matches the trust placed in it.

The main problem is intent signaling: what we want, and which code it governs. Comprehension (what a human has understood and signed off on) stays where it is today, at merge-time review, but intents move its boundary (see Review).

## Intent signaling

### Problem and constraints

An intent is a distilled, natural-language statement of what we want and why, checked into the repo. Code is the inference layer derived from intents, and transcripts are supporting evidence.

Problems:

- The most informative artifact gets thrown away. The transcript (intent, alternatives, corrections, decisions) is discarded, and only the output gets committed.
- Current workarounds (comments, READMEs, plan files) are informal. Nothing mechanically links spec to code, so they drift.

Constraints:

1. Linkage. An intent links to the code it governs: a range within a file, a whole file, or parts of several files.
2. Code to intent is trivial. An agent looking at inferred code can find its intent immediately.
3. Cheap enough that people actually keep it up.

### Design

#### Intent text

- An intent lives in either a markdown file or a code comment. Comments suit local intents, and markdown suits cross-cutting ones.
- Each intent declares a unique ID, e.g. `{#i-retry-backoff} Retries use exponential backoff capped at 30s because ...`. In a comment, the same declaration sits inside a comment.
- IDs survive rewording, so scopes stay valid when the text changes.

#### Scope

- An intent's scope is the code inferred from it. Markers in the code communicate the scope:
  - Whole-file markers at the top of a file put the entire file in scope.
  - Begin/end markers put a range in scope.
  - A scope can span several files and ranges, because markers reference the intent by ID.
- Markers survive code motion, are greppable, and are trivial for agents to follow. Marker noise is accepted as the cost.
- Scopes are derived by scanning markers. They aren't stored anywhere else.
- A linter checks that markers reference declared IDs, that IDs are unique, and that begin/end markers pair up.
- Code without markers is pure inference with no intent. That's allowed, and it shows up as "uncovered" in reports.

#### Marker maintenance

- To start, agents maintain markers. No mechanical tracking of which code came from which intent.
- While writing: an agent working on an intent adds or updates markers on the code it writes.
- At PR time: an agent is spawned to confirm that:
  - Every intent touched by the PR is up to date with the code in its scope.
  - All code relevant to each intent is marked, and nothing outside it is.

#### Keeping code consistent with intents

- At write time: the agent writing the code has the intent in context.
- At review time: the PR agent (see marker maintenance) checks each scope against its intent's current text.
- Periodic or on-demand: ask an agent "does the code marked with i-x still satisfy i-x?" This semantic check replaces code-hash staleness.

#### Agent discovery

- No harness integration is needed. An agent reading code sees the markers and greps for the intent ID. At most, a skill documents the convention.

#### Open questions

- Exact marker syntax across languages. Can ranges overlap or nest, and can one range belong to several intents?
- Should intents declared in comments implicitly scope the code next to them, or always use explicit markers?
- Is agent-maintained marking reliable enough, or will it eventually need mechanical help (e.g. edit provenance from magenta's tools)?
- Intent file layout: a central directory or colocated with code?
- Transcript storage: in the repo, git notes or an external store? Raw or trimmed? Privacy and size.
- Granularity creep. If every function needs an intent, the system collapses back into "everything is comprehended". Coverage should be opt-in where it matters, and uncovered code is an honest signal.
- What happens when a human edits code directly? Probably nothing special: the AI review against the intent still applies.
- Further out: treat leaf code as regenerable from intents, like build output. Only possible for well-constrained code with tests.

#### Rejected options

- Out-of-band anchors (links stored outside the code, as symbol paths, text-quote selectors or line ranges, with a reanchor pass):
  - Anchoring is heuristic, and line ranges break immediately.
  - The tooling is heavier.
  - Going from code to intent is no longer trivial for an agent, which violates the code-to-intent constraint.
- Code-hash staleness tracking (storing linked-code hashes and flagging changes):
  - Flags every refactor as noise.
  - AI review against the intent checks semantic conformance, which is what matters.
- Purely positional or purely content-hash clause identity:
  - Positional identity breaks on edits.
  - With content hash alone, code markers have nothing stable to point at when an intent is reworded.

## Review

Comprehension stays a review-time responsibility, as it is today: whoever merges into main (author and reviewer) takes responsibility that the change is comprehended. Intents move that boundary. Instead of comprehending every line, the reviewer comprehends the intents and trusts that the inferred code matches them.

- At merge time, the reviewer reads the diff of every intent touched by the change, using existing diff review tooling (e.g. marking hunks as seen in Glean). No new comprehension tooling is needed.
- Code in an intent's scope is verified against the intent (by the PR agent, see marker maintenance) rather than read line by line. It can be skimmed or skipped based on trust.
- Uncovered code (no intent) is reviewed as usual, line by line.
- Approving the merge is the signal that everything is comprehended: intents directly, and scoped code through its intents.

### Rejected options

- Persistent comprehension tracking (marking spans comprehended, storing records out of band or in the repo, invalidating marks on edit, showing stale diffs in the editor, enforcing coverage at review):
  - Matching marks back to edited code is either heuristic and brittle (text fragments) or heavy (per-file snapshot chains).
  - It duplicates what merge-time review already guarantees.
  - Reviewing intent diffs at merge gives most of the value with existing tools.

## Prior art

Case studies of git-ai, Delta and Entire are in [2026-12-16-spec-inference-layers-case-studies.md](./2026-12-16-spec-inference-layers-case-studies.md). In short, all three keep transcripts and link them to code at different granularities, but none treats a distilled, human-endorsed spec as the thing code links to. That's the niche this design targets.
