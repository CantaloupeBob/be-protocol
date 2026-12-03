import "dotenv/config";
import { getAddress, isAddress } from "viem";
import { z } from "zod";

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
  healthPort: env.HEALTH_PORT,
  logLevel: env.LOG_LEVEL,
} as const;
