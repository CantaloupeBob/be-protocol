import pino from "pino";

/**
 * Reads LOG_LEVEL straight from the environment (not config.ts) so modules that
 * only need a logger can be imported, and unit-tested, without the full config.
 */
export const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });

export type Logger = typeof logger;
