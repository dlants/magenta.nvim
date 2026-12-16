// biome-ignore-all lint/complexity/useLiteralKeys: White-box lifecycle helpers deliberately access private implementation state.
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlockIdx,
  DisplayBufferText,
  MessageIdx,
  SelectionAnchor,
  ThreadId,
  ThreadType,
} from "./chat-types.ts";
import type { CompactionOutcome, Compactor } from "./compaction/index.ts";
import type { EdlRegisters } from "./edl/index.ts";
import type { Logger } from "./logger.ts";
import type { ProviderProfile } from "./provider-options.ts";
import { anthropicInferenceOptions } from "./providers/anthropic.ts";
import {
  AnthropicInferenceManager,
  type AnthropicInferenceOptions,
} from "./providers/anthropic-inference.ts";
import { ABORT_MARKER_TEXT } from "./providers/inference-shared.ts";
import {
  MockAnthropicClient,
  type MockStream,
} from "./providers/mock-anthropic-client.ts";
import { MockOpenAIClient } from "./providers/mock-openai-client.ts";
import { openaiInferenceOptions } from "./providers/openai.ts";
import {
  OpenAIInferenceManager,
  type OpenAIInferenceOptions,
} from "./providers/openai-inference.ts";
import type {
  AgentInput,
  CreateInferenceManagerOptions,
  NativeInferenceManager,
  NativeMessageIdx,
  Provider,
  ProviderMessage,
  ProviderToolSpec,
} from "./providers/provider-types.ts";
import type { SystemPrompt } from "./providers/system-prompt.ts";
import type { Session, SessionThread } from "./session.ts";
import {
  type ResolvedSubmission,
  type ResolveSubmission,
  resolveAsText,
} from "./submission/index.ts";
import type { FileSupervisor } from "./supervisors/file-supervisor.ts";
import { type ContextDelivery, Thread, type ThreadContext } from "./thread.ts";
import type { SubmissionResult, ToolLoopResult } from "./thread-api.ts";
import { ABORTED, type Aborted } from "./thread-api.ts";
import { archiveThread } from "./thread-logger.ts";
import type { ThreadState } from "./thread-state.ts";
import { executeToolBatch } from "./tool-executor.ts";
import {
  runToolLoop,
  type ToolExecutor,
  type ToolLoop,
  type ToolLoopActivity,
  type ToolLoopDeps,
} from "./tool-loop.ts";
import type { ClientToolContext } from "./tools/create-tool.ts";
import { clientToolCreator } from "./tools/create-tool.ts";
import { validateInput } from "./tools/helpers.ts";
import type { MCPToolManager } from "./tools/mcp/manager.ts";
import { getToolSpecs } from "./tools/toolManager.ts";
import { pollUntil, type Task } from "./utils/async.ts";
import { type ProjectDir, threadConversationLogPath } from "./utils/files.ts";
import type { WatcherManifest } from "./watchers/protocol.ts";
import type {
  WatcherRegistry,
  WatcherTransport,
} from "./watchers/watcher-registry.ts";
export const TEST_ARCHIVE_DIR = path.join(os.tmpdir(), "magenta-test-archive");

export const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export const defaultAnthropicOptions: AnthropicInferenceOptions = {
  authType: "max",
  includeWebSearch: false,
  disableParallelToolUseFlag: true,
  logger: noopLogger,
  validateInput,
};

/** The loop state flattened back to one level, so a test can assert on
 * `streaming` / `running_tools` without unwrapping `running` every time. The
 * nesting itself is asserted directly in `agent.test.ts`. How the last
 * submission ended is dropped: this is "what is the loop doing", and
 * `lastResult` is asserted on its own. */
export function flatLoop(owner: {
  state: ThreadState;
}): ToolLoopActivity | { type: "idle" } {
  const state = owner.state;
  return state.type === "running" ? state.activity : { type: "idle" };
}

/** A loop `yield` is Thread's to resolve and has no rest-shaped form here. */
function restResult(
  result: ToolLoopResult | undefined,
): SubmissionResult | undefined {
  if (result?.type === "completed") {
    const { stopReason } = result;
    return stopReason === "context_budget"
      ? undefined
      : { type: "completed", stopReason };
  }
  if (result?.type === "yield") return undefined;
  return result;
}
/** The bare-agent harness's stand-in for the thread: it owns the loop state
 * the same way, so what a test observes is what production observes. */
