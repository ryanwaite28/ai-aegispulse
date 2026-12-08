// Internal connector management actions (§6.2: POST /internal/v1/{action}; FR-CON-01). Transport only: authenticate →
// validate shape (zod, mirroring ingestion.internal.yaml; additionalProperties:false) → one service call → §8.2 envelope.
import type { JwtVerifier, Principal } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { HttpServer } from "@aegispulse/ts-platform/http";
import { getContext } from "@aegispulse/ts-platform/logging";
import { z } from "zod";
import { CONNECTOR_KINDS, MAX_INTERVAL_MINUTES, MIN_INTERVAL_MINUTES } from "../../domain/connector.js";
import { CATEGORIES } from "../../domain/market-event.js";
import type { ConnectorService } from "../../service/connectors.service.js";
import type { RunConnectorUseCase } from "../../service/orchestrators/run-connector.usecase.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const trust = z.enum(["TRUSTED", "UNTRUSTED"]);
const url = z
  .string()
  .max(2048)
  .regex(/^https:\/\//, "must be an https URL");
const schedule = z
  .object({ intervalMinutes: z.number().int().min(MIN_INTERVAL_MINUTES).max(MAX_INTERVAL_MINUTES) })
  .strict();
const mapping = z.record(z.string().min(1).max(64), z.string().min(1).max(200));

const schemas = {
  createConnector: z
    .object({
      connectorKey: z.string().regex(/^[a-z0-9-]{3,60}$/),
      kind: z.enum(CONNECTOR_KINDS),
      url,
      schedule,
      category: z.enum(CATEGORIES),
      trustLevel: trust.optional(),
      mapping: mapping.optional(),
    })
    .strict(),
  listConnectors: z
    .object({
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z
        .string()
        .max(1024)
        .regex(/^[A-Za-z0-9_-]+$/)
        .optional(),
    })
    .strict(),
  updateConnector: z
    .object({
      connectorId: uuid,
      url: url.optional(),
      schedule: schedule.optional(),
      category: z.enum(CATEGORIES).optional(),
      trustLevel: trust.optional(),
      mapping: mapping.optional(),
      status: z.enum(["ACTIVE", "DISABLED"]).optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length >= 2, { message: "at least one field to change is required" }),
  deleteConnector: z.object({ connectorId: uuid }).strict(),
  runDueConnectors: z.object({}).strict(),
  runConnectorNow: z.object({ connectorId: uuid }).strict(),
};

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  throw new DomainError("VALIDATION_ERROR", "request failed validation", {
    details: r.error.issues.map((i) => ({ field: i.path.join(".") || "body", message: i.message })),
  });
}

function success<T>(data: T, nextCursor?: string): { data: T; meta: Record<string, string> } {
  const ctx = getContext();
  return {
    data,
    meta: {
      ...(ctx.requestId === undefined ? {} : { requestId: ctx.requestId }),
      ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
  };
}

const idemKey = (headers: Record<string, unknown>): string | undefined => {
  const v = headers["idempotency-key"];
  return typeof v === "string" ? v : undefined;
};

export function registerConnectorRoutes(
  app: HttpServer,
  verifier: JwtVerifier,
  connectors: ConnectorService,
  runs: RunConnectorUseCase,
): void {
  const auth = (headers: Record<string, unknown>, action: string): Promise<Principal> =>
    verifier.authorizeInternal(
      typeof headers["authorization"] === "string" ? headers["authorization"] : undefined,
      `ingestion.${action}`,
    );

  app.post("/internal/v1/createConnector", async (req, reply) => {
    const principal = await auth(req.headers, "createConnector");
    const created = await connectors.create(principal, idemKey(req.headers), parse(schemas.createConnector, req.body));
    return reply.status(201).send(success(created));
  });
  app.post("/internal/v1/listConnectors", async (req) => {
    const principal = await auth(req.headers, "listConnectors");
    const page = await connectors.list(principal, parse(schemas.listConnectors, req.body ?? {}));
    return success(page.items, page.nextCursor);
  });
  app.post("/internal/v1/updateConnector", async (req) => {
    const principal = await auth(req.headers, "updateConnector");
    return success(await connectors.update(principal, idemKey(req.headers), parse(schemas.updateConnector, req.body)));
  });
  app.post("/internal/v1/deleteConnector", async (req) => {
    const principal = await auth(req.headers, "deleteConnector");
    await connectors.remove(principal, parse(schemas.deleteConnector, req.body).connectorId);
    return success({});
  });
  // FR-CON-04: the manual run (1/min per connector).
  app.post("/internal/v1/runConnectorNow", async (req) => {
    const principal = await auth(req.headers, "runConnectorNow");
    return success(await runs.runNow(principal, parse(schemas.runConnectorNow, req.body).connectorId));
  });
  // FR-CON-02: scheduler-trigger only (SERVICE token with act ingestion.runDueConnectors).
  app.post("/internal/v1/runDueConnectors", async (req) => {
    const principal = await auth(req.headers, "runDueConnectors");
    parse(schemas.runDueConnectors, req.body ?? {});
    return success(await runs.runDue(principal));
  });
}
