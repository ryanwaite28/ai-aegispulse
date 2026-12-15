// OpenAPI examples from recorded E2E traffic (Phase 17, "every route with examples").
//   E2E_RECORD_EXAMPLES=/tmp/x.ndjson scripts/dev/test-e2e.sh      # record (synthetic tenants only)
//   pnpm --filter @aegispulse/contracts exec tsx scripts/openapi-examples.ts /tmp/x.ndjson [--write]
// Each operation of gateway.public.yaml gets the first recorded success as its request and response example; an
// example already in the contract is never replaced. Credentials in the recording (tokens, secrets, passwords,
// presigned URL signatures) are replaced with fixed placeholders before anything is written. `make contracts` then
// validates every example against its schema (redocly no-invalid-media-type-examples).
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDocument, type Document } from "yaml";

interface Recorded {
  method: string;
  path: string;
  request: unknown;
  status: number;
  response: unknown;
}
interface Route {
  method: string;
  path: string;
}

const root = fileURLToPath(new URL("../../../", import.meta.url));
const SPEC = `${root}packages/contracts/openapi/gateway.public.yaml`;
const ROUTES = `${root}packages/contracts/generated/gateway-routes.json`;

export const PLACEHOLDER = {
  jwt: "eyJhbGciOiJSUzI1NiJ9.example-access-token-payload.example-signature",
  opaque: "example-redacted-0123456789abcdef0123456789abcdef",
  password: "Example-Passw0rd-redacted",
} as const;

/** A key whose value is a credential (singular or plural), unless it is one of the contract's non-secret names. */
const SECRET_KEY =
  /(token|secret|password|passphrase|key|credential|authorization|cookie|signature|hmac|ticket|otp|codes?)s?$/i;
const SAFE_KEYS = new Set([
  "sourcekey",
  "connectorkey",
  "idempotencykey",
  "routingkey",
  "runkey",
  "reportkey",
  "storagekey",
  "rawstoragekey",
  "objectkey",
  "tokentype",
  "mustchangepassword",
  "errorcode",
  "code",
  "casecode",
]);
const isSecretKey = (key: string): boolean => SECRET_KEY.test(key) && !SAFE_KEYS.has(key.toLowerCase());

/** Credential shapes, whatever the key: a JWT, a signed URL, a PEM block, a bearer value. */
const SECRET_SHAPES: readonly RegExp[] = [
  /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/,
  /[?&](X-Amz-(Signature|Credential|Security-Token)|Signature|sig)=/i,
  /-----BEGIN [A-Z ]*-----/,
  /^Bearer\s/i,
];
const LOCAL_BUCKET = /^\/aegispulse-[a-z-]+\//;

function sanitizeString(value: string, key: string): string {
  if (isSecretKey(key)) {
    if (/pass(word|phrase)/i.test(key)) return PLACEHOLDER.password;
    return SECRET_SHAPES[0]?.test(value) === true ? PLACEHOLDER.jwt : PLACEHOLDER.opaque;
  }
  if (/^https?:\/\//.test(value) && /[?&]X-Amz-/i.test(value)) {
    const path = new URL(value).pathname.replace(LOCAL_BUCKET, "/example-bucket/");
    return `https://objects.example.test${path}?X-Amz-Expires=300&X-Amz-Signature=redacted`;
  }
  if (SECRET_SHAPES[0]?.test(value) === true && value !== PLACEHOLDER.jwt) return PLACEHOLDER.jwt;
  return value;
}

/** Replaces every credential in a recorded body; everything else is a synthetic tenant's data and stays. */
export function sanitize(value: unknown, key = ""): unknown {
  if (typeof value === "string") return sanitizeString(value, key);
  if (Array.isArray(value)) return value.slice(0, 2).map((v) => sanitize(v, key));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v, k)]));
  return value;
}

/** Fail closed: the paths of any value that still looks like a credential after sanitizing. */
export function leftovers(value: unknown, path = "$"): string[] {
  if (typeof value === "string") {
    if (value === PLACEHOLDER.jwt || value.endsWith("X-Amz-Signature=redacted")) return [];
    return SECRET_SHAPES.some((re) => re.test(value)) ? [path] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => leftovers(v, `${path}[${String(i)}]`));
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([k, v]) => leftovers(v, `${path}.${k}`));
  return [];
}

