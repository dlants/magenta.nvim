import type { ThreadId, ToolName, ToolRequestId } from "@magenta/server";
import { expect, it } from "vitest";
import { MAGENTA_REFLECT_NAMESPACE } from "../nvim/buffer.ts";
import { getCurrentWindow } from "../nvim/nvim.ts";
import type { Row0Indexed } from "../nvim/window.ts";
import type { NvimDriver as Driver } from "../test/driver.ts";
import { serverThread } from "../test/left-thread.ts";
import { withDriver } from "../test/preamble.ts";
import { pollUntil } from "../utils/async.ts";

/** The cloned history without the seam notice the fork opens with. */
function forkedMessages(driver: Driver, id: ThreadId) {
  return serverThread(driver.magenta.chat.getThread(id))
    .getProviderMessages()
    .filter(
      (m) =>
        m.content.length > 0 &&
        !m.content.every((c) => c.type === "fork_notification"),
    );
}

async function visualOn(driver: Driver, text: string, keys: string) {
  const { displayWindow } = driver.getVisibleState();
  const lines = await driver.getDisplayBuffer().getLines({
    start: 0 as Row0Indexed,
    end: -1 as Row0Indexed,
  });
  const row = lines.findIndex((l: string) => l.includes(text));
  if (row === -1) throw new Error(`${text} not in display buffer`);
  const col = Buffer.from(lines[row]).indexOf(text);
  await driver.nvim.call("nvim_set_current_win", [displayWindow.id]);
  await driver.nvim.call("nvim_win_set_cursor", [
    displayWindow.id,
    [row + 1, col],
  ]);
  await driver.nvim.call("nvim_command", [`normal ${keys}`]);
}

async function awaitRightThread(driver: Driver): Promise<ThreadId> {
  await pollUntil(() => {
    if (driver.magenta.chat.rightThreadId === undefined) {
      throw new Error("no derived thread shown");
    }
  });
  const id = driver.magenta.chat.rightThreadId;
  if (id === undefined) throw new Error("no derived thread shown");
  return id;
}

async function rightInputLines(driver: Driver, id: ThreadId) {
  const buffers = driver.magenta.bufferManager.getThreadBuffers(id);
  if (!buffers) throw new Error(`no buffers registered for thread ${id}`);
  return buffers.inputBuffer.getLines({
    start: 0 as Row0Indexed,
    end: -1 as Row0Indexed,
  });
}

async function twoTurns(driver: Driver) {
  await driver.showSidebar();
  await driver.inputMagentaText("What is the capital of France?");
  await driver.send();
  (await driver.mockAnthropic.awaitPendingStream()).respond({
    stopReason: "end_turn",
    text: "The capital of France is Paris.",
    toolRequests: [],
  });
  await driver.inputMagentaText("What about Germany?");
  await driver.send();
  (await driver.mockAnthropic.awaitPendingStream()).respond({
    stopReason: "end_turn",
    text: "The capital of Germany is Berlin.",
    toolRequests: [],
  });
  await driver.assertDisplayBufferContains("Berlin.");
  await driver.wait(200);
  return driver.magenta.chat.leftThreadId!;
}

it("visual F opens a derived fork in the right pane with the quoted selection", async () => {
  await withDriver({}, async (driver) => {
    const sourceId = await twoTurns(driver);
    const requestsBefore = driver.mockAnthropic.mockClient.streams.length;
    await visualOn(driver, "France is Paris", "vllllllllllllllF");
    const forkId = await awaitRightThread(driver);
    expect(driver.magenta.chat.leftThreadId).toBe(sourceId);
    expect(driver.magenta.chat.session.getOrigin(forkId)).toEqual({
      type: "derived",
      kind: "fork",
      sourceThreadId: sourceId,
      anchor: {
        messageIdx: 1,
        contentIdx: 0,
        selectionText: "France is Paris",
      },
    });
    // Cut after the anchored assistant message; the selection is not in it.
    const messages = forkedMessages(driver, forkId);
    expect(messages).toHaveLength(2);
    expect(JSON.stringify(messages)).not.toContain("Germany");
    expect(driver.mockAnthropic.mockClient.streams.length).toBe(requestsBefore);
    await pollUntil(async () => {
      const lines = await rightInputLines(driver, forkId);
      if (lines[0] !== "> France is Paris") {
        throw new Error(`input: ${JSON.stringify(lines)}`);
      }
    });
    await pollUntil(async () => {
      const currentWin = await getCurrentWindow(driver.nvim);
      const rightInput = driver.magenta.sidebar.getRightWindows()?.inputWindow;
      if (!rightInput || currentWin.id !== rightInput.id) {
        throw new Error("cursor not in the right input");
      }
    });
    await driver.nvim.call("nvim_command", ["stopinsert"]);
    // The source shows the fork highlight with its kind label.
    await pollUntil(async () => {
      const labels = (
        await driver.getDisplayBuffer().getExtmarks(MAGENTA_REFLECT_NAMESPACE)
      ).map((m) => m.options.virt_lines?.[0][0][0]);
      if (!labels.some((t) => t?.includes("↳ ↰ 1 fork"))) {
        throw new Error(`labels: ${JSON.stringify(labels)}`);
      }
    });
  });
});

