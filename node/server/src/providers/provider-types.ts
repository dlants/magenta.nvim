import type Anthropic from "@anthropic-ai/sdk";
import type { JSONSchemaType } from "openai/lib/jsonschema.mjs";
import type * as ToolManager from "../tool-types.ts";
import type { ToolName, ToolRequest } from "../tool-types.ts";
import type { Task } from "../utils/async.ts";
import type { Result } from "../utils/result.ts";

export const PROVIDER_NAMES = [
  "anthropic",
  "openai",
  "bedrock",
  "ollama",
  "copilot",
  "mock",
] as const;
export type { ProviderName } from "../provider-options.ts";

import type {
  ProviderName,
  ProviderProfile,
  ReasoningEffort,
  ReasoningSummary,
} from "../provider-options.ts";

export type ProviderSetting = {
  provider: ProviderName;
  model: string;
  baseUrl?: string;
  apiKeyEnvVar?: string;
  promptCaching?: boolean;
};

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "pause_turn"
  | "content"
  | "refusal"
  | "model_context_window_exceeded"
  | "stop_sequence"
  | "schema_enforcement_failed";

export type StreamStopReason = StopReason | "tool_use";

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheHits?: number;
  cacheMisses?: number;
};

export type ProviderMessage = {
  role: "user" | "assistant";
  content: Array<ProviderMessageContent>;
  /** Absent when the message was never finished — an aborted assistant turn
   * has no provider-reported stop reason. */
  stopReason?: StreamStopReason;
  usage?: Usage;
};

export type ProviderWebSearchCitation = {
  cited_text: string;
  encrypted_index: string;
  title: string;
  type: "web_search_citation";
  url: string;
};

export type TextContent = {
  type: "text";
  text: string;
  citations?: ProviderWebSearchCitation[] | undefined;
};

