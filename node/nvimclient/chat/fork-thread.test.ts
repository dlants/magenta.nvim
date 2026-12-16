import type { ThreadId } from "@magenta/server";
import { it } from "vitest";
import { withDriver } from "../test/preamble.ts";
import { pollUntil } from "../utils/async.ts";

it("child shows 'forked from' and <CR> navigates to parent", async () => {
  await withDriver({}, async (driver) => {
    await driver.showSidebar();
    await driver.inputMagentaText("hello");
    await driver.send();
    (await driver.mockAnthropic.awaitPendingStream()).respond({
      stopReason: "end_turn",
      text: "hi",
      toolRequests: [],
    });
    await driver.assertDisplayBufferContains("hi");
    const sourceThreadId = driver.magenta.chat.state.left!;
    const forkId = (await driver.magenta.deriveAndSwitch(
      sourceThreadId,
      "fork",
    )) as ThreadId;
    await driver.nvim.call("nvim_command", ["stopinsert"]);
    // Descend so the fork is in the left column the driver reads.
    await driver.magenta.showReflectionsOverview(forkId);
    // The fork notification rides along with the fork's first turn.
    await driver.inputMagentaText("continue");
    await driver.send();
    (await driver.mockAnthropic.awaitPendingStream()).respond({
      stopReason: "end_turn",
      text: "sure",
      toolRequests: [],
    });
    await driver.assertDisplayBufferContains("sure");
    await driver.assertDisplayBufferContains("forked from");
    await driver.pressOnDisplayMessage("forked from", "<CR>");
    await pollUntil(() => {
      if (driver.magenta.chat.state.left !== sourceThreadId) {
        throw new Error("active thread did not switch to parent");
      }
    });
  });
});
