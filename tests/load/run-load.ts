/**
 * US-QA-04 — Bun runner for the same scenarios as the k6 scripts in this folder.
 *
 * Use it where k6 isn't installed (it needs nothing beyond this repo). It
 * runs ramping virtual users like k6's ramping-vus executor: each VU loops
 * "fetch the screen's endpoints in order, then sleep 1s". Latency is
 * recorded per endpoint, and the report gives throughput, p50/p95/p99 and
 * errors per endpoint.
 *
 *   BASE_URL=http://localhost:3000 TOKENS_FILE=tokens.json \
 *     VUS=25 RAMP=20 HOLD=60 bun run loadtest:run
 *
 * TOKENS_FILE is what `LOADTEST_TOKENS_OUT=… bun run seed:loadtest` writes
 * ({ staffToken, memberToken, locationId }); or pass MEMBER_TOKEN / STAFF_TOKEN.
 * SCENARIOS=member-home,class-booking,frontdesk-bookings,frontdesk-dashboard
 * OUT=result.json writes the full report.
 *
 * Same production guard as tests/load/lib/common.js (FX-26.4): only a local or
 * private host runs without LOAD_TEST_CONFIRM=prod-copy, and a production
 * host is refused outright.
 */
import { readFileSync, writeFileSync } from "node:fs";

const BASE_URL = (process.env.BASE_URL || "").replace(/\/+$/, "");
const tokens = process.env.TOKENS_FILE
	? (JSON.parse(readFileSync(process.env.TOKENS_FILE, "utf8")) as Record<string, string>)
	: {};
const MEMBER = process.env.MEMBER_TOKEN || tokens.memberToken || "";
const STAFF = process.env.STAFF_TOKEN || tokens.staffToken || "";
const LOCATION_ID = process.env.LOCATION_ID ?? tokens.locationId ?? "";
const VUS = Number(process.env.VUS || 25);
const RAMP_S = Number(process.env.RAMP || 20);
const HOLD_S = Number(process.env.HOLD || 60);
const THINK_MS = Number(process.env.THINK_MS || 1000);

