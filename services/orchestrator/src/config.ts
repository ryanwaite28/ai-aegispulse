// orchestrator configuration (PROJECT.md §6.9, §10.4): env only, validated once at startup.
import { z } from "zod";
import { amqpEnvSchema, authEnvSchema, platformEnvSchema } from "@aegispulse/ts-platform/config";

export const SERVICE = "orchestrator";
/** §5.4 port. */
export const PORT = 8090;

// AMQP + the orchestrator's own SERVICE credentials (svc-orchestrator, §5.7.4) + its callees.
export const configSchema = platformEnvSchema
  .extend(amqpEnvSchema.shape)
  .extend(authEnvSchema.shape)
  .extend({
    RISK_SCORING_URL: z.url().default("http://risk-scoring:8086"),
    CASES_URL: z.url().default("http://cases:8085"),
    // FR-COR-01: events.searchEventsForEntities
    EVENTS_URL: z.url(),
    // FR-NOTIF-01: the push service. Without NTFY_URL (or with the §10.4 placeholder host under .invalid) requests
    // are acknowledged and counted, and nothing is sent.
    NTFY_URL: z.url().optional(),
    NTFY_TOPIC: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .default("aegispulse-alerts-local"),
    NTFY_TOKEN: z.string().min(1).optional(),
    // Links in a push lead here (N-01, N-02).
    PUBLIC_CONSOLE_URL: z.url(),
  });
export type Config = z.output<typeof configSchema>;
