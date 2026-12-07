// Builds the file's world (two tenants, eight users, two INTEGRATION accounts) before its first test. That is about
// 21 Argon2id operations in the registry: seconds on a workstation, close to a minute on dev. Inside the first test
// it used up that test's own timeout (verify:dev:smoke, 2026-12-07); a hook has its own budget (hookTimeout).
import { beforeAll } from "vitest";
import { world } from "./world.js";

beforeAll(async () => {
  await world();
});
