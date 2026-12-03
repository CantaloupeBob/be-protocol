import { HttpTransport, InfoClient, SubscriptionClient, WebSocketTransport } from "@nktkas/hyperliquid";

/** The SDK clients shared by the whole process. */
export function createHyperliquidClients(isTestnet: boolean) {
  const http = new HttpTransport({ isTestnet });
  const ws = new WebSocketTransport({ isTestnet });
  return {
    http,
    ws,
    info: new InfoClient({ transport: http }),
    subscriptions: new SubscriptionClient({ transport: ws }),
  };
}

export type HyperliquidClients = ReturnType<typeof createHyperliquidClients>;