it("normal F on an earlier message forks at that message", async () => {
  await withDriver({}, async (driver) => {
    await twoTurns(driver);
    await driver.pressOnDisplayMessage("The capital of France is Paris.", "F");
    const forkId = await awaitRightThread(driver);
    const messages = forkedMessages(driver, forkId);
    expect(messages).toHaveLength(2);
    expect(JSON.stringify(messages)).not.toContain("Germany");
    expect(await rightInputLines(driver, forkId)).toEqual([""]);
  });
});
it("normal F on the last message forks the whole thread", async () => {
  await withDriver({}, async (driver) => {
    await twoTurns(driver);
    await driver.pressOnDisplayMessage(
      "The capital of Germany is Berlin.",
      "F",
    );
    const forkId = await awaitRightThread(driver);
    expect(forkedMessages(driver, forkId)).toHaveLength(4);
    expect(await rightInputLines(driver, forkId)).toEqual([""]);
  });
});

it("visual F on an assistant message with tool_use keeps the tool_result", async () => {
  await withDriver({}, async (driver) => {
    driver.mockSandbox.setState({ status: "ready" });
    await driver.showSidebar();
    await driver.inputMagentaText("Read poem.txt");
    await driver.send();
    (await driver.mockAnthropic.awaitPendingStream()).respond({
      stopReason: "tool_use",
      text: "I'll read poem.txt for you.",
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
    (await driver.mockAnthropic.awaitPendingStream()).respond({
      stopReason: "end_turn",
      text: "Done reading the poem.",
      toolRequests: [],
    });
    await driver.assertDisplayBufferContains("Done reading the poem.");
    await driver.wait(200);
    await visualOn(driver, "read poem.txt for", "vlllF");
    const forkId = await awaitRightThread(driver);
    const messages = forkedMessages(driver, forkId);
    expect(messages[1].content.some((c) => c.type === "tool_use")).toBe(true);
    expect(
      messages
        .slice(2)
        .some((m) => m.content.some((c) => c.type === "tool_result")),
    ).toBe(true);
    expect(JSON.stringify(messages)).not.toContain("Done reading");
  });
});

it("the derived overview lists a fork and a reflection, and - pops back", async () => {
  await withDriver({}, async (driver) => {
    const sourceId = await twoTurns(driver);
    await visualOn(driver, "France is Paris", "vllllllllllllllF");
    const forkId = await awaitRightThread(driver);
    await driver.nvim.call("nvim_command", ["stopinsert"]);
    driver.magenta.dispatch({ type: "select-thread-effect", id: sourceId });
    await driver.wait(200);
    await visualOn(driver, "Germany is Berlin", "vllllllllllllllllr");
    await pollUntil(() => {
      const id = driver.magenta.chat.rightThreadId;
      if (id === undefined || id === forkId) throw new Error("no reflection");
    });
    await driver.nvim.call("nvim_command", ["stopinsert"]);
    const derived = driver.magenta.chat.session.listDerived(sourceId);
    expect(derived.map((d) => d.origin.kind).sort()).toEqual([
      "fork",
      "reflect",
    ]);
    await driver.magenta.showDerivedOverview(sourceId);
    expect(driver.magenta.chat.state).toMatchObject({
      left: sourceId,
      right: { type: "derived-overview" },
    });
    // Opening the fork shows it beside its source; `-` pops one level.
    driver.magenta.dispatch({ type: "select-thread-effect", id: forkId });
    expect(driver.magenta.chat.state).toMatchObject({
      left: sourceId,
      right: { type: "derived", threadId: forkId },
    });
    driver.magenta.dispatch({
      type: "chat-msg",
      msg: { type: "derived-navigate-up" },
    });
    expect(driver.magenta.chat.state).toMatchObject({
      left: sourceId,
      right: undefined,
    });
  });
});
it("a selection with a reflection cannot also be forked", async () => {
  await withDriver({}, async (driver) => {
    const sourceId = await twoTurns(driver);
    await visualOn(driver, "France is Paris", "vllllllllllllllr");
    await awaitRightThread(driver);
    await driver.nvim.call("nvim_command", ["stopinsert"]);
    driver.magenta.dispatch({ type: "select-thread-effect", id: sourceId });
    await driver.wait(200);
    await visualOn(driver, "France is Paris", "vllllllllllllllF");
    await driver.wait(300);
    const kinds = driver.magenta.chat.session
      .listDerived(sourceId)
      .map((d) => d.origin.kind);
    expect(kinds).toEqual(["reflect"]);
  });
});
it("dd on a fork in the derived overview deletes it and clears the source label", async () => {
  await withDriver({}, async (driver) => {
    const sourceId = await twoTurns(driver);
    await visualOn(driver, "France is Paris", "vllllllllllllllF");
    const forkId = await awaitRightThread(driver);
    await driver.nvim.call("nvim_command", ["stopinsert"]);
    await driver.magenta.showDerivedOverview(sourceId);
    const display = await pollUntil(() => {
      const right = driver.magenta.sidebar.getRightWindows();
      if (!right || right.inputWindow) throw new Error("overview not shown");
      return right.displayWindow;
    });
    await driver.nvim.call("nvim_win_set_cursor", [display.id, [3, 0]]);
    await driver.nvim.call("nvim_command", ["normal dd"]);
    await pollUntil(() => {
      if (driver.magenta.chat.session.getThread(forkId)) {
        throw new Error("still exists");
      }
    });
    await pollUntil(async () => {
      const labels = (
        await driver.getDisplayBuffer().getExtmarks(MAGENTA_REFLECT_NAMESPACE)
      ).map((m) => m.options.virt_lines?.[0][0][0]);
      if (labels.some((t) => t?.includes("fork"))) {
        throw new Error(`labels: ${JSON.stringify(labels)}`);
      }
    });
  });
});
