import type { ThreadId, ThreadOrigin } from "@magenta/server";
import { describe, expect, it } from "vitest";
import {
  derivedNavigateUp,
  paneTransition,
  type SidebarState,
  selectThreadPanes,
} from "./chat.ts";

const id = (s: string) => s as ThreadId;
const root = id("root");
const r1 = id("r1");
const r2 = id("r2");
const r3 = id("r3");

const origins: Record<string, ThreadOrigin> = {
  r1: reflect(root),
  r2: reflect(r1),
  r3: reflect(r2),
  f1: { ...reflect(root), kind: "fork" },
  f2: { ...reflect(id("f1")), kind: "fork" },
};
function reflect(source: ThreadId): ThreadOrigin {
  return {
    type: "derived",
    kind: "reflect",
    sourceThreadId: source,
    anchor: {} as never,
  };
}
const getOrigin = (t: ThreadId) => origins[t];

const sel = (left: ThreadId, right?: ThreadId): SidebarState => ({
  state: "thread-selected",
  left,
  right: right ? { type: "derived", threadId: right } : undefined,
});

describe("pane transitions", () => {
  it("reflecting from the left opens the child on the right", () => {
    expect(
      paneTransition(sel(root), {
        type: "derived-created",
        parent: root,
        child: r1,
      }),
    ).toEqual(sel(root, r1));
  });

  it("reflecting from the right descends", () => {
    expect(
      paneTransition(sel(root, r1), {
        type: "derived-created",
        parent: r1,
        child: r2,
      }),
    ).toEqual(sel(r1, r2));
  });

  it("the overview from the right pane's thread descends", () => {
    expect(
      paneTransition(sel(root, r1), {
        type: "show-derived-overview",
        thread: r1,
      }),
    ).toEqual({
      state: "thread-selected",
      left: r1,
      right: { type: "derived-overview" },
    });
  });

  it("- pops one level at a time, down from depth 3", () => {
    let state: SidebarState | undefined = sel(r2, r3);
    state = derivedNavigateUp(state, getOrigin);
    expect(state).toEqual(sel(r1, r2));
    state = derivedNavigateUp(state!, getOrigin);
    expect(state).toEqual(sel(root, r1));
    state = derivedNavigateUp(state!, getOrigin);
    expect(state).toEqual(sel(root));
    expect(derivedNavigateUp(state!, getOrigin)).toBeUndefined();
  });

  it("- closes the overview", () => {
    expect(
      derivedNavigateUp(
        {
          state: "thread-selected",
          left: r1,
          right: { type: "derived-overview" },
        },
        getOrigin,
      ),
    ).toEqual(sel(r1));
  });

  it("selecting a reflect thread opens it beside its parent", () => {
    expect(selectThreadPanes(r2, getOrigin)).toEqual(sel(r1, r2));
    expect(selectThreadPanes(root, getOrigin)).toEqual(sel(root));
  });

  it("forks navigate and select exactly like reflections", () => {
    const f1 = id("f1");
    const f2 = id("f2");
    expect(selectThreadPanes(f1, getOrigin)).toEqual(sel(root, f1));
    expect(derivedNavigateUp(sel(f1, f2), getOrigin)).toEqual(sel(root, f1));
    expect(derivedNavigateUp(sel(root, f1), getOrigin)).toEqual(sel(root));
  });
  it("closing the right pane keeps the left", () => {
    expect(paneTransition(sel(root, r1), { type: "close-right-pane" })).toEqual(
      sel(root),
    );
  });
});