export type TestToolLoop = ToolLoop;

/** A task over work that cannot be interrupted: `abort` is a no-op. */
export function uninterruptible<T>(value: T | Promise<T>): Task<T> {
  return { promise: Promise.resolve(value), abort: () => {} };
}

export class TestAgent {
  readonly manager: NativeInferenceManager;

  constructor(private deps: ToolLoopDeps) {
    this.manager = deps.manager;
  }

  get state(): ThreadState {
    return this.turn
      ? {
          type: "running",
          activity: this.turn.activity,
          aborting: this.turn.aborting,
        }
      : { type: "idle", lastResult: restResult(this.lastResult) };
  }

  getProviderMessages(): ReadonlyArray<ProviderMessage> {
    return this.manager.log.messages;
  }

  send(messages: AgentInput[] = []): TestToolLoop {
    const turn = runToolLoop(this.deps, messages);
    const handle: TestToolLoop = turn;
    this.turn = handle;
    const promise = turn.promise.then(
      (result) => {
        // Mirrors ThreadCore's abort bookkeeping around the tool loop.
        if (result.type === "aborted") {
          this.manager.appendUserMessage([
            {
              type: "text",
              text: ABORT_MARKER_TEXT,
            },
          ]);
        }
        if (this.turn === handle) {
          this.turn = undefined;
          this.lastResult = result;
          this.deps.onUpdate?.();
        }
        return result;
      },
      (error: unknown) => {
        if (this.turn === handle) {
          this.turn = undefined;
          this.lastResult = {
            type: "failed",
            error: error instanceof Error ? error : new Error(String(error)),
          };
        }
        throw error;
      },
    );
    return {
      get activity() {
        return turn.activity;
      },
      abort: () => turn.abort(),
      get aborting() {
        return turn.aborting;
      },
      promise,
    };
  }

  private turn: TestToolLoop | undefined;
  private lastResult: ToolLoopResult | undefined;

  /** What `Thread.abort` does, for the tests that drive an agent without one:
   * mark the loop and wind the tool loop down through its handle. */
  async abortAndWait(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    turn.abort();
    await turn.promise.catch(() => {});
  }
}

export function createMockProvider(
  mockClient: MockAnthropicClient,
  anthropicOptions?: Partial<AnthropicInferenceOptions>,
): Provider {
  return {
    createInferenceManager(
      options: CreateInferenceManagerOptions,
    ): NativeInferenceManager {
      return new AnthropicInferenceManager(
        anthropicInferenceOptions(options),
        mockClient as unknown as Anthropic,
        { ...defaultAnthropicOptions, ...anthropicOptions },
      );
    },
    forceToolUse() {
      throw new Error("Not implemented in mock");
    },
  };
}

/** Wait for a stream other than `prev`. `awaitStream` returns the most recent
 * stream, which is still the previous one until the next submission has been
 * issued — and `send` now resolves at rest rather than at issue time. */
export function awaitNextStream(
  mockClient: MockAnthropicClient,
  prev: MockStream | undefined,
  timeout = 1000,
): Promise<MockStream> {
  return pollUntil(
    () => {
      const stream = mockClient.streams[mockClient.streams.length - 1];
      if (stream && stream !== prev && !stream.aborted) return stream;
      throw new Error("waiting for a new stream");
    },
    { timeout },
  );
}

/** A partial test double, checked field-by-field against the real interface:
 * the names and types of what is supplied must still line up, so a change to
 * the interface surfaces here rather than being swallowed by a cast. */
function stub<T>(partial: Partial<T>): T {
  return partial as T;
}

/** Tests vary thread-level and tool-level collaborators in one bag; which
 * layer a name belongs to is decided here, not at the call site. */
export type TestContextOverrides = Partial<ThreadContext> &
  Partial<ClientToolContext>;

