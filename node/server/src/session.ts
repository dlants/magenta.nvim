import type { JSONSchemaType } from "openai/lib/jsonschema.mjs";
import { v7 as uuidv7 } from "uuid";
import type { AgentsMap } from "./agents/agents.ts";
import type { FileIO } from "./capabilities/file-io.ts";
import {
  type ApprovalId,
  type PendingViolation,
  SandboxViolationHandler,
} from "./capabilities/sandbox-violation-handler.ts";
import type { ScriptRunner } from "./capabilities/script-runner.ts";
import type { ThreadManager } from "./capabilities/thread-manager.ts";
import type {
  DerivedAnchor,
  DerivedKind,
  MessageIdx,
  ScriptInvocationId,
  SelectionAnchor,
  SubagentConfig,
  ThreadId,
  ThreadOrigin,
  ThreadType,
} from "./chat-types.ts";
import type { ThreadCompactor } from "./compaction/compactor.ts";
import { Emitter } from "./emitter.ts";
import type { ClientEffectHandler } from "./protocol/client.ts";
import type { ProviderProfile } from "./provider-options.ts";
import type { ModelPrice } from "./providers/pricing.ts";
import type {
  AgentInput,
  NativeMessageIdx,
  Provider,
  ProviderMessage,
} from "./providers/provider-types.ts";
import { buildReflectSeed } from "./reflect/seed.ts";
import type { ScriptSandboxRoot } from "./scripts/script-manager.ts";
import { EMPTY_SPEND, mergeSpend, type Spend } from "./spend.ts";
import type { EnvironmentConfig, Thread, ThreadCallbacks } from "./thread.ts";
import { ABORTED, type Aborted, type ThreadOutcome } from "./thread-api.ts";
import {
  assembleThread,
  type ChatThreadPolicy,
  type PreparedThreadContext,
  type ThreadInitialization,
} from "./thread-assembly.ts";
import * as ThreadTitle from "./tools/thread-title.ts";
import { Defer, type Task } from "./utils/async.ts";
import type {
  AbsFilePath,
  ProjectDir,
  UnresolvedFilePath,
} from "./utils/files.ts";
import type { WatcherRegistry } from "./watchers/watcher-registry.ts";

export type SessionId = string & { __sessionId: true };

/** Everything the session needs to know about a thread it owns. Host-specific
 * collaborators are not here: they are prepared per thread by the host and
 * keyed by thread id there. */
export type SessionCreateOptions = {
  threadId?: ThreadId;
  profile: ProviderProfile;
  /** Reflect threads need a seed and an origin, so only
   * `Session.reflectThread` creates them. */
  threadType: Exclude<ThreadType, "reflect">;
  parent?: ThreadId;
  contextFiles?: UnresolvedFilePath[];
  /** Bootstrap content the session submits itself, with no view involved. */
  inputMessages?: AgentInput[];
  subagentConfig?: SubagentConfig;
  fileIO?: FileIO;
  environmentConfig?: EnvironmentConfig;
  yieldSchema?: JSONSchemaType;
  scriptInvocationId?: ScriptInvocationId;
  scriptName?: string;
  label?: string;
  autoCompactThreshold?: number;
  autoCompactPrompt?: string;
};

/** What the host is asked to prepare: a fresh thread, or a fork frozen at an
 * index of a source thread this session owns. */
/** Options of a thread the session owns, whichever way it was created. */
export type ThreadOptions = Omit<SessionCreateOptions, "threadType"> & {
  threadType: ThreadType;
};
export type ThreadPreparation =
  | { type: "fresh"; options: SessionCreateOptions & { threadId: ThreadId } }
  | {
      type: "fork";
      options: ThreadOptions & { threadId: ThreadId };
      source: Thread;
      anchor: DerivedAnchor;
      /** Last native message the clone keeps (before turn-end extension). */
      nativeMessageIdx: NativeMessageIdx;
    }
  /** A fresh thread whose native log starts with `seed`; the source is
   * recorded as its origin, not cloned. */
  | {
      type: "reflect";
      options: ThreadOptions & { threadId: ThreadId; threadType: "reflect" };
      source: Thread;
      anchor: DerivedAnchor;
      seed: AgentInput[];
      /** Source context files the reflection treats as already read: their
       * contents are covered by the seed, so only later changes are sent. */
      loadedContextFiles: AbsFilePath[];
    };

