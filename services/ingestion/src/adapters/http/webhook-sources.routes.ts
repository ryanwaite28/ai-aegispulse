// Internal webhook-source actions (§6.2: POST /internal/v1/{action}). Transport only: authenticate → validate shape
// (zod, mirroring ingestion.internal.yaml; additionalProperties:false) → one service call → §8.2 envelope.
import type { JwtVerifier } from "@aegispulse/ts-platform/auth";
import type { HttpServer } from "@aegispulse/ts-platform/http";
import { z } from "zod";
import { authorizer, idemKey, page, parse, success, trust, uuid } from "./route-helpers.js";
import type { WebhookSourceService } from "../../service/webhook-source.service.js";

// uniqueItems (contract): exact duplicates are refused (422); the domain still folds case and sorts.
const hosts = z
  .array(z.string().min(1).max(253))
  .max(50)
  .refine((v) => new Set(v).size === v.length, { message: "must be unique" });

export const schemas = {
  createWebhookSource: z
    .object({
      sourceKey: z.string().regex(/^[a-z0-9-]{3,60}$/),
      displayName: z.string().min(1).max(200),
      trustLevel: trust.optional(),
      payloadProfile: z.literal("AEGIS_MARKET_EVENT_V1").optional(),
      allowedAttachmentHosts: hosts.optional(),
    })
    .strict(),
  listWebhookSources: z
    .object({
      ...page,
    })
    .strict(),
  updateWebhookSource: z
    .object({
      sourceId: uuid,
      displayName: z.string().min(1).max(200).optional(),
      status: z.enum(["ACTIVE", "DISABLED"]).optional(),
      trustLevel: trust.optional(),
      allowedAttachmentHosts: hosts.optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length >= 2, { message: "at least one field to change is required" }),
  rotateWebhookSecret: z.object({ sourceId: uuid }).strict(),
  deleteWebhookSource: z.object({ sourceId: uuid }).strict(),
};

export function registerWebhookSourceRoutes(
  app: HttpServer,
  verifier: JwtVerifier,
  sources: WebhookSourceService,
): void {
  const auth = authorizer(verifier);

  app.post("/internal/v1/createWebhookSource", async (req, reply) => {
    const principal = await auth(req.headers, "createWebhookSource");
    const created = await sources.create(principal, idemKey(req.headers), parse(schemas.createWebhookSource, req.body));
    return reply.status(201).send(success(created));
  });
  app.post("/internal/v1/listWebhookSources", async (req) => {
    const principal = await auth(req.headers, "listWebhookSources");
    const page = await sources.list(principal, parse(schemas.listWebhookSources, req.body ?? {}));
    return success(page.items, page.nextCursor);
  });
  app.post("/internal/v1/updateWebhookSource", async (req) => {
    const principal = await auth(req.headers, "updateWebhookSource");
    return success(await sources.update(principal, idemKey(req.headers), parse(schemas.updateWebhookSource, req.body)));
  });
  app.post("/internal/v1/rotateWebhookSecret", async (req) => {
    const principal = await auth(req.headers, "rotateWebhookSecret");
    const { sourceId } = parse(schemas.rotateWebhookSecret, req.body);
    return success(await sources.rotate(principal, idemKey(req.headers), sourceId));
  });
  app.post("/internal/v1/deleteWebhookSource", async (req) => {
    const principal = await auth(req.headers, "deleteWebhookSource");
    await sources.remove(principal, parse(schemas.deleteWebhookSource, req.body).sourceId);
    return success({});
  });
}