// ── FX-26.4 guard ──────────────────────────────────────────────────────────
const PROD = ["fitflix.in", "fitflix.com", "api.fitflix", "prod", "production"];
const host = (() => {
	try {
		return new URL(BASE_URL).host.toLowerCase();
	} catch {
		return "";
	}
})();
const local =
	/^(localhost|127\.|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
	/\.(local|internal|test)(:\d+)?$/.test(host);
if (!host) {
	console.error("BASE_URL is required, e.g. BASE_URL=http://localhost:3000");
	process.exit(1);
}
if (!local && PROD.some((p) => host.includes(p))) {
	console.error(`Refusing to load-test "${host}": it looks like production (FX-26.4).`);
	process.exit(1);
}
if (!local && process.env.LOAD_TEST_CONFIRM !== "prod-copy") {
	console.error(`"${host}" isn't local. For a restored COPY of production set LOAD_TEST_CONFIRM=prod-copy.`);
	process.exit(1);
}

// ── scenarios (mirror the k6 scripts) ──────────────────────────────────────
type Step = { metric: string; path: string; token: () => string };
const SCENARIOS: Record<string, Step[]> = {
	"member-home": [
		{ metric: "home_classes_ms", path: "/api/v1/classes", token: () => MEMBER },
		{ metric: "home_promotions_ms", path: "/promotions", token: () => MEMBER },
		{ metric: "home_notifications_ms", path: "/notifications", token: () => MEMBER },
	],
	"class-booking": [
		{ metric: "booking_schedule_ms", path: "/api/v1/classes/schedule", token: () => MEMBER },
		{ metric: "booking_classes_ms", path: "/api/v1/classes", token: () => MEMBER },
	],
	"frontdesk-bookings": [
		{ metric: "frontdesk_bookings_ms", path: "/bookings", token: () => STAFF },
		{ metric: "frontdesk_slots_ms", path: "/slots", token: () => STAFF },
	],
	"frontdesk-dashboard": [
		{ metric: "desk_dashboard_metrics_ms", path: "/dashboard/metrics", token: () => STAFF },
		{ metric: "desk_users_page_ms", path: "/users?page=1&limit=20", token: () => STAFF },
		{ metric: "desk_leads_ms", path: "/leads", token: () => STAFF },
		{ metric: "desk_currently_in_ms", path: "/gym-visits/currently-in", token: () => STAFF },
		{ metric: "desk_invoices_ms", path: "/invoices", token: () => STAFF },
	],
};
const chosen = (process.env.SCENARIOS || Object.keys(SCENARIOS).join(","))
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
for (const s of chosen) {
	if (!SCENARIOS[s]) {
		console.error(`Unknown scenario "${s}". Known: ${Object.keys(SCENARIOS).join(", ")}`);
		process.exit(1);
	}
}

type Sample = { ms: number; status: number; bytes: number };
const samples = new Map<string, Sample[]>();
const record = (metric: string, s: Sample) => {
	const list = samples.get(metric);
	if (list) list.push(s);
	else samples.set(metric, [s]);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hit(step: Step) {
	const headers: Record<string, string> = { Authorization: `Bearer ${step.token()}` };
	if (LOCATION_ID) headers["X-Location-Id"] = LOCATION_ID;
	const t0 = performance.now();
	try {
		const res = await fetch(`${BASE_URL}${step.path}`, { headers });
		const buf = await res.arrayBuffer();
		record(step.metric, { ms: performance.now() - t0, status: res.status, bytes: buf.byteLength });
	} catch {
		record(step.metric, { ms: performance.now() - t0, status: 0, bytes: 0 });
	}
}

async function runScenario(name: string) {
	const steps = SCENARIOS[name]!;
	const started = Date.now();
	const endAt = started + (RAMP_S + HOLD_S) * 1000;
	const vu = async (index: number) => {
		// Linear ramp: VU i starts at i/VUS of the ramp window.
		await sleep((RAMP_S * 1000 * index) / VUS);
		while (Date.now() < endAt) {
			for (const step of steps) await hit(step);
			await sleep(THINK_MS);
		}
	};
	await Promise.all(Array.from({ length: VUS }, (_, i) => vu(i)));
	return (Date.now() - started) / 1000;
}

const pct = (sorted: number[], p: number) =>
	sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! : 0;

async function main() {
	console.log(
		`Load run against ${BASE_URL}: scenarios=${chosen.join(",")} VUs=${VUS} ramp=${RAMP_S}s hold=${HOLD_S}s think=${THINK_MS}ms` +
			(LOCATION_ID ? ` X-Location-Id=${LOCATION_ID}` : ""),
	);
	const report: Record<string, unknown> = {
		baseUrl: BASE_URL,
		vus: VUS,
		rampSeconds: RAMP_S,
		holdSeconds: HOLD_S,
		thinkMs: THINK_MS,
		startedAt: new Date().toISOString(),
		scenarios: {},
	};
	for (const name of chosen) {
		samples.clear();
		const seconds = await runScenario(name);
		const rows: Record<string, unknown>[] = [];
		let total = 0;
		let errors = 0;
		for (const step of SCENARIOS[name]!) {
			const list = samples.get(step.metric) ?? [];
			const ms = list.map((s) => s.ms).sort((a, b) => a - b);
			const err = list.filter((s) => s.status !== 200);
			const byStatus = err.reduce<Record<string, number>>((m, s) => {
				m[s.status] = (m[s.status] ?? 0) + 1;
				return m;
			}, {});
			total += list.length;
			errors += err.length;
			rows.push({
				metric: step.metric,
				path: step.path,
				requests: list.length,
				rps: +(list.length / seconds).toFixed(1),
				p50: Math.round(pct(ms, 0.5)),
				p95: Math.round(pct(ms, 0.95)),
				p99: Math.round(pct(ms, 0.99)),
				max: Math.round(ms.at(-1) ?? 0),
				errors: err.length,
				errorStatuses: byStatus,
				avgKB: list.length ? +(list.reduce((s, x) => s + x.bytes, 0) / list.length / 1024).toFixed(1) : 0,
			});
		}
		(report.scenarios as Record<string, unknown>)[name] = {
			seconds: +seconds.toFixed(1),
			requests: total,
			rps: +(total / seconds).toFixed(1),
			errorRate: total ? +(errors / total).toFixed(4) : 0,
			endpoints: rows,
		};
		console.log(`\n${name}: ${total} requests in ${seconds.toFixed(0)}s (${(total / seconds).toFixed(1)} req/s), errors ${errors}`);
		console.table(
			rows.map((r) => ({
				endpoint: r.path,
				req: r.requests,
				"req/s": r.rps,
				"p50 ms": r.p50,
				"p95 ms": r.p95,
				"p99 ms": r.p99,
				"max ms": r.max,
				errors: r.errors ? `${r.errors} ${JSON.stringify(r.errorStatuses)}` : 0,
				"avg KB": r.avgKB,
			})),
		);
	}
	if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(report, null, 2));
}

await main();
