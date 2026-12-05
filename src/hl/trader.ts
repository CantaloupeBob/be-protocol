import { ExchangeClient, type HttpTransport } from "@nktkas/hyperliquid";
import { ApiRequestError } from "@nktkas/hyperliquid/api/exchange";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  HlRejectedError,
  type AgentTrader,
  type CancelOutcome,
  type FunderTrader,
  type OrderOutcome,
  type OrderSpec,
  type TraderFactory,
} from "./ports.js";

/** Per-order statuses of a bulk answer (`response.data.statuses`), if the error carries them. */
function bulkStatuses(response: unknown): unknown[] | undefined {
  const statuses = (response as { response?: { data?: { statuses?: unknown } } } | undefined)?.response?.data?.statuses;
  return Array.isArray(statuses) ? statuses : undefined;
}

export class SdkTrader implements AgentTrader {
  constructor(private readonly exchange: ExchangeClient) {}

  async updateLeverage(p: { asset: number; isCross: boolean; leverage: number }): Promise<void> {
    await this.exchange.updateLeverage(p);
  }

  async placeOrder(o: OrderSpec): Promise<OrderOutcome> {
    try {
      const res = await this.exchange.order({
        orders: [
          {
            a: o.asset,
            b: o.isBuy,
            p: o.price,
            s: o.size,
            r: o.reduceOnly,
            t:
              o.type.kind === "ioc"
                ? { limit: { tif: "Ioc" } }
                : { trigger: { isMarket: true, triggerPx: o.type.triggerPx, tpsl: o.type.tpsl } },
            c: o.cloid,
          },
        ],
        grouping: "na",
      });
      const status = res.response.data.statuses[0];
      if (status && typeof status === "object") {
        if ("filled" in status) {
          const { totalSz, avgPx, oid } = status.filled;
          return { kind: "filled", totalSz, avgPx, oid };
        }
        if ("resting" in status) return { kind: "resting", oid: status.resting.oid };
      }
      // Trigger orders report "waitingForTrigger": placed and live.
      if (status === "waitingForTrigger" || status === "waitingForFill") {
        return { kind: "resting", oid: 0 };
      }
      return { kind: "rejected", message: "Unrecognised order status from Hyperliquid" };
    } catch (err) {
      // The SDK throws when the exchange answers with an error; that's a refusal, not an outage.
      if (err instanceof ApiRequestError) return { kind: "rejected", message: err.message };
      throw err;
    }
  }

  sendSpotToPerp(p: { account: Hex; token: string; amount: string }): Promise<void> {
    return this.sendAsset(p, "spot", "");
  }

  sendPerpToSpot(p: { account: Hex; token: string; amount: string }): Promise<void> {
    return this.sendAsset(p, "", "spot");
  }

  /** `destination` is always the Account itself: the agent can move funds between its sub-balances, never out. */
  private async sendAsset(
    p: { account: Hex; token: string; amount: string },
    sourceDex: string,
    destinationDex: string,
  ): Promise<void> {
    try {
      await this.exchange.agentSendAsset({
        destination: p.account,
        sourceDex,
        destinationDex,
        token: p.token,
        amount: p.amount,
      });
    } catch (err) {
      if (err instanceof ApiRequestError) throw new HlRejectedError(err.message);
      throw err;
    }
  }

  async cancelOrders(orders: { asset: number; oid: number }[]): Promise<CancelOutcome> {
    if (orders.length === 0) return { cancelled: [], failed: [] };
    try {
      await this.exchange.cancel({ cancels: orders.map((o) => ({ a: o.asset, o: o.oid })) });
      return { cancelled: orders.map((o) => o.oid), failed: [] };
    } catch (err) {
      if (!(err instanceof ApiRequestError)) throw err;
      // The SDK throws if any status is an error; the answer still says which orders were cancelled.
      const statuses = bulkStatuses(err.response);
      if (statuses?.length !== orders.length) {
        return { cancelled: [], failed: orders.map((o) => ({ oid: o.oid, message: err.message })) };
      }
      const out: CancelOutcome = { cancelled: [], failed: [] };
      orders.forEach((o, i) => {
        const s = statuses[i];
        if (s === "success") out.cancelled.push(o.oid);
        else {
          const message = typeof s === "object" && s !== null && "error" in s ? String(s.error) : err.message;
          out.failed.push({ oid: o.oid, message });
        }
      });
      return out;
    }
  }
}

export class SdkFunder implements FunderTrader {
  constructor(private readonly exchange: ExchangeClient) {}

  async sendPerpUsdc(p: { destination: Hex; token: string; amount: string }): Promise<void> {
    try {
      await this.exchange.sendAsset({ destination: p.destination, sourceDex: "", destinationDex: "", token: p.token, amount: p.amount });
    } catch (err) {
      if (err instanceof ApiRequestError) throw new HlRejectedError(err.message);
      throw err;
    }
  }
}

export class SdkTraderFactory implements TraderFactory {
  constructor(private readonly transport: HttpTransport) {}

  forAgent(privateKey: Hex): AgentTrader {
    const wallet = privateKeyToAccount(privateKey);
    return new SdkTrader(new ExchangeClient({ transport: this.transport, wallet }));
  }

  forFunder(privateKey: Hex): FunderTrader {
    return new SdkFunder(new ExchangeClient({ transport: this.transport, wallet: privateKeyToAccount(privateKey) }));
  }
}
