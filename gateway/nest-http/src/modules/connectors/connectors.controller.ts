// /v1/connectors* (FR-CON-01): TENANT_ADMIN. Transport only; ingestion owns the rules.
import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import type { components as CommonApi } from "@aegispulse/contracts/generated/ts/openapi/common.ts";
import type { IngestionClient, IngestionSchemas } from "../../clients/ingestion.client.js";
import { Operation } from "../../common/guards/jwt-auth.guard.js";
import { success, type Success } from "../../common/mappers/envelope.js";
import { forwardFrom, objectBody, pageQuery, uuidParam } from "../../common/mappers/forward.js";
import { INGESTION } from "../../config.js";

type H = Record<string, string | string[] | undefined>;
type Connector = IngestionSchemas["Connector"];
type CommonSchemas = CommonApi["schemas"];

@Controller("v1/connectors")
export class ConnectorsController {
  constructor(@Inject(INGESTION) private readonly ingestion: IngestionClient) {}

  @Operation("listConnectors")
  @Get()
  async list(@Headers() headers: H, @Query() query: Record<string, unknown>): Promise<Success<Connector[]>> {
    const r = await this.ingestion.call<"listConnectors", Connector[]>(
      "listConnectors",
      pageQuery(query) as CommonSchemas["PageQuery"],
      forwardFrom(headers),
    );
    return success(r.data, r.meta.nextCursor);
  }

  @Operation("createConnector")
  @Post()
  @HttpCode(201)
  async create(@Headers() headers: H, @Body() body: unknown): Promise<Success<Connector>> {
    const r = await this.ingestion.call<"createConnector", Connector>(
      "createConnector",
      objectBody(body) as IngestionSchemas["CreateConnectorInput"],
      forwardFrom(headers, { idempotency: true }),
    );
    return success(r.data);
  }

  @Operation("updateConnector")
  @Patch(":id")
  async update(@Headers() headers: H, @Param("id") id: string, @Body() body: unknown): Promise<Success<Connector>> {
    const r = await this.ingestion.call<"updateConnector", Connector>(
      "updateConnector",
      {
        ...(objectBody(body) as Omit<IngestionSchemas["UpdateConnectorInput"], "connectorId">),
        connectorId: uuidParam(id, "id"),
      },
      forwardFrom(headers, { idempotency: true }),
    );
    return success(r.data);
  }

  @Operation("runConnectorNow")
  @Post(":id/run")
  @HttpCode(200)
  async run(@Headers() headers: H, @Param("id") id: string): Promise<Success<Connector>> {
    const r = await this.ingestion.call<"runConnectorNow", Connector>(
      "runConnectorNow",
      { connectorId: uuidParam(id, "id") },
      forwardFrom(headers, { idempotency: true }), // the contract's Idempotency-Key: a malformed one is 422
    );
    return success(r.data);
  }

  @Operation("deleteConnector")
  @Delete(":id")
  async remove(@Headers() headers: H, @Param("id") id: string): Promise<Success<unknown>> {
    const r = await this.ingestion.call(
      "deleteConnector",
      { connectorId: uuidParam(id, "id") },
      forwardFrom(headers, { idempotency: true }),
    );
    return success(r.data);
  }
}