/** The stubbed context every test agent shares. */
function baseTestContext(
  provider: Provider,
  overrides: TestContextOverrides = {},
): ThreadContext {
  const base = {
    resolve: resolveAsText,
    logger: noopLogger,
    profile: {
      provider: "mock",
      model: "claude-3-5-sonnet-20241022",
    } as ProviderProfile,
    homeDir: "/home" as ThreadContext["homeDir"],
    threadType: "root" as ThreadType,
    systemPrompt: "test system prompt" as unknown as SystemPrompt,
    systemInfo: {
      timestamp: "Mon Jan 01 2024 00:00:00 GMT+0000",
      platform: "linux",
      neovimVersion: "0.10.0",
      projectDir: "/tmp" as ProjectDir,
    },
    mcpToolManager: stub<MCPToolManager>({
      serverMap: {},
      getToolSpecs: () => [],
    }),
    threadManager: stub<ThreadContext["threadManager"]>({}),
    fileIO: stub<ThreadContext["fileIO"]>({
      readFile: async () => "",
      writeFile: async () => {},
      fileExists: async () => false,
      stat: async () => undefined,
    }),
    availableCapabilities: new Set(),
    environmentConfig: { type: "local" },
    getAgents: () => ({}),
    provider,
  } satisfies Omit<ThreadContext, "clientToolCreator">;
  const context = { ...base, ...overrides };
  const clientTools: ClientToolContext = {
    logger: context.logger,
    lspClient: stub<ClientToolContext["lspClient"]>({}),
    mcpToolManager: context.mcpToolManager,
    homeDir: context.homeDir,
    maxConcurrentSubagents: 1,
    maxConcurrentFastSubagents: 8,
    fileIO: context.fileIO,
    shell: stub<ClientToolContext["shell"]>({}),
    threadManager: context.threadManager,
    getAgents: context.getAgents,
    ...overrides,
  };
  return { ...context, clientToolCreator: clientToolCreator(clientTools) };
}

/** Fork a thread with an archive attached, the way assembly does in
 * production. */
export function cloneThread(args: Parameters<typeof Thread.clone>[0]): Thread {
  return archiveThread({
    logger: args.context.logger,
    callbacks: args.callbacks,
    build: (callbacks) => Thread.clone({ ...args, callbacks }),
  }).thread;
}

export function createAgentWithMock(
  overrides?: TestContextOverrides,
  threadId: ThreadId = "test-thread" as ThreadId,
  resolve?: ResolveSubmission,
  onUpdate?: () => void,
): {
  core: Thread;
  mockClient: MockAnthropicClient;
  context: ThreadContext;
} {
  const mockClient = new MockAnthropicClient();
  const provider = createMockProvider(mockClient);
  const context = baseTestContext(provider, {
    ...overrides,
    ...(resolve ? { resolve } : {}),
  });

  return {
    core: archiveThread({
      logger: context.logger,
      callbacks: { onUpdate: onUpdate ?? (() => {}) },
      build: (callbacks) =>
        new Thread(threadId, context, callbacks, {
          baseDir: TEST_ARCHIVE_DIR,
        }),
    }).thread,
    mockClient,
    context,
  };
}

/** What every test agent can vary, whichever provider backs it. */
type TestAgentOpts = {
  onUpdate?: () => void;
  onUsage?: ToolLoopDeps["onUsage"];
  onBeforeRequest?: ToolLoopDeps["onBeforeRequest"];
  checkBudget?: ToolLoopDeps["checkBudget"];
  onToolResults?: ToolLoopDeps["onToolResults"];
  context?: TestContextOverrides;
  /** Stand in for real tool execution. Tests about the loop's handling of
   * tool outcomes supply this instead of wiring up real tools. */
  executeTools?: ToolExecutor;
  /** Build on a copy of an existing conversation instead of a fresh one. */
  cloneFrom?: NativeInferenceManager;
};

function testManager(
  context: ThreadContext,
  cloneFrom: NativeInferenceManager | undefined,
): NativeInferenceManager {
  if (!cloneFrom)
    return context.provider.createInferenceManager({
      profile: context.profile,
      systemPrompt: context.systemPrompt,
      tools: getToolSpecs(
        context.threadType,
        context.mcpToolManager,
        context.availableCapabilities,
        context.getAgents(),
        context.subagentConfig,
        context.yieldSchema,
        context.getScriptRunner?.()?.getScriptCatalog(),
      ),
      ...(context.subagentConfig?.effort
        ? { effortOverride: context.subagentConfig.effort }
        : {}),
    });
  const manager = cloneFrom.clone();
  manager.truncateMessages(
    manager.getTurnEndIdx(
      (cloneFrom.log.messages.length - 1) as NativeMessageIdx,
    ),
  );
  return manager;
}