/** How specifically a template matches path segments (`1` literal, `0` parameter), or undefined when it does not. */
function templateScore(template: string, segs: readonly string[]): string | undefined {
  const t = template.split("/");
  if (t.length !== segs.length) return undefined;
  let score = "";
  for (const [i, segment] of t.entries()) {
    const param = segment.startsWith("{");
    if (!param && segment !== segs[i]) return undefined;
    score += param ? "0" : "1";
  }
  return score;
}

/** The operation a request addresses: concrete segments before parameters (OpenAPI path matching). */
export function operationFor(routes: Record<string, Route>, method: string, path: string): string | undefined {
  const segs = (path.split("?")[0] ?? path).replace(/\/$/, "").split("/");
  let best: { id: string; score: string } | undefined;
  for (const [id, r] of Object.entries(routes)) {
    if (r.method.toUpperCase() !== method.toUpperCase()) continue;
    const score = templateScore(r.path, segs);
    if (score !== undefined && (best === undefined || score > best.score)) best = { id, score };
  }
  return best?.id;
}

/** Prefers an exchange that shows more: a request body, a non-empty list. */
function weight(r: Recorded): number {
  const data = (r.response as { data?: unknown } | null)?.data;
  const body = r.request === undefined ? 0 : 2;
  if (!Array.isArray(data)) return body + 1;
  return body + (data.length > 0 ? 1 : -1);
}

/** The best recorded exchange per operation. */
function choose(routes: Record<string, Route>, recording: string): Map<string, Recorded> {
  const chosen = new Map<string, Recorded>();
  for (const line of recording.split("\n")) {
    if (line.trim() === "") continue;
    const r = JSON.parse(line) as Recorded;
    const id = operationFor(routes, r.method, r.path);
    if (id === undefined) continue;
    const seen = chosen.get(id);
    if (seen === undefined || weight(r) > weight(seen)) chosen.set(id, r);
  }
  return chosen;
}

function setExample(doc: Document, path: (string | number)[], example: unknown): boolean {
  const media = doc.getIn(path, true);
  if (media === undefined || doc.getIn([...path, "example"]) !== undefined) return false;
  doc.setIn([...path, "example"], doc.createNode(example));
  return true;
}

/** Inserts the sanitized examples; returns how many were added and what still looks like a credential. */
function insert(
  doc: Document,
  routes: Record<string, Route>,
  chosen: Map<string, Recorded>,
): { added: number; suspect: string[] } {
  let added = 0;
  const suspect: string[] = [];
  const clean = (id: string, part: string, body: unknown): unknown => {
    const out = sanitize(body);
    suspect.push(...leftovers(out).map((p) => `${id} ${part} ${p}`));
    return out;
  };
  for (const [id, r] of chosen) {
    const route = routes[id];
    if (route === undefined) continue;
    const op = ["paths", route.path, route.method.toLowerCase()];
    if (r.request !== undefined) {
      const request = clean(id, "request", r.request);
      if (setExample(doc, [...op, "requestBody", "content", "application/json"], request)) added++;
    }
    const response = clean(id, String(r.status), r.response);
    if (setExample(doc, [...op, "responses", String(r.status), "content", "application/json"], response)) added++;
  }
  return { added, suspect };
}

function main(): void {
  const [input, flag] = process.argv.slice(2);
  if (input === undefined) throw new Error("usage: openapi-examples.ts <recording.ndjson> [--write]");
  const routes = JSON.parse(readFileSync(ROUTES, "utf8")) as Record<string, Route>;
  const chosen = choose(routes, readFileSync(input, "utf8"));
  const doc = parseDocument(readFileSync(SPEC, "utf8"));
  const { added, suspect } = insert(doc, routes, chosen);
  // Fail closed: a value that still looks like a credential stops the run, and nothing is written.
  if (suspect.length > 0) throw new Error(`credential-shaped values left after sanitizing:\n${suspect.join("\n")}`);
  const missing = Object.keys(routes).filter((id) => !chosen.has(id));
  process.stdout.write(
    `recorded ${String(chosen.size)} of ${String(Object.keys(routes).length)} operations; ${String(added)} examples to add\n`,
  );
  process.stdout.write(`not recorded: ${missing.join(", ")}\n`);
  if (flag === "--write") writeFileSync(SPEC, doc.toString({ lineWidth: 0 }));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
