import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { expect, it } from "vitest";
import { type AgentsMap, loadAgents } from "../agents/agents.ts";
import { threadState } from "../protocol/state.ts";
import type { MockStream } from "../providers/mock-anthropic-client.ts";
import { type Harness, withHarness } from "../test/harness.ts";
import { noopLogger } from "../test-helpers.ts";
import type { Thread } from "../thread.ts";
import type { ToolName, ToolRequestId } from "../tool-types.ts";
import { pollUntil } from "../utils/async.ts";
import type { ProjectDir } from "../utils/files.ts";

/** The built-in agent definitions shipped in the server source tree. */
const builtinAgents = loadAgents({
  projectDir: "/project" as ProjectDir,
  logger: noopLogger,
  options: {
    agentsPaths: [path.join(import.meta.dirname, "../agents")],
    skillsPaths: [],
  },
});

function spawn(
  stream: MockStream,
  id: string,
  agents: { prompt: string; agentType?: string }[],
) {
  stream.respond({
    stopReason: "tool_use",
    text: "Spawning.",
    toolRequests: [
      {
        status: "ok",
        value: {
          id: id as ToolRequestId,
          toolName: "spawn_subagents" as ToolName,
          input: { agents },
        },
      },
    ],
  });
}

function yieldResult(stream: MockStream, id: string, result: string) {
  stream.respond({
    stopReason: "tool_use",
    text: "Done.",
    toolRequests: [
      {
        status: "ok",
        value: {
          id: id as ToolRequestId,
          toolName: "yield_to_parent" as ToolName,
          input: { result },
        },
      },
    ],
  });
}

function childThread(h: Harness, parent: Thread): Thread {
  const record = h.session
    .listThreads()
    .find((t) => t.parentThreadId === parent.id);
  if (record?.state !== "initialized") throw new Error("no child thread yet");
  return record.thread;
}

function toolResultText(stream: MockStream, id: string): string {
  const block = stream.messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .find(
      (b): b is Anthropic.ToolResultBlockParam =>
        b.type === "tool_result" && b.tool_use_id === id,
    );
  if (!block) throw new Error(`no tool_result for ${id}`);
  return JSON.stringify(block.content);
}

it("waits for subagent completion and returns result", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "test-blocking", [
      { prompt: "Do a task and report back" },
    ]);
    yieldResult(
      await h.streamWithText("Do a task"),
      "yield-1",
      "Found the answer: 42",
    );
    const parentFollowup = await h.streamWithText("Found the answer: 42");
    expect(toolResultText(parentFollowup, "test-blocking")).toContain(
      "Found the answer: 42",
    );
  }));

it("yield_to_parent submits tool result back to subagent thread", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "spawn-1", [{ prompt: "Do the task" }]);
    yieldResult(
      await h.streamWithText("Do the task"),
      "yield-1",
      "Task result: success",
    );
    const child = childThread(h, thread);
    const yielded = await pollUntil(() => {
      if (!child.yielded) throw new Error("not yielded yet");
      return child.yielded;
    });
    expect(yielded.value.result).toBe("Task result: success");
  }));

it("uses fast model for subagents when agentType is 'fast-edit'", () =>
  withHarness(
    { agents: builtinAgents, options: { maxConcurrentSubagents: 1 } },
    async (h) => {
      Object.assign(h.host.profile, {
        thinking: { enabled: true, budgetTokens: 1024 },
      });
      const { thread } = await h.createRoot();
      void h.send(thread, "Use spawn_subagents with fast agent type.");
      const parent = await h.nextStream();
      expect(parent.params.thinking).toEqual({
        type: "enabled",
        budget_tokens: 1024,
      });
      spawn(parent, "test-fast", [
        { prompt: "Process this element quickly", agentType: "fast-edit" },
      ]);
      const sub = await h.streamWithText("Process this element quickly");
      expect(sub.params.model).toBe(h.host.profile.fastModel);
      expect(sub.params.thinking).toBeUndefined();
    },
  ));

it("uses thinking model for subagents when agentType is 'think'", () =>
  withHarness(
    { agents: builtinAgents, options: { maxConcurrentSubagents: 1 } },
    async (h) => {
      Object.assign(h.host.profile, { thinkingModel: "mock-thinking" });
      const { thread } = await h.createRoot();
      void h.send(thread, "Use spawn_subagents with think agent.");
      const parent = await h.nextStream();
      expect(parent.params.model).toBe(h.host.profile.model);
      spawn(parent, "test-think", [
        { prompt: "Reason carefully about this", agentType: "think" },
      ]);
      const sub = await h.streamWithText("Reason carefully about this");
      expect(sub.params.model).toBe("mock-thinking");
      expect(sub.params.thinking).toBeDefined();
    },
  ));

