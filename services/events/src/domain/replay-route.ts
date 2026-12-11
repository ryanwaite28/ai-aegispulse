// Where a replayed event goes (FR-RPL-02). Pure, over the contract topology's bindings.
export interface Binding {
  readonly exchange: string;
  readonly queue: string;
  readonly routingKey: string;
}

/** AMQP topic matching: words split on dots, `*` one word, `#` zero or more words. */
export function topicMatches(pattern: string, key: string): boolean {
  const p = pattern.split(".");
  const k = key.split(".");
  const match = (i: number, j: number): boolean => {
    if (i === p.length) return j === k.length;
    if (p[i] === "#") {
      for (let skip = j; skip <= k.length; skip++) if (match(i + 1, skip)) return true;
      return false;
    }
    return j < k.length && (p[i] === "*" || p[i] === k[j]) && match(i + 1, j + 1);
  };
  return match(0, 0);
}

/**
 * ORIGINAL_ROUTE: the work queues an event reached when it was first published (bound to its exchange with a key that
 * matches its routing key), except the archive, which the runner updates itself, and the dead-letter registry.
 */
export function originalQueues(bindings: readonly Binding[], exchange: string, routingKey: string): string[] {
  const queues = bindings
    .filter((b) => b.exchange === exchange && topicMatches(b.routingKey, routingKey))
    .map((b) => b.queue)
    .filter((q) => q !== "events.archive.q" && q !== "events.deadletter.q");
  return [...new Set(queues)].sort();
}

const SERVICE = /^aegispulse-([a-z-]+)@/;

/**
 * The broker principal of the service that produced an archived event, from its envelope's `producer`
 * (`aegispulse-{service}@{version}` → `svc_{service}`, dashes as underscores). Consumers verify it again against
 * the contract (ADR-0018), so a wrong value is refused there, never trusted.
 */
export function producerPrincipal(producer: string): string | undefined {
  const service = SERVICE.exec(producer)?.[1];
  return service === undefined ? undefined : `svc_${service.replaceAll("-", "_")}`;
}
