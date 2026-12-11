import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { MaaxEvent } from "../shared/schemas";
import { EventBus, EventBusLive, emit } from "./events";

const run = <A, E>(effect: Effect.Effect<A, E, EventBus>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(EventBusLive)));

const toast = (title: string): MaaxEvent => ({ _tag: "toast", kind: "info", title });

describe("event bus", () => {
  it("delivers an event to every listener in subscription order", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const order: string[] = [];
        bus.on((event) => order.push("first:" + event._tag));
        bus.on((event) => order.push("second:" + event._tag));
        bus.emit(toast("hello"));
        return order;
      }),
    );

    expect(seen).toEqual(["first:toast", "second:toast"]);
  });

  it("stops delivering after unsubscribe and leaves other listeners alone", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const kept: string[] = [];
        const dropped: string[] = [];
        bus.on((event) => kept.push(event._tag));
        const off = bus.on((event) => dropped.push(event._tag));
        bus.emit(toast("one"));
        off();
        // Unsubscribing twice must stay a no-op.
        off();
        bus.emit(toast("two"));
        return { kept, dropped };
      }),
    );

    expect(seen.dropped).toEqual(["toast"]);
    expect(seen.kept).toEqual(["toast", "toast"]);
  });

  it("keeps delivering to later listeners when one throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const seen = await run(
        Effect.gen(function* () {
          const bus = yield* EventBus;
          const after: string[] = [];
          bus.on(() => {
            throw new Error("listener exploded");
          });
          bus.on((event) => after.push(event._tag));
          bus.emit(toast("boom"));
          return after;
        }),
      );

      expect(seen).toEqual(["toast"]);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("emits through the effect helper", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const titles: string[] = [];
        bus.on((event) => titles.push(event._tag === "toast" ? event.title : "other"));
        yield* emit(toast("a"));
        yield* emit(toast("b"));
        return titles;
      }),
    );

    expect(seen).toEqual(["a", "b"]);
  });

  it("replays nothing to a listener registered after an emit", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        bus.emit(toast("before"));
        const late: string[] = [];
        bus.on((event) => late.push(event._tag));
        return late;
      }),
    );

    expect(seen).toEqual([]);
  });
});