function buildTestAgent(
  provider: Provider,
  opts: TestAgentOpts,
): { agent: TestAgent } {
  const context = baseTestContext(provider, opts.context);
  const edlRegisters: EdlRegisters = { registers: new Map(), nextSavedId: 0 };
  const manager = testManager(context, opts.cloneFrom);
  // The bare-agent harness stands in for the thread: it owns tool execution
  // the same way, so the loop under test sees production wiring.
  const deps = {
    completedTools: new Map(),
    onUpdate: opts.onUpdate ?? (() => {}),
    createTool: context.clientToolCreator({
      threadId: "test-agent" as ThreadId,
    })({
      contextTracker: { files: context.initialFiles ?? {} },
      onToolApplied: () => {},
      edlRegisters,
      requestRender: () => {},
    }),
  };
  const executeTools: ToolExecutor =
    opts.executeTools ??
    ((requests, publishTools) =>
      executeToolBatch(requests, { ...deps, publishTools }));
  const agent = new TestAgent({
    logger: context.logger,
    manager,
    executeTools,
    onBeforeRequest: opts.onBeforeRequest ?? (() => Promise.resolve([])),
    checkBudget:
      opts.checkBudget ??
      (() => ({
        promise: Promise.resolve({ type: "proceed" }),
        abort: () => {},
      })),
    onToolResults: opts.onToolResults ?? (() => undefined),
    onUpdate: opts.onUpdate ?? (() => {}),
    ...(opts.onUsage ? { onUsage: opts.onUsage } : {}),
  });
  return { agent };
}

/** An `Agent` on a mock anthropic client, with no thread around it: the
 * harness for the tool loop itself. */
export function createTestAgent(
  opts?: TestAgentOpts & {
    anthropicOptions?: Partial<AnthropicInferenceOptions>;
    /** Share a client with another agent, so a test can watch one stream of
     * requests across both. */
    mockClient?: MockAnthropicClient;
  },
): {
  agent: TestAgent;
  mockClient: MockAnthropicClient;
} {
  const mockClient = opts?.mockClient ?? new MockAnthropicClient();
  const provider = createMockProvider(mockClient, opts?.anthropicOptions);
  return { ...buildTestAgent(provider, opts ?? {}), mockClient };
}

export const defaultOpenAIOptions: OpenAIInferenceOptions = {
  includeWebSearch: false,
  logger: noopLogger,
  validateInput,
};

/** The same harness over the openai manager. Both providers are driven by the
 * same `runToolLoop`, so the two differ only in which client is mocked. */
export function createTestOpenAIAgent(
  opts?: TestAgentOpts & {
    openaiOptions?: Partial<OpenAIInferenceOptions>;
    mockClient?: MockOpenAIClient;
    tools?: ProviderToolSpec[];
  },
): {
  agent: TestAgent;
  mockClient: MockOpenAIClient;
} {
  const mockClient = opts?.mockClient ?? new MockOpenAIClient();
  const tools = opts?.tools;
  const provider: Provider = {
    createInferenceManager(
      options: CreateInferenceManagerOptions,
    ): NativeInferenceManager {
      return new OpenAIInferenceManager(
        openaiInferenceOptions(tools ? { ...options, tools } : options),
        mockClient,
        { ...defaultOpenAIOptions, ...opts?.openaiOptions },
      );
    },
    forceToolUse() {
      throw new Error("Not implemented in mock");
    },
  };
  return {
    ...buildTestAgent(provider, {
      ...opts,
      context: {
        profile: stub<ProviderProfile>({
          provider: "openai",
          model: "gpt-5.4",
        }),
        ...opts?.context,
      },
    }),
    mockClient,
  };
}

/** One submission's worth of user input. */
export const userInput = (text: string): AgentInput[] => [
  { type: "text", text },
];

/** Drive one tool loop through the agent's only entry point. */
export const sendText = (
  agent: TestAgent,
  text: string,
): Promise<ToolLoopResult> => agent.send([{ type: "text", text }]).promise;

export async function cleanupArchive(threadId: ThreadId): Promise<void> {
  const dir = path.dirname(
    threadConversationLogPath(threadId, TEST_ARCHIVE_DIR),
  );
  await fs.rm(dir, { recursive: true, force: true });
}

