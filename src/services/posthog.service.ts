/**
 * Server-side forwarding of member behaviour events to PostHog (Phase 2 US-B-03).
 *
 * What is sent: only the events `POST /activity` has already accepted, i.e.
 * after the DPDP consent check (no consent, or a minor → nothing) and after
 * FX-11 redaction (names, emails and phone numbers in params become
 * "[redacted]"). The member is identified by their opaque account id, never by
 * name, email or phone, and `$process_person_profile: false` keeps PostHog
 * from building person profiles: events feed funnels and dashboards only.
 *
 * How: events are queued in memory and sent to the PostHog batch capture API
 * (`POST {POSTHOG_HOST}/batch/`) every few seconds or once 50 are waiting.
 * Fire-and-forget: a PostHog outage or a slow network never delays or fails
 * the member's request; a failed batch is dropped with one log line. The
 * queue is capped so an outage can't grow memory without bound.
 *
 * Off unless POSTHOG_API_KEY is set (the project key, `phc_…`).
 * POSTHOG_HOST defaults to the US cloud (https://us.i.posthog.com); EU
 * projects use https://eu.i.posthog.com.
 */

export type PosthogEvent = {
	event: string;
	distinctId: string;
	timestamp: Date;
	properties?: Record<string, unknown>;
};

type FetchLike = (
	url: string,
	init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

const FLUSH_INTERVAL_MS = 5_000;
const FLUSH_AT = 50;
const MAX_QUEUE = 2_000;
const REQUEST_TIMEOUT_MS = 5_000;

let queue: PosthogEvent[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
let fetchImpl: FetchLike = (url, init) => fetch(url, init);
let dropped = 0;

const apiKey = () => process.env.POSTHOG_API_KEY?.trim() || "";
const host = () =>
	(process.env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(/\/+$/, "");

export const isPosthogEnabled = (): boolean => apiKey().startsWith("phc_");

/** Test seam: swap the HTTP call. */
export const __setPosthogFetch = (impl: FetchLike | null): void => {
	fetchImpl = impl ?? ((url, init) => fetch(url, init));
};

/** Test seam: what's waiting, and how many were dropped because the queue was full. */
export const __posthogState = () => ({ queued: queue.length, dropped });

const ensureTimer = () => {
	if (timer) return;
	timer = setInterval(() => {
		void flushPosthog();
	}, FLUSH_INTERVAL_MS);
	// Never keep the process (or a test run) alive just for analytics.
	(timer as { unref?: () => void }).unref?.();
};

/** Queue events for PostHog. No-op when PostHog isn't configured. */
export const capturePosthogEvents = (events: PosthogEvent[]): void => {
	if (!isPosthogEnabled() || events.length === 0) return;
	for (const e of events) {
		if (queue.length >= MAX_QUEUE) {
			dropped++;
			continue;
		}
		queue.push(e);
	}
	ensureTimer();
	if (queue.length >= FLUSH_AT) void flushPosthog();
};

/** Send everything queued. Never throws; resolves to the number of events sent. */
export const flushPosthog = async (): Promise<number> => {
	if (queue.length === 0 || !isPosthogEnabled()) return 0;
	const batch = queue;
	queue = [];
	const body = JSON.stringify({
		api_key: apiKey(),
		batch: batch.map((e) => ({
			event: e.event,
			distinct_id: e.distinctId,
			timestamp: e.timestamp.toISOString(),
			properties: {
				...e.properties,
				$process_person_profile: false,
				$lib: "fitflix-backend",
			},
		})),
	});
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	(timeout as { unref?: () => void }).unref?.();
	try {
		const res = await fetchImpl(`${host()}/batch/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
			signal: controller.signal,
		});
		if (!res.ok) {
			console.warn(`[posthog] batch of ${batch.length} rejected: HTTP ${res.status}`);
			return 0;
		}
		return batch.length;
	} catch (err) {
		console.warn(`[posthog] batch of ${batch.length} not sent: ${(err as Error)?.message ?? err}`);
		return 0;
	} finally {
		clearTimeout(timeout);
	}
};

/** Stop the timer and drop anything queued (tests and shutdown). */
export const resetPosthog = (): void => {
	if (timer) clearInterval(timer);
	timer = null;
	queue = [];
	dropped = 0;
};
