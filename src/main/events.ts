import type { MaaxEvent } from "../shared/schemas";

export type EventListener = (event: MaaxEvent) => void;

/**
 * Small synchronous bus between the services and the Electron window.
 *
 * Event delivery is a hot path and never performs I/O, so it is plain
 * synchronous code: publishers call `bus.emit` directly, and a listener that
 * throws cannot stop the listeners after it.
 */
export interface EventBus {
  readonly emit: (event: MaaxEvent) => void;
  readonly on: (listener: EventListener) => () => void;
}

export const createEventBus = (): EventBus => {
  const listeners = new Set<EventListener>();
  return {
    emit: (event: MaaxEvent) => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch (error) {
          console.error("Event listener failed", error);
        }
      }
    },
    on: (listener: EventListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};