export type ProviderTextContent = TextContent & {
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderThinkingContent = {
  type: "thinking";
  thinking: string;
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderRedactedThinkingContent = {
  type: "redacted_thinking";
  data: string;
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderSystemReminderContent = {
  type: "system_reminder";
  text: string;
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderSystemInfoContent = {
  type: "system_info";
  text: string;
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderContextUpdateContent = {
  type: "context_update";
  text: string;
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderCommentUpdateContent = {
  type: "comment_update";
  text: string;
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderThreadContextContent = {
  type: "thread_context";
  text: string;
  nativeMessageIdx: NativeMessageIdx;
};
export type ProviderForkNotificationContent = {
  type: "fork_notification";
  text: string;
  nativeMessageIdx: NativeMessageIdx;
};

export type ImageContent = {
  type: "image";
  source: {
    type: "base64";
    media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
    data: string;
  };
};

export type ProviderImageContent = ImageContent & {
  nativeMessageIdx: NativeMessageIdx;
};

export type DocumentContent = {
  type: "document";
  source: {
    type: "base64";
    media_type: "application/pdf";
    data: string;
  };
  title?: string | undefined;
};

export type ProviderDocumentContent = DocumentContent & {
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderToolUseContent = {
  type: "tool_use";
  id: ToolManager.ToolRequestId;
  name: ToolName;
  request: Result<ToolRequest, { rawRequest: unknown }>;
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderServerToolUseContent = {
  type: "server_tool_use";
  id: string;
  name: "web_search";
  input: {
    query: string;
  };
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderWebSearchToolResult = {
  type: "web_search_tool_result";
  tool_use_id: string;
  content: Anthropic.WebSearchToolResultBlockContent;
  nativeMessageIdx: NativeMessageIdx;
};

/** What a tool's ok-result carries. Same three shapes as user input. */
export type ToolResultContent = TextContent | ImageContent | DocumentContent;

export type ToolResultValue =
  | {
      status: "ok";
      value: ToolResultContent[];
    }
  | { status: "error"; error: string };

/** What a tool produces. The index is assigned when the result lands. */
export type ToolResultInput = {
  type: "tool_result";
  id: ToolManager.ToolRequestId;
  result: ToolResultValue;
};

export type ProviderToolResult = ToolResultInput & {
  nativeMessageIdx: NativeMessageIdx;
};

export type ProviderToolSpec = {
  name: ToolName;
  description: string;
  input_schema: JSONSchemaType;
};

export type ProviderMessageContent =
  | ProviderTextContent
  | ProviderImageContent
  | ProviderDocumentContent
  | ProviderToolUseContent
  | ProviderServerToolUseContent
  | ProviderWebSearchToolResult
  | ProviderToolResult
  | ProviderThinkingContent
  | ProviderRedactedThinkingContent
  | ProviderSystemReminderContent
  | ProviderSystemInfoContent
  | ProviderContextUpdateContent
  | ProviderCommentUpdateContent
  | ProviderForkNotificationContent
  | ProviderThreadContextContent;

export interface Provider {
  forceToolUse(options: {
    model: string;
    input: AgentInput[];
    spec: ProviderToolSpec;
    systemPrompt?: string;
    disableCaching?: boolean;
    thinking?: {
      enabled: boolean;
      budgetTokens?: number;
      displayThinking?: boolean;
      effort?: "low" | "medium" | "high" | "xhigh" | "max";
    };
  }): ProviderToolUseRequest;

  createInferenceManager(
    options: CreateInferenceManagerOptions,
  ): NativeInferenceManager;
}

export type ProviderToolUseBlockStart = {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
};
export type ProviderServerToolUseBlockStart = {
  type: "server_tool_use";
  id: string;
  name: "web_search";
  input: unknown;
};
export type ProviderContentBlockStart =
  | Anthropic.RawContentBlockStartEvent["content_block"]
  | ProviderToolUseBlockStart
  | ProviderServerToolUseBlockStart;
export type ProviderBlockStartEvent = {
  type: "content_block_start";
  index: number;
  content_block: ProviderContentBlockStart;
};

export type ProviderBlockDeltaEvent = Anthropic.RawContentBlockDeltaEvent;

export type ProviderBlockStopEvent = Anthropic.RawContentBlockStopEvent;

export type ProviderStreamEvent =
  | ProviderBlockStartEvent
  | ProviderBlockDeltaEvent
  | ProviderBlockStopEvent;

export interface ProviderStreamRequest {
  abort(): void;
  aborted: boolean;
  promise: Promise<{
    stopReason: StreamStopReason;
    usage: Usage;
  }>;
}

export type ProviderToolUseResponse = {
  toolRequest: Result<ToolRequest, { rawRequest: unknown }>;
  stopReason: StreamStopReason;
  usage: Usage;
};

export interface ProviderToolUseRequest {
  abort(): void;
  aborted: boolean;
  promise: Promise<ProviderToolUseResponse>;
}

export type RetryStatus = {
  attempt: number;
  nextRetryAt: Date;
  error: Error;
};

export type NativeMessageIdx = number & { __nativeMessageIdx: true };

export type StreamingBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | {
      type: "tool_use";
      id: ToolManager.ToolRequestId;
      name: ToolName;
      inputJson: string;
    };

export type AgentInput = TextContent | ImageContent | DocumentContent;

export type RequestedTool = {
  id: ToolManager.ToolRequestId;
  request: Result<ToolRequest, { rawRequest: unknown }>;
};

export type NonEmptyRequestedTools = readonly [
  RequestedTool,
  ...RequestedTool[],
];

export function isNonEmptyRequestedTools(
  requested: ReadonlyArray<RequestedTool>,
): requested is NonEmptyRequestedTools {
  return requested.length > 0;
}

export type ToolResults = ReadonlyMap<
  ToolManager.ToolRequestId,
  ToolResultValue
>;

export type AgentLog = {
  readonly messages: ReadonlyArray<ProviderMessage>;
  readonly latestUsage: Usage | undefined;
};

export type RequestResult =
  | { type: "tool_use"; requested: NonEmptyRequestedTools }
  | { type: "stopped"; stopReason: StopReason }
  | { type: "aborted" }
  | { type: "error"; error: Error };

export type StreamEvent =
  | { type: "streaming-block"; streamingBlock: StreamingBlock }
  | { type: "block-finished" }
  | { type: "retry-scheduled"; retry: RetryStatus }
  | { type: "attempt-started" }
  /** Exactly once per completed request that reported usage. */
  | { type: "usage"; usage: Usage };

export type OnStreamEvent = (event: StreamEvent) => void;

export type TokenCount =
  | { type: "counted"; tokens: number }
  | { type: "aborted" };

export interface NativeInferenceManager {
  readonly log: AgentLog;
  appendUserMessage(content: AgentInput[]): void;
  appendToolResults(
    requested: ReadonlyArray<RequestedTool>,
    results: ToolResults,
  ): void;
  /** The idx user content appended right now would land at. Not always
   * `getNativeMessageIdx() + 1`: `appendUserMessage` merges into a trailing
   * user message (the tool-result messages of the turn that just ran), so an
   * `onBeforeRequest` injection on a continuation lands *on* the last message
   * rather than after it. Supervisors key their history on this. */
  getPendingUserMessageIdx(): NativeMessageIdx;
  /** The idx of the *last* message the results of a non-empty tool batch will
   * occupy. Both providers write one message per result, so a parallel batch
   * spans several messages and `getNativeMessageIdx() + 1` names only the
   * first of them. Supervisors key their history on this, so that truncating
   * anywhere inside the batch drops the entry along with the messages that
   * revealed it. */
  getPendingResultMessageIdx(
    requested: NonEmptyRequestedTools,
  ): NativeMessageIdx;
  getNativeMessageIdx(): NativeMessageIdx;
  /** Keep messages [0, messageIdx] and strip any tool_use whose results were
   * dropped. Never extends forward. */
  truncateMessages(messageIdx: NativeMessageIdx): void;
  /** For a tool_use message whose results follow it, the idx of the last
   * result message; otherwise `messageIdx`. Forks cut here so that forking at
   * a tool call keeps its results. */
  getTurnEndIdx(messageIdx: NativeMessageIdx): NativeMessageIdx;
  clone(): NativeInferenceManager;
  /** Rejects on real failures; an abort resolves `aborted`. */
  countTokens?(): Task<TokenCount>;
  /** Aborting the returned task aborts this request and nothing else. */
  sendRequest(onEvent: OnStreamEvent): Task<RequestResult>;
}

export type FinalizeReason =
  | { type: "aborted" }
  | { type: "error"; error: Error };

export type ThinkingEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingConfig =
  | { enabled: false }
  | {
      enabled: true;
      budgetTokens?: number;
      displayThinking?: boolean;
      effort?: ThinkingEffort;
    };

export type ReasoningConfig = {
  effort?: ReasoningEffort;
  summary?: ReasoningSummary;
};

export type ProviderInferenceConfig =
  | { type: "thinking"; thinking: ThinkingConfig }
  | { type: "reasoning"; reasoning: ReasoningConfig };

export interface CreateInferenceManagerOptions {
  profile: ProviderProfile;
  systemPrompt: string;
  tools: ProviderToolSpec[];
  effortOverride?: ThinkingEffort;
}

export interface InferenceOptions {
  model: string;
  systemPrompt: string;
  tools: ProviderToolSpec[];
  config?: ProviderInferenceConfig;
}

export function thinkingConfig(
  options: InferenceOptions,
): ThinkingConfig | undefined {
  return options.config?.type === "thinking"
    ? options.config.thinking
    : undefined;
}

export function reasoningConfig(
  options: InferenceOptions,
): ReasoningConfig | undefined {
  return options.config?.type === "reasoning"
    ? options.config.reasoning
    : undefined;
}