const codeReview: AgentsMap = {
  "code-review": {
    name: "code-review",
    description: "Reviews code changes for correctness and style",
    systemPrompt:
      "You are a code review agent.\n\n<system_reminder>\nAlways check for proper error handling and type safety.\n</system_reminder>",
    systemReminder: "Always check for proper error handling and type safety.",
    fastModel: true,
    thinkingModel: undefined,
    effort: undefined,
    tier: "leaf",
  },
};

it("discovers custom agent, uses its system prompt/reminder, and respects fastModel", () =>
  withHarness(
    { agents: codeReview, files: { "/project/poem.txt": "a poem" } },
    async (h) => {
      Object.assign(h.host.profile, {
        thinking: { enabled: true, budgetTokens: 1024 },
      });
      const { thread } = await h.createRoot();
      void h.send(thread, "Review my code changes.");
      const parent = await h.nextStream();
      const spawnTool = parent.params.tools?.find(
        (t) => "name" in t && t.name === "spawn_subagents",
      );
      expect(JSON.stringify(spawnTool)).toContain('"code-review"');
      expect(JSON.stringify(spawnTool)).toContain(
        "Reviews code changes for correctness and style",
      );
      spawn(parent, "spawn-review", [
        {
          prompt: "Review the changes in src/main.ts",
          agentType: "code-review",
        },
      ]);
      const sub = await h.streamWithText("Review the changes");
      expect(sub.systemPrompt).toContain("You are a code review agent");
      expect(sub.systemPrompt).toContain(
        "Always check for proper error handling and type safety",
      );
      expect(sub.params.model).toBe(h.host.profile.fastModel);
      expect(sub.params.thinking).toBeUndefined();
      sub.respond({
        stopReason: "tool_use",
        text: "Let me check the file.",
        toolRequests: [
          {
            status: "ok",
            value: {
              id: "get-file-1" as ToolRequestId,
              toolName: "get_files" as ToolName,
              input: { files: [{ filePath: "poem.txt" }] },
            },
          },
        ],
      });
      const autoRespond = await h.streamWithText("get-file-1");
      const reminder = JSON.stringify(autoRespond.messages.at(-1));
      expect(reminder).toContain(
        "Always check for proper error handling and type safety",
      );
      expect(reminder).toContain("yield_to_parent");
      yieldResult(autoRespond, "yield-review", "Code looks good");
      await h.streamWithText("Code looks good");
    },
  ));

it("built-in explore agent is discoverable in tool spec", () =>
  withHarness({ agents: builtinAgents }, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Hello");
    const stream = await h.nextStream();
    const spawnTool = stream.params.tools?.find(
      (t) => "name" in t && t.name === "spawn_subagents",
    ) as
      | {
          input_schema: {
            properties: {
              agents: {
                items: { properties: { agentType: { enum: string[] } } };
              };
            };
          };
        }
      | undefined;
    const agentTypes =
      spawnTool?.input_schema.properties.agents.items.properties.agentType.enum;
    expect(agentTypes).toContain("explore");
    expect(agentTypes).not.toContain("plan");
  }));

it("spawn stays pending when the child is aborted, and resolves when it later yields", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "spawn-1", [{ prompt: "Do the task" }]);
    const childStream = await h.streamWithText("Do the task");
    const child = childThread(h, thread);
    await h.session.abortThread(child.id);
    expect(childStream.aborted).toBe(true);
    expect(thread.lastResult()).toBeUndefined();

    void h.send(child, "Continue the task");
    yieldResult(
      await h.streamWithText("Continue the task"),
      "yield-1",
      "The answer is 42",
    );
    const parentResume = await h.streamWithText("The answer is 42");
    expect(toolResultText(parentResume, "spawn-1")).toContain(
      "The answer is 42",
    );
  }));

it("aborting the parent aborts the spawn", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "spawn-1", [{ prompt: "Long running task" }]);
    const childStream = await h.streamWithText("Long running task");
    await h.session.abortThread(thread.id);
    await pollUntil(() => {
      if (!childStream.aborted) throw new Error("child not aborted");
    });
    void h.send(thread, "What happened?");
    const next = await h.streamWithText("What happened?");
    expect(toolResultText(next, "spawn-1")).toContain(
      "Sub-agent execution was aborted",
    );
  }));

