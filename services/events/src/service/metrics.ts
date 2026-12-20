// Metrics shared by several events actions (NFR-07).
import { getMeter } from "@aegispulse/ts-platform/telemetry";

type Counter = ReturnType<ReturnType<typeof getMeter>["createCounter"]>;

/** One count per classification stage applied, labelled with the classification_source the event ends up with. */
export function classificationStages(): Counter {
  return getMeter().createCounter("aegispulse_classification_stage_total", {
    description: "Classification stages applied, by stage and the resulting classification_source",
  });
}
