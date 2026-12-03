/** A trigger as the engine sees it: just what matching needs. */
export type EngineCondition =
  | { type: "price"; level: number; direction: "above" | "below" }
  | { type: "price_move"; moveBps: number; windowMs: number; direction: "up" | "down" };

export interface EngineTrigger {
  id: string;
  version: number;
  asset: string;
  condition: EngineCondition;
}

export interface Fired {
  id: string;
  version: number;
}
