import {
  createPublicClient,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";

const factoryAbi = parseAbi(["function accountToUser(address account) view returns (address)"]);

const borrowed = parseAbiItem(
  "event Borrowed(address indexed creditor, uint256 borrowAmount, uint256 marginAmount, bool marginToPerp)",
);
const marginDeposited = parseAbiItem("event HlCoreMarginDeposited(uint256 amount, bool toPerp)");

/** The two Account events that leave USDC in Core spot, decoded. Amounts are EVM USDC units (6 decimals). */
export type AccountLog = {
  address: Address;
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
} & (
  | { event: "Borrowed"; marginAmount: bigint; marginToPerp: boolean }
  | { event: "HlCoreMarginDeposited"; amount: bigint; toPerp: boolean }
);

export interface LogSource {
  latestBlock(): Promise<number>;
  /** Account events in `[from, to]` from any emitter; callers must verify the emitter is an Account. */
  accountLogs(from: number, to: number): Promise<AccountLog[]>;
}

export interface AccountRegistry {
  /** Current owner per `AccountFactory.accountToUser`, or null if `account` isn't a protocol Account. */
  ownerOf(account: Address): Promise<Address | null>;
  isAccount(address: Address): Promise<boolean>;
  /** Optional: resolve many addresses in one RPC call so later `isAccount` calls hit the cache. */
  prefetch?(addresses: Address[]): Promise<void>;
}

// Canonical Multicall3, deployed on HyperEVM mainnet and testnet.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

export function createEvmClient(rpcUrl: string) {
  return createPublicClient({ transport: http(rpcUrl, { timeout: 10_000, retryCount: 2 }) });
}
type EvmClient = ReturnType<typeof createEvmClient>;

export class EvmAccounts implements AccountRegistry {
  private known = new Map<string, boolean>();

  constructor(
    private readonly client: EvmClient,
    private readonly factory: Address,
  ) {}

  async ownerOf(account: Address): Promise<Address | null> {
    const owner = await this.client.readContract({
      address: this.factory,
      abi: factoryAbi,
      functionName: "accountToUser",
      args: [account],
    });
    return owner === zeroAddress ? null : getAddress(owner);
  }

  /** One Multicall3 call for every address not yet known to be an Account. Best-effort: failures fall back to `isAccount`. */
  async prefetch(addresses: Address[]): Promise<void> {
    const unknown = [...new Set(addresses.map((a) => a.toLowerCase() as Address))].filter((a) => !this.known.has(a));
    if (unknown.length === 0) return;
    try {
      const results = await this.client.multicall({
        multicallAddress: MULTICALL3,
        allowFailure: true,
        contracts: unknown.map((account) => ({
          address: this.factory,
          abi: factoryAbi,
          functionName: "accountToUser",
          args: [account],
        })),
      });
      results.forEach((r, i) => {
        if (r.status === "success" && r.result !== zeroAddress) this.known.set(unknown[i]!, true);
      });
    } catch {
      // Ignore: isAccount will query individually.
    }
  }

  /** Cached: an address's Account-ness never changes once the factory has registered it. */
  async isAccount(address: Address): Promise<boolean> {
    const key = address.toLowerCase();
    const cached = this.known.get(key);
    if (cached !== undefined) return cached;
    const result = (await this.ownerOf(address)) !== null;
    // Only cache a positive answer for good; a negative one could predate registration.
    if (result) this.known.set(key, true);
    return result;
  }
}

export class EvmLogSource implements LogSource {
  constructor(private readonly client: EvmClient) {}

  async latestBlock(): Promise<number> {
    return Number(await this.client.getBlockNumber());
  }

  async accountLogs(from: number, to: number): Promise<AccountLog[]> {
    const logs = await this.client.getLogs({
      events: [borrowed, marginDeposited],
      fromBlock: BigInt(from),
      toBlock: BigInt(to),
    });
    const out: AccountLog[] = [];
    for (const l of logs) {
      if (l.removed || l.transactionHash === null || l.logIndex === null || l.blockNumber === null) continue;
      const base = {
        address: getAddress(l.address),
        txHash: l.transactionHash,
        logIndex: l.logIndex,
        blockNumber: Number(l.blockNumber),
      };
      if (l.eventName === "Borrowed") {
        out.push({ ...base, event: "Borrowed", marginAmount: l.args.marginAmount!, marginToPerp: l.args.marginToPerp! });
      } else {
        out.push({ ...base, event: "HlCoreMarginDeposited", amount: l.args.amount!, toPerp: l.args.toPerp! });
      }
    }
    return out;
  }
}