/** The text of every user message in the log, flattened. */
export const userTexts = (thread: Thread): string[] =>
  thread
    .getProviderMessages()
    .filter((m) => m.role === "user")
    .flatMap((m) =>
      typeof m.content === "string"
        ? [m.content]
        : m.content
            .filter((c) => c.type === "text")
            .map((c) => (c as { text: string }).text),
    );

/** Unwrap a thread creation that the test expects to succeed. */
export async function created(
  creation: Promise<ThreadId | Aborted>,
): Promise<ThreadId> {
  const id = await creation;
  if (id === ABORTED) throw new Error("thread creation was aborted");
  return id;
}
export function uniqueThreadId(prefix: string): ThreadId {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}` as ThreadId;
}

/** Delivery and event assertions need the actual supervisor, not ContextFileAccess. */
export function getFileSupervisor(thread: Thread): FileSupervisor {
  return thread["core"].fileSupervisor;
}

/** Administrative resets are test fixtures, not part of Thread's parent API. */
/** The context deliveries the thread's current core has recorded. Retired
 * cores keep their own, so this observes only the live generation. */
export function getContextDeliveries(thread: Thread): ContextDelivery[] {
  return [...thread["core"]["contextDeliveries"].values()];
}
export function resetThread(
  thread: Thread,
  options: Parameters<Thread["replaceCore"]>[0],
) {
  const inFlight = thread["inFlight"];
  if (inFlight) void inFlight.abort();
  // Only the live submission is dropped: a settled yield outlives a reset.
  if (thread["status"].type === "running")
    thread["status"] = { type: "idle", lastResult: undefined };
  // A delivery still resolving loses its claim on the untouched entries.
  thread["mailbox"].restoreCheckout();
  return thread["replaceCore"](options);
}

/** Installs a test compactor while keeping any budget already configured:
 * `compactorSlot(thread).compactor = { run }`. */
export function compactorSlot(thread: Thread): { compactor: Compactor } {
  return {
    set compactor(compactor: Compactor) {
      thread["context"].compaction = {
        ...thread["context"].compaction,
        compactor,
      };
    },
    get compactor(): Compactor {
      const compactor = thread["context"].compaction?.compactor;
      if (!compactor) throw new Error("no compactor installed");
      return compactor;
    },
  };
}

export function sendResolved(
  content: AgentInput[],
  reminders: string[] = [],
): ResolvedSubmission {
  return { type: "send", prompt: { content, reminders } };
}
export function compactResolved(content: AgentInput[]): ResolvedSubmission {
  return { type: "compact", prompt: { content, reminders: [] } };
}

/** Adapts a promise-returning fake compaction to `Compactor.run`, for fakes
 * that never need to observe an abort. */
export function promiseRun(
  run: (
    messages: ReadonlyArray<ProviderMessage>,
    next: ReadonlyArray<AgentInput>,
  ) => Promise<CompactionOutcome>,
): Compactor["run"] {
  return (messages, next) => uninterruptible(run(messages, next));
}

/** White-box: backdate a thread's recorded user attention. */
export function setLastAttentionTime(
  session: Session,
  id: ThreadId,
  time: number,
): void {
  const record = session.getThread(id);
  if (!record) throw new Error(`unknown thread ${id}`);
  (record as SessionThread).lastAttentionTime = time;
}

/** Points the session's watcher registry at a fake transport with these manifests. */
export function useFakeWatchers(
  registry: WatcherRegistry,
  transport: WatcherTransport,
  manifests: ReadonlyArray<WatcherManifest>,
): void {
  registry.setTransportForTesting(transport);
  registry.setManifests(
    manifests.map((m) => ({
      ...m,
      dir: "/watchers",
      socketPath: `/watchers/${m.name}.sock`,
    })),
  );
}
/** Anchors a fork on the thread's current last message, i.e. the cut a test
 * would otherwise express as "the native index right now". */
export function lastMessageAnchor(thread: Thread): SelectionAnchor {
  return {
    messageIdx: (thread.getProviderMessages().length - 1) as MessageIdx,
    contentIdx: 0 as ContentBlockIdx,
    selectionText: "" as DisplayBufferText,
  };
}
