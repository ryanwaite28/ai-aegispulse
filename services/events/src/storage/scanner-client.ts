// scanner.scan with events' SERVICE token (§5.7.4). 10 s timeout and the kit's circuit breaker (50% failures over 20
// calls opens for 30 s, FR-CLS-03). The answer is validated before it is believed: a result outside the contract's
// scales is a transient scanner fault, never a classification.
import { z } from "zod";
import { TransientError } from "@aegispulse/ts-platform/errors";
import type { InternalServiceClient } from "@aegispulse/ts-platform/http-client";
import { SENSITIVITIES, SEVERITIES } from "../domain/classification/severity.js";
import type { ScanResult } from "../domain/classification/stage2.js";
import type { ScannerPort, ScanRequest } from "../service/ai-scan.service.js";

const result = z.object({
  sensitivity: z.enum(SENSITIVITIES),
  categories: z.array(z.enum(["PII", "MNPI", "REGULATORY", "FINANCIAL", "SECRET"])).max(5),
  severity: z.enum(SEVERITIES),
  confidence: z.number().min(0).max(1),
  classifierVersion: z.string().min(1).max(100),
});

export class ScannerClient implements ScannerPort {
  constructor(private readonly scanner: InternalServiceClient<"scanner">) {}

  async scan(request: ScanRequest): Promise<ScanResult> {
    const answer = await this.scanner.invoke<"scan">(
      "scan",
      {
        tenantId: request.tenantId,
        eventId: request.eventId,
        revision: request.revision,
        eventType: request.eventType,
        fields: { ...request.fields },
      },
      { idempotent: true }, // a scan changes nothing in the scanner: safe to repeat
    );
    const parsed = result.safeParse(answer);
    if (!parsed.success)
      throw new TransientError("DEPENDENCY_UNAVAILABLE", "the scanner's answer is not a scan result");
    return parsed.data;
  }
}