export type PreparedThread = {
  context: PreparedThreadContext;
  /** Host-resolved option defaults; per-thread overrides win over these. */
  autoCompactThreshold?: number;
  autoCompactPrompt: string;
  /** Where the conversation archive is written. Tests point this at a scratch
   * directory instead of the user's archive. */
  archiveBaseDir?: string;
  /** Release only the resources this preparation acquired. */
  release?: () => Promise<void>;
};

/** `missing`: the selected name is absent from the reloaded options, so the
 * default applies until it reappears. */
export type ProfileSelection =
  | { type: "default"; profile: ProviderProfile }
  | { type: "selected"; profile: ProviderProfile }
  | { type: "missing"; name: string; profile: ProviderProfile };
export interface SessionHost {
  /** Looks the name up in the current options. */
  getProfile(name: string): ProviderProfile | undefined;
  getDefaultProfile(): ProviderProfile;
  getPricing(): Record<string, ModelPrice> | undefined;
  getAgents?(): AgentsMap;
  getProvider?(profile: ProviderProfile): Provider;
  /** `abort` only interrupts: a preparation that has already acquired
   * resources still resolves with them so the session can release them. */
  prepareThread(
    request: ThreadPreparation,
    session: Session,
  ): Task<PreparedThread | Aborted>;
}

export type SessionThread = {
  id: ThreadId;
  parentThreadId: ThreadId | undefined;
  scriptInvocationId?: ScriptInvocationId;
  /** Set once at creation for forks; separate from `parentThreadId`, since a
   * fork is not a subagent child. */
  origin: ThreadOrigin | undefined;
  lastActivityTime: number;
  /** Last time the user attended to this thread (viewed it, submitted to it).
   * Distinct from `lastActivityTime`, which agent updates also bump; it drives
   * pull request polling dormancy. */
  lastAttentionTime: number;
  /** Retained so child profile/environment derivation and forking read session
   * state rather than a view wrapper. */
  options: ThreadOptions;
} & (
  | { state: "pending" }
  | { state: "error"; error: Error }
  | {
      state: "initialized";
      thread: Thread;
      compactor: ThreadCompactor | undefined;
    }
);

export type SessionEvents = {
  /** Invalidation: the record for this id may have changed in any way. */
  changed: [id: ThreadId];
  removed: [id: ThreadId];
  "settings-changed": [];
};

/** The authoritative thread registry: identity, hierarchy, construction
 * policy, lifecycle results and teardown for one implicit session. Views are
 * observers; execution never depends on one being attached. */
/** A creation's cancellation state and the preparation it has in flight. */
class PendingCreation {
  aborted = false;
  private current: Task<PreparedThread | Aborted> | undefined;

  async run(
    preparation: Task<PreparedThread | Aborted>,
  ): Promise<PreparedThread | Aborted> {
    this.current = preparation;
    if (this.aborted) preparation.abort();
    try {
      return await preparation.promise;
    } finally {
      this.current = undefined;
    }
  }

  abort(): void {
    this.aborted = true;
    this.current?.abort();
  }
}

export class Session extends Emitter<SessionEvents> implements ThreadManager {
  readonly id: SessionId = uuidv7() as SessionId;
  private records = new Map<ThreadId, SessionThread>();
  /** Retained for known ids (including deleted ones) until disposal, so a late
   * `awaitThreadResult` settles instead of hanging. */
  private results = new Map<ThreadId, Defer<ThreadOutcome>>();
  /** Subtree spend of deleted descendants, folded in so deletion never lowers
   * an ancestor's total. */
  private retiredSpend = new Map<ThreadId, Spend>();
  private lastSeenSpend = new Map<ThreadId, Spend>();
  private pending = new Map<ThreadId, PendingCreation>();
  private releases = new Map<ThreadId, () => Promise<void>>();
  private cleanup = new Set<Promise<unknown>>();
  private disposed = false;
  private disposal: Promise<void> | undefined;
  /** Late-bound so scripts can be wired after construction, before any thread
   * exists. */
  scriptRunner: ScriptRunner | undefined;
  /** The attached client, if any. Read at preparation time, so attaching or
   * detaching never changes existing threads. */
  private client: ClientEffectHandler | undefined;
  private clientWaiters = new Set<Defer<ClientEffectHandler | Aborted>>();

  /** Pending sandbox approvals per thread. Server state: they outlive any
   * attached view and are rejected when their thread is aborted or deleted. */
  private approvals = new Map<ThreadId, SandboxViolationHandler>();
  /** Bypass state for session-owned roots. */
  /** Sandbox is off by default; roots listed here have it enabled. */
  private sandboxed = new Set<ThreadId>();
  /** Roots whose bypass state is owned elsewhere (a script invocation). */
  private sandboxRoots = new Map<
    ThreadId,
    () => ScriptSandboxRoot | undefined
  >();

