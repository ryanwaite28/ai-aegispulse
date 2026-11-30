// Broker-authenticated producers (ADR-0018, PROJECT.md §5.7.3/§6.5). Pure rules over the topology contract's
// `principals`; the consumer kit applies them before any handler runs.
// - Publishers stamp AMQP user_id with their connection user; RabbitMQ rejects a user_id that is not the
//   authenticated user, so it cannot be forged without the impersonator tag (no runtime has it).
// - The effective producer is user_id, unless the message was republished by the consumer itself (its own retry)
//   or by a replaying principal (svc_events, dead-letter replay) and carries x-aegis-producer: then it is that
//   header, which every republisher overwrites with the producer it verified. Without the header the sender is
//   the producer (a runtime consuming its own events).
// - Names are compared by base principal (svc_cases-dev → svc_cases): per-environment user suffixes (MB-09) never
//   reach service code.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PRODUCER_HEADER = "x-aegis-producer";

/** Set by the dead-letter registry on a replay (FR-MSG-03): the dead letter it resolves (ADR-0018 re-review M-1). */
export const REPLAY_OF_HEADER = "x-aegis-replay-of";

export interface PrincipalGrant {
  readonly name: string;
  readonly queuePrefix: string | null;
  readonly replays?: boolean;
  readonly publishes: ReadonlyArray<{ readonly exchange: string; readonly routingKeys: readonly string[] }>;
}

export interface ProducerPolicy {
  /** Principals allowed to publish each event type. */
  readonly allowed: ReadonlyMap<string, ReadonlySet<string>>;
  /** Principals trusted to carry other principals' messages (their x-aegis-producer header is believed). */
  readonly replayers: ReadonlySet<string>;
}

const BASE = /^(svc_[a-z_]+)(-[a-z0-9]+)?$/;

/** svc_cases-dev → svc_cases; anything that is not a runtime principal is returned unchanged. */
export function basePrincipal(user: string): string {
  return BASE.exec(user)?.[1] ?? user;
}

export function producerPolicy(principals: readonly PrincipalGrant[]): ProducerPolicy {
  const allowed = new Map<string, Set<string>>();
  for (const p of principals) {
    for (const route of p.publishes) {
      for (const key of route.routingKeys) {
        const set = allowed.get(key) ?? new Set<string>();
        set.add(p.name);
        allowed.set(key, set);
      }
    }
  }
  return { allowed, replayers: new Set(principals.filter((p) => p.replays === true).map((p) => p.name)) };
}

let cached: ProducerPolicy | undefined;

/** The policy from the contract (`@aegispulse/contracts/topology`), loaded once. */
export function contractProducerPolicy(): ProducerPolicy {
  if (cached === undefined) {
    const path = fileURLToPath(import.meta.resolve("@aegispulse/contracts/topology"));
    const topology = JSON.parse(readFileSync(path, "utf8")) as { principals: PrincipalGrant[] };
    cached = producerPolicy(topology.principals);
  }
  return cached;
}

/**
 * The producer this delivery is attributable to, or "" when it carries no broker identity.
 * `self` is the consuming runtime's own connection user.
 */
export function effectiveProducer(
  policy: ProducerPolicy,
  self: string,
  userId: string | undefined,
  header: string | undefined,
  replayOf?: string,
): string {
  if (userId === undefined || userId === "") return "";
  const sender = basePrincipal(userId);
  const isSelf = sender === basePrincipal(self);
  const carrier = isSelf || policy.replayers.has(sender);
  // A carrier's own original publish has no header (a runtime can consume what it produces, e.g. files):
  // then the carrier itself is the producer, and must be allowed for the event type like anyone else.
  if (!carrier || header === undefined || header === "") return sender;
  const origin = basePrincipal(header);
  // A replayer vouching for another producer must name the dead letter it replays; the id is traceable to the
  // registry's ops.audit.dead_letter_resolved record (cases chains it into the audit entry).
  if (!isSelf && origin !== sender && (replayOf === undefined || replayOf === "")) return "";
  return origin;
}

/** The four event exchanges: a delivery published there must carry its eventType as the routing key (§6.7). */
export const EVENT_EXCHANGES: ReadonlySet<string> = new Set([
  "aegispulse.ingress",
  "aegispulse.enrichment",
  "aegispulse.domain",
  "aegispulse.intelligence",
]);

/**
 * Routing key = eventType for deliveries straight from an event exchange (security review L-2): a principal cannot
 * route one of its own events under another key it owns into a queue that never bound that type. Retry and replay
 * copies arrive via the default exchange and keep the check on their producer.
 */
export function routingMatches(exchange: string, routingKey: string, eventType: string): boolean {
  return !EVENT_EXCHANGES.has(exchange) || routingKey === eventType;
}

export function producerAllowed(policy: ProducerPolicy, producer: string, eventType: string): boolean {
  return producer !== "" && (policy.allowed.get(eventType)?.has(producer) ?? false);
}

/** The broker user of an AMQP URL (URL-decoded), i.e. the user_id this client stamps and is verified as. */
export function connectionUser(url: string): string {
  return decodeURIComponent(new URL(url).username);
}
