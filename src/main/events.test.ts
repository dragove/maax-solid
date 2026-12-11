import { describe, expect, it, vi } from "vitest";
import type { MaaxEvent } from "../shared/schemas";
import { createEventBus } from "./events";

const toast = (title: string): MaaxEvent => ({ _tag: "toast", kind: "info", title });

describe("event bus", () => {
  it("delivers an event to every listener in subscription order", () => {
    const bus = createEventBus();
    const order: string[] = [];
    bus.on((event) => order.push("first:" + event._tag));
    bus.on((event) => order.push("second:" + event._tag));
    bus.emit(toast("hello"));

    expect(order).toEqual(["first:toast", "second:toast"]);
  });

  it("stops delivering after unsubscribe and leaves other listeners alone", () => {
    const bus = createEventBus();
    const kept: string[] = [];
    const dropped: string[] = [];
    bus.on((event) => kept.push(event._tag));
    const off = bus.on((event) => dropped.push(event._tag));
    bus.emit(toast("one"));
    off();
    // Unsubscribing twice must stay a no-op.
    off();
    bus.emit(toast("two"));

    expect(dropped).toEqual(["toast"]);
    expect(kept).toEqual(["toast", "toast"]);
  });

  it("keeps delivering to later listeners when one throws", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const bus = createEventBus();
      const after: string[] = [];
      bus.on(() => {
        throw new Error("listener exploded");
      });
      bus.on((event) => after.push(event._tag));
      bus.emit(toast("boom"));

      expect(after).toEqual(["toast"]);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("delivers synchronously", () => {
    const bus = createEventBus();
    const titles: string[] = [];
    bus.on((event) => titles.push(event._tag === "toast" ? event.title : "other"));
    bus.emit(toast("a"));
    bus.emit(toast("b"));

    expect(titles).toEqual(["a", "b"]);
  });

  it("replays nothing to a listener registered after an emit", () => {
    const bus = createEventBus();
    bus.emit(toast("before"));
    const late: string[] = [];
    bus.on((event) => late.push(event._tag));

    expect(late).toEqual([]);
  });
});
