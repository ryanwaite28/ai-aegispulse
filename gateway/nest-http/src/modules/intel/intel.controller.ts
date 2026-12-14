// /v1/intel/* reads (FR-INTEL-04, FR-INTEL-05): transport only. Query values pass through as strings except `limit`;
// data-intel validates them (422), scopes the tenant and checks the contract roles. /v1/intel/eval-runs (FR-EVAL-02,
// FR-INTEL-05): platform-level evaluation history; the evaluation runner records runs through POST (PLATFORM_ADMIN).
import { Body, Controller, Get, Headers, Inject, Post, Query, Res } from "@nestjs/common";
import { DATA_INTEL } from "../../config.js";
import type { DataIntelClient, DataIntelSchemas } from "../../clients/data-intel.client.js";
import { Operation } from "../../common/guards/jwt-auth.guard.js";
import { success, type Success } from "../../common/mappers/envelope.js";
import { forwardFrom, objectBody, pageQuery } from "../../common/mappers/forward.js";

type H = Record<string, string | string[] | undefined>;
/** The only reply capability used here (status code); avoids a direct fastify dependency. */
interface StatusReply {
  status(code: number): unknown;
}
type Q = Record<string, unknown>;
type IntelQuery = DataIntelSchemas["IntelQuery"];

@Controller("v1/intel")
export class IntelController {
  constructor(@Inject(DATA_INTEL) private readonly intel: DataIntelClient) {}

  @Operation("getIntelSummary")
  @Get("summary")
  async summary(@Headers() headers: H, @Query() query: Q): Promise<Success<DataIntelSchemas["IntelSummary"]>> {
    const r = await this.intel.call<"getIntelSummary", DataIntelSchemas["IntelSummary"]>(
      "getIntelSummary",
      pageQuery(query) as IntelQuery,
      forwardFrom(headers, { tenant: true }),
    );
    return success(r.data);
  }

  @Operation("getIntelDrift")
  @Get("drift")
  async drift(@Headers() headers: H, @Query() query: Q): Promise<Success<DataIntelSchemas["DriftMetric"][]>> {
    const r = await this.intel.call<"getDrift", DataIntelSchemas["DriftMetric"][]>(
      "getDrift",
      pageQuery(query) as IntelQuery,
      forwardFrom(headers, { tenant: true }),
    );
    return success(r.data, r.meta.nextCursor);
  }

  @Operation("getIntelDisagreement")
  @Get("disagreement")
  async disagreement(
    @Headers() headers: H,
    @Query() query: Q,
  ): Promise<Success<DataIntelSchemas["SourceDisagreement"][]>> {
    const r = await this.intel.call<"getDisagreement", DataIntelSchemas["SourceDisagreement"][]>(
      "getDisagreement",
      pageQuery(query) as IntelQuery,
      forwardFrom(headers, { tenant: true }),
    );
    return success(r.data, r.meta.nextCursor);
  }

  @Operation("getIntelLatency")
  @Get("latency")
  async latency(@Headers() headers: H, @Query() query: Q): Promise<Success<DataIntelSchemas["PipelineLatency"][]>> {
    const r = await this.intel.call<"getLatency", DataIntelSchemas["PipelineLatency"][]>(
      "getLatency",
      pageQuery(query) as IntelQuery,
      forwardFrom(headers, { tenant: true }),
    );
    return success(r.data, r.meta.nextCursor);
  }

  @Operation("getIntelPrecision")
  @Get("precision")
  async precision(@Headers() headers: H, @Query() query: Q): Promise<Success<DataIntelSchemas["PrecisionRow"][]>> {
    const r = await this.intel.call<"getPrecision", DataIntelSchemas["PrecisionRow"][]>(
      "getPrecision",
      pageQuery(query) as IntelQuery,
      forwardFrom(headers, { tenant: true }),
    );
    return success(r.data);
  }

  @Operation("listEvalRuns")
  @Get("eval-runs")
  async evalRuns(@Headers() headers: H, @Query() query: Q): Promise<Success<DataIntelSchemas["EvalRun"][]>> {
    const r = await this.intel.call<"listEvalRuns", DataIntelSchemas["EvalRun"][]>(
      "listEvalRuns",
      pageQuery(query) as DataIntelSchemas["PageQuery"],
      // X-Aegis-Tenant is validated (422 when malformed) though eval runs are platform-level (Schemathesis, Phase 17).
      forwardFrom(headers, { tenant: true }),
    );
    return success(r.data, r.meta.nextCursor);
  }

  /** 201 for a new run, 200 with the stored run when (runKey, component) was already recorded. */
  @Operation("recordEvalRun")
  @Post("eval-runs")
  async recordEvalRun(
    @Headers() headers: H,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: StatusReply,
  ): Promise<Success<DataIntelSchemas["EvalRun"]>> {
    const r = await this.intel.callWithStatus<"recordEvalRun", DataIntelSchemas["EvalRun"]>(
      "recordEvalRun",
      objectBody(body) as DataIntelSchemas["EvalRunInput"],
      forwardFrom(headers),
    );
    res.status(r.status === 201 ? 201 : 200);
    return success(r.envelope.data);
  }
}
