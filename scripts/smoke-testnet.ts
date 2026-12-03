/**
 * Read-only smoke test of the Hyperliquid integration against testnet: no keys, no orders.
 *   npx tsx scripts/smoke-testnet.ts
 */
import { createHyperliquidClients } from "../src/hl/clients.js";
import { SdkInfo } from "../src/hl/info.js";
import { PriceFeed } from "../src/hl/price-feed.js";
import { EventBus } from "../src/core/event-bus.js";
import { logger } from "../src/core/logger.js";

const clients = createHyperliquidClients(true);
const info = new SdkInfo(clients.info);
const nobody = "0x000000000000000000000000000000000000dEaD";

const btc = await info.assetMeta("BTC");
console.log("BTC meta:", btc);
console.log("unknown asset:", await info.assetMeta("NOPE"));
console.log("USDC token:", await info.usdcToken());
console.log("perpState(empty account):", await info.perpState(nobody));
console.log("spotUsdcAvailable(empty account):", await info.spotUsdcAvailable(nobody));
console.log("isAgentApproved(empty account):", await info.isAgentApproved(nobody, nobody));
console.log(
  "orderStatusByCloid(unknown):",
  await info.orderStatusByCloid(nobody, "0x00000000000000000000000000000001"),
);

const bus = new EventBus(logger);
const ticks: { px: number; ts: number }[] = [];
bus.on("price.tick", (e) => {
  ticks.push({ px: e.px, ts: e.ts });
});
const feed = new PriceFeed(clients.subscriptions, bus, logger);
feed.start();
feed.acquire("BTC");
await new Promise((r) => setTimeout(r, 6_000));
console.log(`ticks in 6s: ${ticks.length}`, ticks.slice(0, 3), "status:", feed.status());
await feed.stop();
clients.ws.close();
process.exit(ticks.length > 0 ? 0 : 1);