  private selectedProfileName: string | undefined;
  readonly watcherRegistry: WatcherRegistry | undefined;
  constructor(
    private host: SessionHost,
    opts: {
      watcherRegistry?: WatcherRegistry;
    } = {},
  ) {
    super();
    this.watcherRegistry = opts.watcherRegistry;
  }

  /** Applies to threads created afterwards. Kept in memory only. */
  setActiveProfile(name: string): void {
    if (!this.host.getProfile(name)) {
      throw new Error(`Profile "${name}" not found.`);
    }
    this.selectedProfileName = name;
    this.emit("settings-changed");
  }

  /** Resolved against the current options on every read, since options can
   * reload and drop the selected name. */
  getProfileSelection(): ProfileSelection {
    const name = this.selectedProfileName;
    if (name === undefined) {
      return { type: "default", profile: this.host.getDefaultProfile() };
    }
    const profile = this.host.getProfile(name);
    return profile
      ? { type: "selected", profile }
      : { type: "missing", name, profile: this.host.getDefaultProfile() };
  }

  getActiveProfile(): ProviderProfile {
    return this.getProfileSelection().profile;
  }

  attachClient(client: ClientEffectHandler): void {
    this.client = client;
    const waiters = [...this.clientWaiters];
    this.clientWaiters.clear();
    for (const waiter of waiters) waiter.resolve(client);
  }
  /** Resolves with the attached client, or with the next one to attach.
   * Aborting resolves `ABORTED` and drops the waiter; dispose rejects it. */
  awaitClient(): Task<ClientEffectHandler | Aborted> {
    const waiter = new Defer<ClientEffectHandler | Aborted>();
    if (this.disposed) {
      waiter.reject(new Error("Session disposed"));
    } else if (this.client) {
      waiter.resolve(this.client);
    } else {
      this.clientWaiters.add(waiter);
    }
    return {
      promise: waiter.promise,
      abort: () => {
        if (!this.clientWaiters.delete(waiter)) return;
        waiter.resolve(ABORTED);
      },
    };
  }
  /** Outstanding `awaitClient` waiters, so views can show a waiting state. */
  get awaitingClient(): number {
    return this.clientWaiters.size;
  }

  detachClient(): void {
    this.client = undefined;
  }

  getClient(): ClientEffectHandler | undefined {
    return this.client;
  }

  getThread(id: ThreadId): Readonly<SessionThread> | undefined {
    return this.records.get(id);
  }

  listThreads(): readonly Readonly<SessionThread>[] {
    return [...this.records.values()];
  }

  getProjectDir(id: ThreadId): ProjectDir {
    const record = this.records.get(id);
    if (record?.state !== "initialized") {
      throw new Error(`Thread ${id} not available`);
    }
    return record.thread.systemInfo.projectDir;
  }
  getOrigin(id: ThreadId): ThreadOrigin | undefined {
    return this.records.get(id)?.origin;
  }

  /** Threads derived from `id` (optionally of one kind), in creation order. */
  listDerived(
    id: ThreadId,
    kind?: DerivedKind,
  ): Array<{ threadId: ThreadId; origin: ThreadOrigin }> {
    const derived: Array<{ threadId: ThreadId; origin: ThreadOrigin }> = [];
    for (const record of this.records.values()) {
      const origin = record.origin;
      if (
        origin?.sourceThreadId === id &&
        (kind === undefined || origin.kind === kind)
      ) {
        derived.push({ threadId: record.id, origin });
      }
    }
    return derived;
  }

  /** Own spend plus deleted and live descendants' spend. */
  getPricing(): Record<string, ModelPrice> | undefined {
    return this.host.getPricing();
  }
  getSubtreeSpend(id: ThreadId): Spend {
    const children = this.buildChildrenMap();
    const visit = (target: ThreadId): Spend => {
      const record = this.records.get(target);
      let spend = this.retiredSpend.get(target) ?? EMPTY_SPEND;
      if (record?.state === "initialized") {
        spend = mergeSpend(spend, record.thread.spend);
      }
      for (const child of children.get(target) ?? []) {
        spend = mergeSpend(spend, visit(child));
      }
      return spend;
    };
    return visit(id);
  }

  getRootAncestorId(id: ThreadId): ThreadId {
    let parent = this.records.get(id)?.parentThreadId;
    while (parent) {
      id = parent;
      parent = this.records.get(id)?.parentThreadId;
    }
    return id;
  }

