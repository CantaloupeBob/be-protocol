import type { InfoClient } from "@nktkas/hyperliquid";
import type { Address, Hex } from "viem";
import { HL_META_TTL_MS } from "../constants.js";
import type { AssetMeta, CloidStatus, HlInfo, OpenOrder, PerpState } from "./ports.js";

/** Read-only Hyperliquid queries on top of the SDK, with the universe and USDC token cached. */
export class SdkInfo implements HlInfo {
  private universe: { at: number; byName: Map<string, AssetMeta> } | null = null;
  private usdc: string | null = null;

  constructor(
    private readonly info: InfoClient,
    private readonly now: () => number = Date.now,
  ) {}

  async assetMeta(name: string): Promise<AssetMeta | undefined> {
    if (!this.universe || this.now() - this.universe.at > HL_META_TTL_MS) {
      const { universe } = await this.info.meta();
      this.universe = {
        at: this.now(),
        byName: new Map(
          universe.map((u, index) => [
            u.name,
            {
              name: u.name,
              index,
              szDecimals: u.szDecimals,
              maxLeverage: u.maxLeverage,
              isDelisted: u.isDelisted === true,
            },
          ]),
        ),
      };
    }
    return this.universe.byName.get(name);
  }

  async perpState(account: Address): Promise<PerpState> {
    const s = await this.info.clearinghouseState({ user: account });
    return {
      accountValue: Number(s.marginSummary.accountValue),
      withdrawable: Number(s.withdrawable),
      positions: s.assetPositions.map(({ position: p }) => ({
        coin: p.coin,
        szi: Number(p.szi),
        leverage: { type: p.leverage.type, value: p.leverage.value },
      })),
    };
  }

  async spotUsdcAvailable(account: Address): Promise<number> {
    const { balances } = await this.info.spotClearinghouseState({ user: account });
    const usdc = balances.find((b) => b.coin === "USDC");
    return usdc ? Math.max(0, Number(usdc.total) - Number(usdc.hold)) : 0;
  }

  async usdcToken(): Promise<string> {
    if (!this.usdc) {
      const { tokens } = await this.info.spotMeta();
      const token = tokens.find((t) => t.name === "USDC");
      if (!token) throw new Error("USDC not found in Hyperliquid spot metadata");
      this.usdc = `USDC:${token.tokenId}`;
    }
    return this.usdc;
  }

  async isAgentApproved(account: Address, agent: Address): Promise<boolean> {
    const agents = await this.info.extraAgents({ user: account });
    return agents.some(
      (a) =>
        a.address.toLowerCase() === agent.toLowerCase() &&
        (a.validUntil === null || a.validUntil > this.now()),
    );
  }

  async orderStatusByCloid(account: Address, cloid: Hex): Promise<CloidStatus> {
    const res = await this.info.orderStatus({ user: account, oid: cloid });
    return res.status === "unknownOid" ? { found: false } : { found: true, status: res.order.status };
  }

  async midPrice(asset: string): Promise<number> {
    const mids = await this.info.allMids();
    const mid = Number(mids[asset]);
    if (!(mid > 0)) throw new Error(`No mid price for ${asset}`);
    return mid;
  }

  async openOrders(account: Address): Promise<OpenOrder[]> {
    // frontendOpenOrders includes resting trigger orders (TP/SL); see HlInfo.openOrders.
    const orders = await this.info.frontendOpenOrders({ user: account });
    return orders.map((o) => ({ coin: o.coin, oid: o.oid }));
  }
}
