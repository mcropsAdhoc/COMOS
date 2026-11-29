import { createHmac } from 'node:crypto';

export interface Notification { kind: 'alert' | 'resolved'; severity: 'critical' | 'warning'; key: string; title: string; detail: Record<string, unknown>; runbook: string; at: string }
export interface Notifier { send(n: Notification): Promise<void> }

/** Writes to the log. Fine for development; not a way to wake a person. */
export class LogNotifier implements Notifier {
  async send(n: Notification): Promise<void> { console.log(`[${n.kind}] ${n.severity} ${n.key}: ${n.title} (runbook ${n.runbook})`); }
}

/** Collects notifications, for tests. */
export class MemoryNotifier implements Notifier {
  readonly sent: Notification[] = [];
  async send(n: Notification): Promise<void> { this.sent.push(n); }
}

/**
 * Posts JSON to a URL you control (a pager or chat webhook bridge). The body is signed with HMAC-SHA256 so the receiver can tell
 * it came from Mnada. Payloads hold ids, counts and ages, never names or account data. A failure throws, so the alert stays
 * "not yet notified" and is retried on the next pass instead of being silently dropped.
 */
export class WebhookNotifier implements Notifier {
  constructor(private readonly url: string, private readonly secret?: string, private readonly timeoutMs = 5000) {}
  async send(n: Notification): Promise<void> {
    const body = JSON.stringify(n);
    const r = await fetch(this.url, { method: 'POST', body, signal: AbortSignal.timeout(this.timeoutMs),
      headers: { 'content-type': 'application/json', ...(this.secret ? { 'x-mnada-signature': createHmac('sha256', this.secret).update(body).digest('hex') } : {}) } });
    if (!r.ok) throw new Error(`alert webhook answered ${r.status}`);
  }
}
