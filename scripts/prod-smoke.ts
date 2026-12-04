/**
 * US-QA-05 — read-only production smoke test.
 *
 *   bun run smoke:prod                                   # https://api.fitflix.in
 *   SMOKE_BASE_URL=http://127.0.0.1:3000 bun run smoke:prod
 *
 * What it does, and what it never does:
 *   - Sends GET requests only. The method is fixed below and there is no
 *     code path for any other verb.
 *   - Sends no credentials and no cookies, so it can't act as anyone.
 *   - Touches only health, public catalogue endpoints, and a few protected
 *     endpoints whose job is to refuse an anonymous caller (401). That checks
 *     the auth guard is up without needing a token.
 *   - About 20 requests per run, well inside the public rate limits.
 *
 * Exits 1 if any check fails, so it can gate a deploy:
 * `git pull && systemctl restart … && bun run smoke:prod`.
 */

const BASE = (process.env.SMOKE_BASE_URL || "https://api.fitflix.in").replace(/\/+$/, "");
const SLOW_MS = Number(process.env.SMOKE_SLOW_MS || 3000);
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS || 10000);

type Check = {
	name: string;
	path: string;
	expect: number;
	/** Optional extra assertion on the parsed JSON body. */
	body?: (json: any) => boolean;
};

const CHECKS: Check[] = [
	// Health
	{ name: "root", path: "/", expect: 200, body: (j) => j?.ok === true },
	{ name: "health", path: "/health", expect: 200, body: (j) => j?.ok === true },
	// Public catalogue (member app before sign-in, website, event pages)
	{ name: "membership plans", path: "/membership-plans", expect: 200, body: (j) => Array.isArray(j?.plans) },
	{ name: "public promotions", path: "/promotions/public", expect: 200 },
	{ name: "public content", path: "/content/public", expect: 200 },
	{ name: "public events", path: "/events/public", expect: 200 },
	{ name: "public trainers", path: "/trainers/public", expect: 200 },
	{ name: "PT trainers", path: "/pt/trainers", expect: 200 },
	{ name: "community public feed", path: "/community/public/feed", expect: 200 },
	{ name: "community public trainers", path: "/community/public/trainers", expect: 200 },
	{ name: "billing config", path: "/billing/config", expect: 200, body: (j) => typeof j?.config?.currency === "string" },
	{ name: "founders presale settings", path: "/presales/founders/settings", expect: 200 },
	// Auth guard: protected reads must refuse an anonymous caller
	{ name: "auth guard: bookings", path: "/bookings", expect: 401 },
	{ name: "auth guard: users", path: "/users", expect: 401 },
	{ name: "auth guard: classes", path: "/api/v1/classes", expect: 401 },
	{ name: "auth guard: chat", path: "/chat/conversations", expect: 401 },
	{ name: "auth guard: dashboard", path: "/dashboard/metrics", expect: 401 },
	{ name: "auth guard: branches", path: "/api/v1/locations", expect: 401 },
	{ name: "auth guard: admin settings", path: "/api/v1/admin/settings", expect: 401 },
	{ name: "unknown route → 404", path: "/smoke-test-route-that-does-not-exist", expect: 404 },
];

async function get(path: string) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
	const t0 = performance.now();
	try {
		const res = await fetch(`${BASE}${path}`, {
			method: "GET", // the only verb this script ever sends
			headers: { Accept: "application/json", "User-Agent": "fitflix-smoke/1.0" },
			redirect: "manual",
			signal: ctrl.signal,
		});
		const text = await res.text();
		let json: unknown = null;
		try {
			json = JSON.parse(text);
		} catch {
			/* not JSON */
		}
		return { status: res.status, ms: performance.now() - t0, json, error: null as string | null };
	} catch (err) {
		return { status: 0, ms: performance.now() - t0, json: null, error: (err as Error).message };
	} finally {
		clearTimeout(timer);
	}
}

async function main() {
	console.log(`Smoke test (GET only, anonymous) → ${BASE}\n`);
	let failures = 0;
	const rows: Record<string, string | number>[] = [];
	for (const c of CHECKS) {
		const r = await get(c.path);
		const statusOk = r.status === c.expect;
		const bodyOk = !c.body || (statusOk && c.body(r.json));
		const slow = r.ms > SLOW_MS;
		const ok = statusOk && bodyOk && !slow;
		if (!ok) failures++;
		rows.push({
			"": ok ? "✅" : "❌",
			check: c.name,
			path: c.path,
			want: c.expect,
			got: r.error ? `ERR ${r.error}` : r.status,
			ms: Math.round(r.ms),
			note: !statusOk ? "wrong status" : !bodyOk ? "unexpected body" : slow ? `slower than ${SLOW_MS}ms` : "",
		});
	}
	console.table(rows);
	console.log(failures ? `\n${failures} check(s) failed.` : `\nAll ${CHECKS.length} checks passed.`);
	process.exit(failures ? 1 : 0);
}

await main();
