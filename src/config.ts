import "dotenv/config";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { EVM_LOG_CHUNK_BLOCKS, EVM_POLL_INTERVAL_MS } from "./constants.js";

const NETWORKS = {
  Mainnet: { isTestnet: false, evmRpcUrl: "https://rpc.hyperliquid.xyz/evm" },
  Testnet: { isTestnet: true, evmRpcUrl: "https://rpc.hyperliquid-testnet.xyz/evm" },
} as const;

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  MASTER_KEY: z.string().min(1),
  HL_NETWORK: z.enum(["Mainnet", "Testnet"]).default("Testnet"),
  ACCOUNT_FACTORY_ADDRESS: z
    .string()
    .refine(isAddress, "Must be an Ethereum address")
    .transform((v) => getAddress(v)),
  HYPEREVM_RPC_URL: z.url().optional(),
  /** First block to scan for Account events when no cursor is stored yet (default: start at the chain head). */
  EVM_START_BLOCK: z.coerce.number().int().nonnegative().optional(),
  /** Max block range per eth_getLogs request. Lower it if the RPC provider caps the range (Alchemy free tier: 10). */
  EVM_LOG_CHUNK_BLOCKS: z.coerce.number().int().positive().default(EVM_LOG_CHUNK_BLOCKS),
  /** Delay between polls for new Account events. HyperEVM blocks are ~1s; raise it to cut RPC calls (funding sweeps are delayed by up to this much). */
  EVM_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(EVM_POLL_INTERVAL_MS),
  /**
   * Testnet workaround for broken EVM -> Core bridging: the Account sends borrow margin to the funder EOA on the EVM
   * side, and this key (the funder's) pays the same amount out on Core, from its perp balance to the borrower's.
   */
  FUNDER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Must be a 0x-prefixed 32-byte hex key").optional(),
  HEALTH_PORT: z.coerce.number().int().positive().default(3100),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
});

const env = EnvSchema.parse(process.env);
const network = NETWORKS[env.HL_NETWORK];

export const config = {
  databaseUrl: env.DATABASE_URL,
  masterKey: env.MASTER_KEY,
  isTestnet: network.isTestnet,
  accountFactoryAddress: env.ACCOUNT_FACTORY_ADDRESS,
  evmRpcUrl: env.HYPEREVM_RPC_URL ?? network.evmRpcUrl,
  evmStartBlock: env.EVM_START_BLOCK,
  evmLogChunkBlocks: env.EVM_LOG_CHUNK_BLOCKS,
  evmPollIntervalMs: env.EVM_POLL_INTERVAL_MS,
  funderPrivateKey: env.FUNDER_PRIVATE_KEY as `0x${string}` | undefined,
  healthPort: env.HEALTH_PORT,
  logLevel: env.LOG_LEVEL,
} as const;
