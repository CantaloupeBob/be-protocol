import type { Logger } from "./logger.js";

/** Everything the modules tell each other. Events are facts, not commands. */
export interface BusEvents {
  /** A new price for `asset` from the live feed. `ts` is ms. */
  "price.tick": { asset: string; px: number; ts: number };
  "feed.stale": { asset: string };
  "feed.recovered": { asset: string };
  /** A trigger's condition was met. `version` is the version the engine saw. */
  "trigger.fired": { id: string; version: number; px: number; ts: number };
  /** The executor finished with a trigger. */
  "trigger.settled": { id: string; status: "executed" | "failed"; reason?: string };
  /** New funding intents are waiting for the sweeper. */
  "funding.changed": { hlAccount: string };
}

type Handler<T> = (payload: T) => void | Promise<void>;

/**
 * Minimal typed in-process bus. A throwing or rejecting handler is logged and
 * never reaches the emitter or the other handlers.
 */
export class EventBus {
  private handlers = new Map<keyof BusEvents, Set<Handler<never>>>();

  constructor(private readonly log: Pick<Logger, "error">) {}

  on<K extends keyof BusEvents>(event: K, handler: Handler<BusEvents[K]>): () => void {
    const set = this.handlers.get(event) ?? new Set();
    set.add(handler as Handler<never>);
    this.handlers.set(event, set);
    return () => set.delete(handler as Handler<never>);
  }

  emit<K extends keyof BusEvents>(event: K, payload: BusEvents[K]): void {
    for (const handler of [...(this.handlers.get(event) ?? [])]) {
      try {
        const result = (handler as Handler<BusEvents[K]>)(payload);
        if (result instanceof Promise) {
          result.catch((err) => this.log.error({ err, event }, "event handler rejected"));
        }
      } catch (err) {
        this.log.error({ err, event }, "event handler threw");
      }
    }
  }
}