it("a subagent's bash approval surfaces at the session level for the child", () =>
  withHarness(
    {
      sandbox: { config: { requireApprovalPatterns: ["^cat "] } },
      shell: { "cat .secret": { stdout: "s3cret" } },
    },
    async (h) => {
      const { thread } = await h.createRoot();
      void h.send(thread, "Spawn a subagent.");
      spawn(await h.nextStream(), "spawn-1", [
        { prompt: "Read the .secret file" },
      ]);
      const childStream = await h.streamWithText("Read the .secret file");
      const child = childThread(h, thread);
      childStream.streamToolUse(
        "child-bash" as ToolRequestId,
        "bash_command" as ToolName,
        { description: "test", command: "cat .secret" },
      );
      childStream.finishResponse("tool_use");
      const approvalId = await pollUntil(() => {
        const [entry] = h.session.getPendingApprovals(child.id).keys();
        if (!entry) throw new Error("no pending approval");
        return entry;
      });
      expect(h.shell.calls).toEqual([]);
      h.session.approve(child.id, approvalId);
      const childNext = await h.streamWithText("s3cret");
      expect(toolResultText(childNext, "child-bash")).toContain("s3cret");
    },
  ));

it("explore agentType uses the explore system prompt", () =>
  withHarness({ agents: builtinAgents }, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Find X.");
    spawn(await h.nextStream(), "spawn-1", [
      { prompt: "Find where X is defined", agentType: "explore" },
    ]);
    const sub = await h.streamWithText("Find where X is defined");
    expect(sub.systemPrompt).toContain(
      "specialized in searching and understanding codebases",
    );
  }));

it("an errored subagent keeps its slot until it recovers and yields", () =>
  withHarness({ options: { maxConcurrentSubagents: 1 } }, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Process 2 tasks.");
    spawn(await h.nextStream(), "spawn-1", [
      { prompt: "error_task" },
      { prompt: "success_task" },
    ]);
    const first = await h.streamWithText("error_task");
    const child = childThread(h, thread);
    first.respondWithError(new Error("Simulated subagent error"));
    await pollUntil(() => {
      if (child.lastResult()?.type !== "failed") throw new Error("not failed");
    });

    void h.send(child, "retry error_task");
    const retry = await h.streamWithText("retry error_task");
    // The failed child has been re-driven through a full submission and a new
    // request, so any slot release on failure would have spawned the next
    // child by now.
    const children = h.session
      .listThreads()
      .filter((t) => t.parentThreadId === thread.id);
    expect(children).toHaveLength(1);
    expect(
      h.mockClient.streams.some((s) =>
        JSON.stringify(s.messages).includes("success_task"),
      ),
    ).toBe(false);
    yieldResult(retry, "yield-retry", "Recovered successfully");
    yieldResult(
      await h.streamWithText("success_task"),
      "yield-success",
      "Successfully processed",
    );
    const parent = await h.streamWithText("Recovered successfully");
    const result = toolResultText(parent, "spawn-1");
    expect(result).toContain("Successful: 2");
    expect(result).toContain("Failed: 0");
  }));

it("bypassing the root's sandbox auto-approves a subagent's pending approval", () =>
  withHarness(
    {
      sandbox: { config: { requireApprovalPatterns: ["^cat "] } },
      shell: { "cat .secret": { stdout: "s3cret" } },
    },
    async (h) => {
      const { id, thread } = await h.createRoot();
      void h.send(thread, "Spawn a subagent.");
      spawn(await h.nextStream(), "spawn-1", [
        { prompt: "Read the .secret file" },
      ]);
      const childStream = await h.streamWithText("Read the .secret file");
      const child = childThread(h, thread);
      childStream.streamToolUse(
        "child-bash" as ToolRequestId,
        "bash_command" as ToolName,
        { description: "test", command: "cat .secret" },
      );
      childStream.finishResponse("tool_use");
      await pollUntil(() => {
        if (h.session.getPendingApprovals(child.id).size === 0)
          throw new Error("no pending approval");
      });
      h.session.toggleSandboxBypass(id);
      const childNext = await h.streamWithText("s3cret");
      expect(toolResultText(childNext, "child-bash")).toContain("s3cret");
      expect(h.session.getPendingApprovals(child.id).size).toBe(0);
    },
  ));
