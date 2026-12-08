// events configuration (PROJECT.md §6.9, §10.4): env only, validated once at startup.
import { z } from "zod";
import {
  amqpEnvSchema,
  authEnvSchema,
  mongoEnvSchema,
  objectStoreEnvSchema,
  platformEnvSchema,
} from "@aegispulse/ts-platform/config";

export const SERVICE = "events";
/** §5.4 port. */
export const PORT = 8083;

export const configSchema = platformEnvSchema
  .extend(amqpEnvSchema.shape)
  .extend(objectStoreEnvSchema.shape)
  .extend(mongoEnvSchema.shape)
  .extend(authEnvSchema.shape)
  .extend({
    // FR-CLS-03: Stage 2 scans
    SCANNER_URL: z.url().default("http://sensitivity-scanner:8087"),
  });
export type Config = z.output<typeof configSchema>;
