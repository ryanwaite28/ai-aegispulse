// §3 "all mutations accept an optional Idempotency-Key" (Phase 17, fuzz run 5): every public operation whose contract
// declares the header forwards it through forwardFrom({ idempotency: true }), which refuses a malformed key with 422.
// runConnectorNow did not, so `Idempotency-Key: <invalid>` was accepted.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface Op {
  operationId?: string;
  parameters?: { name?: string; $ref?: string }[];
}

function declared(): Set<string> {
  const doc = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@aegispulse/contracts/openapi/gateway.public.json")), "utf8"),
  ) as { paths: Record<string, Record<string, Op>> };
  const ops = new Set<string>();
  for (const methods of Object.values(doc.paths))
    for (const op of Object.values(methods)) {
      const takesKey = (op.parameters ?? []).some(
        (p) => p.name === "Idempotency-Key" || p.$ref?.endsWith("/IdempotencyKey") === true,
      );
      if (takesKey && op.operationId !== undefined) ops.add(op.operationId);
    }
  return ops;
}

/** operationId → the source of its controller method (up to the next @Operation). */
function controllerMethods(): Map<string, string> {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".controller.ts"));
  const methods = new Map<string, string>();
  for (const file of files) {
    const parts = readFileSync(join(dir, file), "utf8").split('@Operation("').slice(1);
    for (const part of parts) methods.set(part.slice(0, part.indexOf('"')), part);
  }
  return methods;
}

describe("Idempotency-Key coverage (§3, Phase 17)", () => {
  it("every operation that declares Idempotency-Key validates and forwards it", () => {
    const methods = controllerMethods();
    const missing = [...declared()].filter((op) => !(methods.get(op) ?? "").includes("idempotency: true"));
    expect(missing).toEqual([]);
  });
});