it("rolls subagent spend into the parent's subtree total, also after deletion", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    const model = h.host.profile.model;
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "spawn-1", [{ prompt: "Do the task" }]);
    (await h.streamWithText("Do the task")).respond({
      stopReason: "tool_use",
      text: "Done.",
      toolRequests: [
        {
          status: "ok",
          value: {
            id: "yield-1" as ToolRequestId,
            toolName: "yield_to_parent" as ToolName,
            input: { result: "ok" },
          },
        },
      ],
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    const child = childThread(h, thread);
    await pollUntil(() => {
      if (!child.yielded) throw new Error("not yielded yet");
    });
    const ownInput = thread.spend.byModel[model]?.inputTokens ?? 0;
    const total = h.session.getSubtreeSpend(thread.id);
    expect(total.byModel[model]?.inputTokens).toBe(ownInput + 100);
    h.session.deleteThread(child.id);
    expect(h.session.getSubtreeSpend(thread.id)).toEqual(total);
  }));

it("includes own and subtree spend in protocol thread state", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "spawn-1", [{ prompt: "Do the task" }]);
    const stream = await h.streamWithText("Do the task");
    const child = childThread(h, thread);
    const before = threadState(thread, undefined, h.session).spend;
    expect(before.total.usage).toEqual(before.own.usage);
    stream.respond({
      stopReason: "tool_use",
      text: "Done.",
      toolRequests: [
        {
          status: "ok",
          value: {
            id: "yield-1" as ToolRequestId,
            toolName: "yield_to_parent" as ToolName,
            input: { result: "ok" },
          },
        },
      ],
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    await pollUntil(() => {
      if (!child.yielded) throw new Error("not yielded yet");
    });
    const after = threadState(thread, undefined, h.session).spend;
    expect(after.total.usage.inputTokens).toBe(
      after.own.usage.inputTokens + 100,
    );
    expect(after.total.usage.outputTokens).toBe(
      after.own.usage.outputTokens + 50,
    );
  }));

it("prices spend with host pricing overrides", () =>
  withHarness({}, async (h) => {
    h.host.pricing = {
      "claude-3-5-sonnet": { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
    };
    const { thread } = await h.createRoot();
    void h.send(thread, "Hi");
    (await h.nextStream()).respond({
      stopReason: "end_turn",
      text: "Hello.",
      toolRequests: [],
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    await pollUntil(() => {
      if (thread.state.type !== "idle") throw new Error("not idle");
    });
    const { own } = threadState(thread, undefined, h.session).spend;
    expect(own.usd).toBeGreaterThan(0);
    expect(own.unpricedTokens).toBe(0);
  }));

it("notifies ancestors only when a descendant's spend changes", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "spawn-1", [{ prompt: "Do the task" }]);
    const stream = await h.streamWithText("Do the task");
    const child = childThread(h, thread);
    const rootChanges: string[] = [];
    h.session.on("changed", (id) => {
      if (id === thread.id) rootChanges.push(id);
    });
    stream.streamText("partial");
    await pollUntil(() => {
      if (child.state.type !== "running") throw new Error("not running");
    });
    expect(rootChanges).toEqual([]);
    yieldResult(stream, "yield-1", "ok");
    await pollUntil(() => {
      if (!child.yielded) throw new Error("not yielded yet");
    });
    expect(rootChanges.length).toBeGreaterThan(0);
  }));

it("keeps a grandchild's spend in the root total when the middle thread is deleted", () =>
  withHarness({}, async (h) => {
    const { thread } = await h.createRoot();
    const model = h.host.profile.model;
    void h.send(thread, "Spawn a subagent.");
    spawn(await h.nextStream(), "spawn-1", [{ prompt: "Spawn nested" }]);
    spawn(await h.streamWithText("Spawn nested"), "spawn-2", [
      { prompt: "Nested task" },
    ]);
    const middle = childThread(h, thread);
    (await h.streamWithText("Nested task")).respond({
      stopReason: "tool_use",
      text: "Done.",
      toolRequests: [
        {
          status: "ok",
          value: {
            id: "yield-2" as ToolRequestId,
            toolName: "yield_to_parent" as ToolName,
            input: { result: "ok" },
          },
        },
      ],
      usage: { inputTokens: 1000, outputTokens: 10 },
    });
    const grandchild = childThread(h, middle);
    await pollUntil(() => {
      if (!grandchild.yielded) throw new Error("not yielded yet");
    });
    const total = h.session.getSubtreeSpend(thread.id);
    expect(total.byModel[model]?.inputTokens).toBeGreaterThanOrEqual(1000);
    h.session.deleteThread(middle.id);
    expect(h.session.getSubtreeSpend(thread.id)).toEqual(total);
  }));
