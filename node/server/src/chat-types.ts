import type { AgentTier } from "./agents/agents.ts";
import type { ThinkingEffort } from "./provider-options.ts";

export type Role = "user" | "assistant";

export type ThreadId = string & { __threadId: true };

const UUIDV7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isThreadId(value: unknown): value is ThreadId {
  return typeof value === "string" && UUIDV7_PATTERN.test(value);
}

export type ScriptInvocationId = string & { __scriptInvocationId: true };

export type MessageIdx = number & { __messageIdx: true };
export type ContentBlockIdx = number & { __contentBlockIdx: true };

export type ThreadType = "subagent" | "compact" | "root" | "reflect";

/** Text as it appeared in a display buffer (decoration, placeholders and
 * summaries included). Never compare it against message content. */
export type DisplayBufferText = string & { __displayBufferText: true };

/** A passage of a source thread a derived thread was started from. */
export type SelectionAnchor = {
  /** Index into the source's ProviderMessage[]. */
  messageIdx: MessageIdx;
  /** Content block within that message. */
  contentIdx: ContentBlockIdx;
  selectionText: DisplayBufferText;
};
/** A derivation from the whole thread, anchored to the last message that
 * existed when it was started; `undefined` when it started before any
 * message (an empty thread). */
export type MessageAnchor = { messageIdx: MessageIdx | undefined };
export type DerivedAnchor = SelectionAnchor | MessageAnchor;
/** What a client may ask to derive from: a selection, or a whole message. */
export type RequestedAnchor = SelectionAnchor | { messageIdx: MessageIdx };
export function isSelectionAnchor(
  anchor: DerivedAnchor,
): anchor is SelectionAnchor {
  return "selectionText" in anchor;
}
/** fork: clones the source's native prefix (reusing its prompt cache).
 * reflect: a fresh thread seeded with an abridged transcript. */
export type DerivedKind = "fork" | "reflect";
/** How a thread was derived from another one it is not a subagent of. */
export type ThreadOrigin = {
  type: "derived";
  kind: DerivedKind;
  sourceThreadId: ThreadId;
  anchor: DerivedAnchor;
};
export type SubagentConfig = {
  agentName?: string | undefined;
  fastModel?: boolean | undefined;
  thinkingModel?: boolean | undefined;
  systemPrompt?: string | undefined;
  systemReminder?: string | undefined;
  tier?: AgentTier | undefined;
  effort?: ThinkingEffort | undefined;
};
