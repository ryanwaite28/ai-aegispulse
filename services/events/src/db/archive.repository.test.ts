import { describe, expect, it } from "vitest";
import { archiveKeyFilter } from "./archive.repository.js";

describe("archiveKeyFilter (FR-EVT-02/FR-EVT-04, CWE-943)", () => {
  it("matches the key exactly with $eq, including the platform-scope null tenant", () => {
    expect(archiveKeyFilter("t-1", "e-1")).toEqual({ tenantId: { $eq: "t-1" }, eventId: { $eq: "e-1" } });
    expect(archiveKeyFilter(null, "e-1")).toEqual({ tenantId: { $eq: null }, eventId: { $eq: "e-1" } });
  });

  it("refuses operator objects smuggled past the static types", () => {
    const op = { $ne: null } as unknown as string;
    expect(() => archiveKeyFilter(op, "e-1")).toThrow(TypeError);
    expect(() => archiveKeyFilter("t-1", op)).toThrow(TypeError);
  });
});
