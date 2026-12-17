import { expect, it } from "vitest";
import type {
  ContentBlockIdx,
  DisplayBufferText,
  MessageIdx,
} from "./chat-types.ts";
import { type Harness, withHarness } from "./test/harness.ts";
import { created } from "./test-helpers.ts";
import type { Thread } from "./thread.ts";
import type { ToolName, ToolRequestId } from "./tool-types.ts";

async function exchange(
  h: Harness,
  thread: Thread,
  msg: string,
  reply: string,
) {
  const done = h.send(thread, msg);
  const stream = await h.nextStream();
  stream.respond({ stopReason: "end_turn", text: reply, toolRequests: [] });
  await done;
  return stream;
}

/** Cache breakpoints move between requests; compare the content alone. */
function stripCacheControl(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value), (key, v) =>
    key === "cache_control" ? undefined : v,
  );
}

const files = { "/project/poem.txt": "moonlight\nover the sea\n" };

it("a derived fork's first request extends the source's native prefix", () =>
  withHarness({}, async (h) => {
    const { id, thread } = await h.createRoot();
    await exchange(h, thread, "first", "one");
    const second = await exchange(h, thread, "second", "two");
    const anchor = {
      messageIdx: 1 as MessageIdx,
      contentIdx: 0 as ContentBlockIdx,
      selectionText: "SELECTED-PASSAGE" as DisplayBufferText,
    };
    const forkId = await created(h.session.deriveThread(id, "fork", anchor));
    expect(h.session.getOrigin(forkId)).toEqual({
      type: "derived",
      kind: "fork",
      sourceThreadId: id,
      anchor,
    });
    void h.send(h.thread(forkId), "follow-up");
    const stream = await h.nextStream();
    const sent = stripCacheControl(stream.params.messages) as unknown[];
    expect(sent.slice(0, 2)).toEqual(
      stripCacheControl(second.params.messages.slice(0, 2)),
    );
    expect(JSON.stringify(sent)).not.toContain("second");
    expect(JSON.stringify(sent)).not.toContain("SELECTED-PASSAGE");
    expect(JSON.stringify(sent.at(-1))).toContain("follow-up");
  }));

it("a message anchor derives from that message without a selection", () =>
  withHarness({}, async (h) => {
    const { id, thread } = await h.createRoot();
    await exchange(h, thread, "first", "one");
    await exchange(h, thread, "second", "two");
    const anchor = { messageIdx: 1 as MessageIdx };
    const forkId = await created(h.session.deriveThread(id, "fork", anchor));
    expect(h.session.getOrigin(forkId)).toEqual({
      type: "derived",
      kind: "fork",
      sourceThreadId: id,
      anchor,
    });
    void h.send(h.thread(forkId), "follow-up");
    const forkSent = JSON.stringify((await h.nextStream()).params.messages);
    expect(forkSent).toContain("one");
    expect(forkSent).not.toContain("second");

    const reflectId = await created(
      h.session.deriveThread(id, "reflect", anchor),
    );
    void h.send(h.thread(reflectId), "why?");
    const reflectSent = JSON.stringify((await h.nextStream()).params.messages);
    expect(reflectSent).toContain("one");
    expect(reflectSent).not.toContain("two");
    expect(reflectSent).not.toContain("The user selected");
  }));
it("a fork anchored on a tool_use message keeps its tool_result", () =>
  withHarness({ files }, async (h) => {
    const { id, thread } = await h.createRoot();
    const done = h.send(thread, "Read poem.txt");
    (await h.nextStream()).respond({
      stopReason: "tool_use",
      text: "Reading",
      toolRequests: [
        {
          status: "ok",
          value: {
            id: "get-file-1" as ToolRequestId,
            toolName: "get_files" as ToolName,
            input: { files: [{ filePath: "./poem.txt" }] },
          },
        },
      ],
    });
    (await h.nextStream()).respond({
      stopReason: "end_turn",
      text: "Done reading.",
      toolRequests: [],
    });
    await done;
    const toolUseMessage = thread
      .getProviderMessages()
      .findIndex((m) => m.content.some((c) => c.type === "tool_use"));
    const forkId = await created(
      h.session.deriveThread(id, "fork", {
        messageIdx: toolUseMessage as MessageIdx,
        contentIdx: 0 as ContentBlockIdx,
        selectionText: "Reading" as DisplayBufferText,
      }),
    );
    const blocks = h
      .thread(forkId)
      .getProviderMessages()
      .flatMap((m) => m.content);
    expect(blocks.some((c) => c.type === "tool_use")).toBe(true);
    expect(blocks.some((c) => c.type === "tool_result")).toBe(true);
    expect(
      blocks.some((c) => c.type === "text" && c.text === "Done reading."),
    ).toBe(false);
  }));

it("a derived reflect is a fresh thread seeded with the transcript", () =>
  withHarness({}, async (h) => {
    const { id, thread } = await h.createRoot();
    await exchange(h, thread, "first", "one");
    const history = thread.getProviderMessages();
    const reflectId = await created(h.session.deriveThread(id, "reflect"));
    const anchor = { messageIdx: (history.length - 1) as MessageIdx };
    expect(h.session.getOrigin(reflectId)).toMatchObject({
      kind: "reflect",
      anchor,
    });
    const reflect = h.thread(reflectId);
    expect(reflect.threadType).toBe("reflect");
    expect(reflect.getProviderMessages()[0].content[0].type).toBe(
      "thread_context",
    );
    const seeded = JSON.stringify(reflect.getProviderMessages());
    expect(seeded).toContain("first");
    expect(seeded).toContain("one");
  }));

it("derived threads share the source's sandbox and are deleted with it", () =>
  withHarness({}, async (h) => {
    const { id, thread } = await h.createRoot();
    await exchange(h, thread, "first", "one");
    const forkId = await created(h.session.deriveThread(id, "fork"));
    const reflectId = await created(h.session.deriveThread(id, "reflect"));
    const nestedId = await created(h.session.deriveThread(forkId, "reflect"));
    expect(h.session.listDerived(id).map((d) => d.threadId)).toEqual([
      forkId,
      reflectId,
    ]);
    expect(h.session.listDerived(id, "fork").map((d) => d.threadId)).toEqual([
      forkId,
    ]);
    const before = h.session.isSandboxBypassed(forkId);
    h.session.toggleSandboxBypass(id);
    expect(h.session.isSandboxBypassed(forkId)).toBe(!before);
    expect(h.session.isSandboxBypassed(nestedId)).toBe(!before);
    h.session.deleteThread(id);
    for (const derived of [forkId, reflectId, nestedId]) {
      expect(h.session.getThread(derived)).toBeUndefined();
    }
  }));
it("empty-thread forks have no anchor message; reflects and bad anchors throw", () =>
  withHarness({}, async (h) => {
    const { id, thread } = await h.createRoot();
    const emptyFork = await created(h.session.deriveThread(id, "fork"));
    expect(h.session.getOrigin(emptyFork)?.anchor).toEqual({
      messageIdx: undefined,
    });
    expect(() => h.session.deriveThread(id, "reflect")).toThrow(/empty thread/);
    await exchange(h, thread, "first", "one");
    expect(() =>
      h.session.deriveThread(id, "reflect", {
        messageIdx: 5 as MessageIdx,
        contentIdx: 0 as ContentBlockIdx,
        selectionText: "x" as DisplayBufferText,
      }),
    ).toThrow(/Anchor message 5 not found/);
  }));