  /** Note activity a view observed (a submission, a finished submission, a pending
   * approval). Activity time is session state; observers do not mutate it. */
  recordActivity(id: ThreadId): void {
    const record = this.records.get(id);
    if (!record) return;
    record.lastActivityTime = Date.now();
    this.emit("changed", id);
  }

  /** Note that the user is attending to the thread; wakes dormant pollers. */
  markAttended(id: ThreadId): void {
    const record = this.records.get(id);
    if (!record) return;
    record.lastAttentionTime = Date.now();
    if (record.state === "initialized") record.thread.noteAttention();
  }
  /** A running thread counts as attended now. Undefined for unknown threads. */
  getLastAttention(id: ThreadId): number | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    if (
      record.state === "initialized" &&
      record.thread.state.type === "running"
    ) {
      return Date.now();
    }
    return record.lastAttentionTime;
  }
  /** The approval store a host wires into a thread's environment. */
  approvalsFor(id: ThreadId): SandboxViolationHandler {
    let handler = this.approvals.get(id);
    if (!handler) {
      handler = new SandboxViolationHandler(() => this.recordActivity(id));
      this.approvals.set(id, handler);
    }
    return handler;
  }

  getPendingApprovals(id: ThreadId): ReadonlyMap<ApprovalId, PendingViolation> {
    return this.approvals.get(id)?.getPendingViolations() ?? new Map();
  }

  approve(id: ThreadId, approvalId: ApprovalId): void {
    this.approvals.get(id)?.approve(approvalId);
  }

  reject(id: ThreadId, approvalId: ApprovalId): void {
    this.approvals.get(id)?.reject(approvalId);
  }

  approveAll(id: ThreadId): void {
    this.approvals.get(id)?.approveAll();
  }

  rejectAll(id: ThreadId): void {
    this.approvals.get(id)?.rejectAll();
  }

  /** Derived threads share their source's sandbox, like subagents share
   * their parent's, though they are not its children for lifecycle. */
  private sandboxParentOf(id: ThreadId): ThreadId | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    if (record.parentThreadId) return record.parentThreadId;
    return record.origin?.sourceThreadId;
  }

  private getSandboxRootId(id: ThreadId): ThreadId {
    let parent = this.sandboxParentOf(id);
    while (parent) {
      id = parent;
      parent = this.sandboxParentOf(id);
    }
    return id;
  }

  approveAllPendingInSubtree(id: ThreadId): void {
    const children = new Map<ThreadId, ThreadId[]>();
    for (const childId of this.records.keys()) {
      const parent = this.sandboxParentOf(childId);
      if (parent)
        children.set(parent, [...(children.get(parent) ?? []), childId]);
    }
    const approve = (threadId: ThreadId) => {
      this.approveAll(threadId);
      for (const child of children.get(threadId) ?? []) approve(child);
    };
    approve(id);
  }

  /** Bypass is a property of the root of the tree, which a script invocation
   * may own. */
  isSandboxBypassed(id: ThreadId): boolean {
    const root = this.getSandboxRootId(id);
    const external = this.sandboxRoots.get(root)?.();
    if (external) return external.isSandboxBypassed;
    return !this.sandboxed.has(root);
  }

  toggleSandboxBypass(id: ThreadId): void {
    const root = this.getSandboxRootId(id);
    const external = this.sandboxRoots.get(root)?.();
    if (external) {
      external.toggle();
    } else if (this.sandboxed.has(root)) {
      this.sandboxed.delete(root);
    } else {
      this.sandboxed.add(root);
    }
    if (this.isSandboxBypassed(root)) this.approveAllPendingInSubtree(root);
    this.emit("changed", root);
  }

  registerSandboxRoot(
    id: ThreadId,
    getSandboxRoot: () => ScriptSandboxRoot | undefined,
  ): void {
    this.sandboxRoots.set(id, getSandboxRoot);
  }

  buildChildrenMap(): Map<ThreadId, ThreadId[]> {
    const map = new Map<ThreadId, ThreadId[]>();
    for (const record of this.records.values()) {
      if (record.parentThreadId === undefined) continue;
      map.set(record.parentThreadId, [
        ...(map.get(record.parentThreadId) ?? []),
        record.id,
      ]);
    }
    return map;
  }

  /** Asynchronous work disposal has to drain. */
  private track<T>(promise: Promise<T>): Promise<T> {
    this.cleanup.add(promise);
    void promise
      .catch(() => {})
      .finally(() => this.cleanup.delete(promise as Promise<unknown>));
    return promise;
  }

  createThread(options: SessionCreateOptions): Promise<ThreadId | Aborted> {
    return this.track(
      this.create({
        type: "fresh",
        options: {
          ...options,
          threadId: options.threadId ?? (uuidv7() as ThreadId),
        },
      }),
    );
  }

  createRootThread(): Promise<ThreadId | Aborted> {
    return this.createThread({
      profile: this.getActiveProfile(),
      threadType: "root",
    });
  }

  createAgentThread(agentName: string): Promise<ThreadId | Aborted> {
    const agents = this.host.getAgents?.() ?? {};
    const agent = agents[agentName];
    if (!agent) {
      throw new Error(
        `Agent "${agentName}" not found. Available agents: ${Object.keys(agents).join(", ")}`,
      );
    }
    return this.createThread({
      profile: this.getActiveProfile(),
      threadType: "root",
      subagentConfig: {
        agentName: agent.name,
        systemPrompt: agent.systemPrompt,
        systemReminder: agent.systemReminder,
        tier: agent.tier,
      },
    });
  }

  /** A script-owned thread: same registry, plus the invocation it belongs to
   * and the yield schema its result must satisfy. */
  spawnScriptThread(opts: {
    threadId?: ThreadId;
    scriptInvocationId: ScriptInvocationId;
    scriptName: string;
    prompt: string;
    yieldSchema: JSONSchemaType;
    profile?: ProviderProfile;
    projectDir?: ProjectDir;
    contextFiles?: UnresolvedFilePath[];
    systemReminder?: string;
    autoCompactThreshold?: number;
    autoCompactPrompt?: string;
  }): Promise<ThreadId | Aborted> {
    const { contextFiles: _contextFiles, prompt: _prompt, ...rest } = opts;
    return this.createThread({
      ...rest,
      profile: opts.profile ?? this.getActiveProfile(),
      threadType: "subagent",
      environmentConfig: {
        type: "local",
        ...(opts.projectDir ? { projectDir: opts.projectDir } : {}),
      },
      ...(opts.contextFiles ? { contextFiles: opts.contextFiles } : {}),
      ...(opts.systemReminder
        ? { subagentConfig: { systemReminder: opts.systemReminder } }
        : {}),
      inputMessages: [
        {
          type: "text",
          text: opts.prompt,
        },
      ],
    });
  }

  /** Generate a concise title for a script invocation, mirroring how thread
   * titles are generated: a fast-model forced tool-use call. */
  async generateScriptTitle(
    scriptName: string,
    description: string,
    parameters: unknown,
  ): Promise<string | undefined> {
    const profile = this.getActiveProfile();
    if (!this.host.getProvider) {
      throw new Error("No title provider configured");
    }
    const result = await this.host.getProvider(profile).forceToolUse({
      model: profile.fastModel,
      input: [
        {
          type: "text",
          text: `\
A script has been invoked. Come up with a succinct title describing this specific invocation.

Script name: ${scriptName}
Description: ${description}
Parameters: ${JSON.stringify(parameters)}

The title must be a single line (no newlines) and a few words long (ideally around 40 characters or fewer).`,
        },
      ],
      spec: ThreadTitle.spec,
      disableCaching: true,
    }).promise;
    if (result.toolRequest.status === "ok") {
      const input = ThreadTitle.validateInput(
        result.toolRequest.value.input as { [key: string]: unknown },
      );
      if (input.status === "ok") return input.value.title;
    }
    return undefined;
  }

  private async create(
    request: ThreadPreparation,
  ): Promise<ThreadId | Aborted> {
    const { options } = request;
    const id = options.threadId;
    if (this.disposed) throw new Error("Session disposed");
    if (this.results.has(id)) throw new Error(`Thread ${id} already exists`);
    if (options.parent && !this.records.has(options.parent)) {
      throw new Error(`Parent thread ${options.parent} not available`);
    }

    // The id and its record exist before any asynchronous preparation, so a
    // deletion that lands mid-flight has something to invalidate.
    const pending = new PendingCreation();
    this.pending.set(id, pending);
    const record: SessionThread = {
      id,
      state: "pending",
      parentThreadId: options.parent,
      origin:
        request.type === "fresh"
          ? undefined
          : {
              type: "derived",
              kind: request.type,
              sourceThreadId: request.source.id,
              anchor: request.anchor,
            },
      ...(options.scriptInvocationId
        ? { scriptInvocationId: options.scriptInvocationId }
        : {}),
      lastActivityTime: Date.now(),
      lastAttentionTime: Date.now(),
      options,
    };
    this.records.set(id, record);
    this.results.set(id, new Defer());
    this.emit("changed", id);

    let prepared: PreparedThread | undefined;
    let thread: Thread | undefined;
    let releaseRegistered = false;
    /** Undo whatever creation got as far as. A thread that never made it into
     * the registry (or whose record was deleted while we were finishing) must
     * not be left running. */
    const discard = async () => {
      try {
        if (
          thread &&
          !thread.isDestroyed &&
          this.records.get(id)?.state !== "initialized"
        ) {
          await thread.destroy();
        }
      } finally {
        if (releaseRegistered) {
          const release = this.releases.get(id);
          this.releases.delete(id);
          await release?.();
        } else {
          await prepared?.release?.();
        }
      }
    };
    const cancelled = () => pending.aborted || this.records.get(id) !== record;
    try {
      const preparation = await pending.run(
        this.host.prepareThread(request, this),
      );
      if (preparation === ABORTED) return ABORTED;
      prepared = preparation;
      if (cancelled()) {
        await discard();
        return ABORTED;
      }
      const ready = preparation;

      const current = () =>
        !pending.aborted && this.records.get(id)?.state === "initialized";
      const callbacks: ThreadCallbacks = {
        onUpdate: () => {
          const entry = this.records.get(id);
          if (!current() || !entry) return;
          entry.lastActivityTime = Date.now();
          this.emit("changed", id);
          if (entry.state !== "initialized") return;
          const spend = entry.thread.spend;
          if (this.lastSeenSpend.get(id) === spend) return;
          this.lastSeenSpend.set(id, spend);
          // Ancestors' totals include this thread's spend.
          let ancestor = entry.parentThreadId;
          while (ancestor) {
            this.emit("changed", ancestor);
            ancestor = this.records.get(ancestor)?.parentThreadId;
          }
        },
      };

      const assembled = assembleThread({
        id,
        initialization: this.initialization(request, ready),
        context: { ...ready.context, threadManager: this },
        callbacks,
      });
      thread = assembled.thread;
      if (options.label) thread.setTitle(options.label);
      if (ready.release) {
        this.releases.set(id, ready.release);
        releaseRegistered = true;
      }
      this.records.set(id, {
        ...record,
        state: "initialized",
        // The environment the host actually resolved is what children inherit,
        // not the (possibly absent) request.
        options: {
          ...options,
          environmentConfig: ready.context.environmentConfig,
        },
        thread,
        compactor: assembled.compactor,
      });
      thread.result.then(
        (result) => {
          this.results.get(id)?.resolve(result);
        },
        (error: unknown) =>
          this.results
            .get(id)
            ?.resolve({ type: "aborted", reason: String(error) }),
      );
      this.emit("changed", id);

      if (options.contextFiles?.length) {
        await thread.contextFiles.addFiles(options.contextFiles);
      }
      if (!current()) {
        await discard();
        return ABORTED;
      }

      if (options.inputMessages) {
        void thread
          .submit({ type: "resolved", messages: options.inputMessages })
          .catch((error: unknown) =>
            prepared?.context.logger.error(String(error)),
          );
      }
      return id;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (this.records.get(id) === record) {
        this.records.set(id, { ...record, state: "error", error: failure });
        this.results
          .get(id)
          ?.resolve({ type: "aborted", reason: failure.message });
        this.emit("changed", id);
      }
      await discard();
      throw failure;
    } finally {
      this.pending.delete(id);
    }
  }

  private initialization(
    request: ThreadPreparation,
    prepared: PreparedThread,
  ): ThreadInitialization {
    const { options } = request;
    if (request.type === "fork") {
      return {
        type: "fork",
        sourceThread: request.source,
        nativeMessageIdx: request.nativeMessageIdx,
      };
    }
    const archive = {
      ...(options.scriptName ? { scriptName: options.scriptName } : {}),
      ...(prepared.archiveBaseDir ? { baseDir: prepared.archiveBaseDir } : {}),
    };
    const archiveOptions = Object.keys(archive).length
      ? { archiveOptions: archive }
      : {};
    if (options.threadType === "compact") {
      return { type: "fresh", threadType: "compact", ...archiveOptions };
    }
    const threshold =
      options.autoCompactThreshold ?? prepared.autoCompactThreshold;
    const policy: ChatThreadPolicy = {
      ...(threshold !== undefined ? { autoCompactThreshold: threshold } : {}),
      autoCompactPrompt:
        options.autoCompactPrompt ?? prepared.autoCompactPrompt,
    };
    if (request.type === "reflect") {
      return {
        type: "fresh",
        threadType: "reflect",
        ...archiveOptions,
        policy,
        seed: request.seed,
      };
    }
    return {
      type: "fresh",
      threadType: request.options.threadType,
      ...archiveOptions,
      policy,
    };
  }

  /** Derive a thread from `sourceThreadId` at `selection`, or without one
   * from the whole thread so far (anchored to its last message). A fork clones
   * the source's native log up to the anchored message, a byte-identical
   * prefix that reuses the source's prompt cache; a reflect is a fresh thread
   * seeded with an abridged transcript. Nothing is sent until the user submits. */
  deriveThread(
    sourceThreadId: ThreadId,
    kind: DerivedKind,
    selection?: SelectionAnchor,
  ): Promise<ThreadId | Aborted> {
    const source = this.records.get(sourceThreadId);
    if (source?.state !== "initialized") {
      throw new Error(`Thread ${sourceThreadId} not available for ${kind}`);
    }
    const history = source.thread.getProviderMessages();
    const lastIdx = history.length - 1;
    const anchor: DerivedAnchor = selection ?? {
      messageIdx: lastIdx >= 0 ? (lastIdx as MessageIdx) : undefined,
    };
    // A whole-thread fork keeps everything, including an empty thread.
    if (kind === "fork" && !selection) {
      return this.createFork(source, anchor, source.thread.nativeMessageIdx);
    }
    if (anchor.messageIdx === undefined) {
      throw new Error(`Cannot ${kind} an empty thread`);
    }
    const message = history[anchor.messageIdx];
    if (!message) {
      throw new Error(`Anchor message ${anchor.messageIdx} not found`);
    }
    if (kind === "fork") {
      return this.createFork(source, anchor, lastNativeIdxOf(message));
    }
    const seed = buildReflectSeed({ history, anchor });
    return this.track(
      this.create({
        type: "reflect",
        options: {
          threadId: uuidv7() as ThreadId,
          profile: source.options.profile,
          threadType: "reflect",
          ...(source.options.environmentConfig
            ? { environmentConfig: source.options.environmentConfig }
            : {}),
        },
        source: source.thread,
        anchor,
        seed,
        loadedContextFiles: Object.keys(
          source.thread.contextFiles.files,
        ) as AbsFilePath[],
      }),
    );
  }
  /** Transitional wrapper until the client derives by anchor: forks at the
   * message containing `nativeMessageIdx` (default: the last one). */
  forkThread(
    sourceThreadId: ThreadId,
    nativeMessageIdx?: NativeMessageIdx,
  ): Promise<ThreadId | Aborted> {
    const source = this.records.get(sourceThreadId);
    if (source?.state !== "initialized") {
      throw new Error(`Thread ${sourceThreadId} not available for forking`);
    }
    if (nativeMessageIdx === undefined) {
      return this.deriveThread(sourceThreadId, "fork");
    }
    const history = source.thread.getProviderMessages();
    const messageIdx = history.findLastIndex(
      (m) => m.content.length > 0 && lastNativeIdxOf(m) <= nativeMessageIdx,
    );
    return this.createFork(
      source,
      { messageIdx: messageIdx >= 0 ? (messageIdx as MessageIdx) : undefined },
      nativeMessageIdx,
    );
  }
  private createFork(
    source: Extract<SessionThread, { state: "initialized" }>,
    anchor: DerivedAnchor,
    nativeMessageIdx: NativeMessageIdx,
  ): Promise<ThreadId | Aborted> {
    const {
      parent: _parent,
      inputMessages: _inputMessages,
      contextFiles: _contextFiles,
      label: _label,
      ...options
    } = source.options;
    return this.track(
      this.create({
        type: "fork",
        options: { ...options, threadId: uuidv7() as ThreadId },
        source: source.thread,
        anchor,
        nativeMessageIdx,
      }),
    );
  }
  /** Transitional wrapper until the client calls `deriveThread`. */
  reflectThread(
    sourceThreadId: ThreadId,
    selection?: SelectionAnchor,
  ): Promise<ThreadId | Aborted> {
    return this.deriveThread(sourceThreadId, "reflect", selection);
  }
  async spawnThread(
    opts: Parameters<ThreadManager["spawnThread"]>[0],
  ): Promise<ThreadId | Aborted> {
    const parent = this.records.get(opts.parentThreadId);
    if (parent?.state !== "initialized") {
      throw new Error(`Parent thread ${opts.parentThreadId} not available`);
    }
    const base = parent.options.profile;
    const profile: ProviderProfile = opts.subagentConfig?.fastModel
      ? {
          ...base,
          model: base.fastModel,
          thinking: undefined,
          reasoning: undefined,
        }
      : opts.subagentConfig?.thinkingModel
        ? { ...base, model: base.thinkingModel }
        : base;
    const environmentConfig: EnvironmentConfig = opts.projectDir
      ? { type: "local", projectDir: opts.projectDir }
      : (parent.options.environmentConfig ?? { type: "local" });
    const { prompt: _prompt, parentThreadId: _parentThreadId, ...rest } = opts;
    return this.createThread({
      ...rest,
      profile,
      parent: opts.parentThreadId,
      environmentConfig,
      inputMessages: [
        {
          type: "text",
          text: opts.prompt,
        },
      ],
    });
  }

  /** Invalidate a creation that has not registered a thread yet. */
  private abortPending(id: ThreadId): void {
    const record = this.records.get(id);
    if (record?.state !== "pending") return;
    this.pending.get(id)?.abort();
    const error = new Error("Thread creation aborted");
    this.records.set(id, { ...record, state: "error", error });
    this.results.get(id)?.resolve({ type: "aborted", reason: error.message });
    this.emit("changed", id);
  }

  /** Abort a thread and its descendants. Only the requested thread's unsent
   * input is returned; a descendant's input is not the caller's to restore. */
  async abortThread(id: ThreadId): ReturnType<Thread["abort"]> {
    const children = this.buildChildrenMap();
    // Every abort is issued before the first await, so a caller that dispatched
    // an abort can observe the request having landed synchronously.
    const start = (target: ThreadId) => {
      this.abortPending(target);
      this.rejectAll(target);
      const entry = this.records.get(target);
      return entry?.state === "initialized" && !entry.thread.yielded
        ? entry.thread.abort()
        : undefined;
    };
    const own = start(id);
    const descendants: Promise<unknown>[] = [];
    const startSubtree = (target: ThreadId) => {
      const aborting = start(target);
      if (aborting) descendants.push(aborting);
      for (const child of children.get(target) ?? []) startSubtree(child);
    };
    for (const child of children.get(id) ?? []) startSubtree(child);
    await Promise.all(descendants);
    return (await own) ?? { unsent: [] };
  }

  deleteThread(id: ThreadId): void {
    for (const child of this.buildChildrenMap().get(id) ?? []) {
      this.deleteThread(child);
    }
    // Derived threads hang off this thread; they go with it.
    for (const { threadId } of this.listDerived(id)) {
      this.deleteThread(threadId);
    }
    const record = this.records.get(id);
    if (!record) return;
    // Detach synchronously: a preparation still in flight can no longer
    // register or submit, and its result is released asynchronously below.
    this.pending.get(id)?.abort();
    this.pending.delete(id);
    this.rejectAll(id);
    this.approvals.delete(id);
    this.sandboxed.delete(id);
    if (record.parentThreadId && this.records.has(record.parentThreadId)) {
      this.retiredSpend.set(
        record.parentThreadId,
        mergeSpend(
          this.retiredSpend.get(record.parentThreadId) ?? EMPTY_SPEND,
          this.getSubtreeSpend(id),
        ),
      );
    }
    this.retiredSpend.delete(id);
    this.lastSeenSpend.delete(id);
    this.sandboxRoots.delete(id);
    this.records.delete(id);
    this.results
      .get(id)
      ?.resolve({ type: "aborted", reason: "thread deleted" });
    const release = this.releases.get(id);
    this.releases.delete(id);
    void this.track(
      (async () => {
        try {
          if (record.state === "initialized") await record.thread.destroy();
        } finally {
          await release?.();
        }
      })(),
    ).catch(() => {});
    this.emit("removed", id);
  }

  awaitThreadResult(id: ThreadId): Promise<ThreadOutcome> {
    const result = this.results.get(id);
    if (!result) {
      return Promise.reject(new Error(`Unknown thread ${id}`));
    }
    return result.promise;
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    for (const id of [...this.records.keys()]) this.deleteThread(id);
    for (const waiter of this.clientWaiters) {
      waiter.reject(new Error("Session disposed"));
    }
    this.clientWaiters.clear();
    this.disposal = (async () => {
      while (this.cleanup.size) await Promise.allSettled([...this.cleanup]);
      this.removeAllListeners();
    })();
    return this.disposal;
  }
}

/** The last native message backing a display message. */
function lastNativeIdxOf(message: ProviderMessage): NativeMessageIdx {
  return Math.max(
    ...message.content.map((c) => c.nativeMessageIdx),
  ) as NativeMessageIdx;
}
