import { group, sleep } from "k6";
import { Trend } from "k6/metrics";
import { assertSafeTarget, P95_MS, timedGet } from "./lib/common.js";

/**
 * US-QA-04 — the Front-desk home and member screens under load.
 *
 * What the desk loads all day: dashboard metrics, the members list (an
 * aggregate with health-marker lookups), the leads board, who is in the
 * building, and the invoices list.
 *
 * Needs a STAFF token (admin): -e STAFF_TOKEN=<jwt>. Optionally -e LOCATION_ID.
 */

const STAFF_TOKEN = __ENV.STAFF_TOKEN || "";
const metrics = new Trend("desk_dashboard_metrics_ms", true);
const users = new Trend("desk_users_page_ms", true);
const leads = new Trend("desk_leads_ms", true);
const currentlyIn = new Trend("desk_currently_in_ms", true);
const invoices = new Trend("desk_invoices_ms", true);

const VUS = Number(__ENV.VUS || 15);

export const options = {
	scenarios: {
		frontdesk_dashboard: {
			executor: "ramping-vus",
			startVUs: 0,
			stages: [
				{ duration: __ENV.RAMP || "30s", target: VUS },
				{ duration: __ENV.HOLD || "1m", target: VUS },
				{ duration: "15s", target: 0 },
			],
		},
	},
	thresholds: {
		desk_dashboard_metrics_ms: [`p(95)<${P95_MS}`],
		desk_users_page_ms: [`p(95)<${P95_MS}`],
		desk_leads_ms: [`p(95)<${P95_MS * 2}`],
		desk_currently_in_ms: [`p(95)<${P95_MS}`],
		desk_invoices_ms: [`p(95)<${P95_MS * 2}`],
		http_req_failed: ["rate<0.01"],
	},
};

export function setup() {
	return assertSafeTarget();
}

export default function (data) {
	group("front-desk dashboard", () => {
		timedGet(metrics, `${data.baseUrl}/dashboard/metrics`, STAFF_TOKEN);
		timedGet(users, `${data.baseUrl}/users?page=1&limit=20`, STAFF_TOKEN);
		timedGet(leads, `${data.baseUrl}/leads`, STAFF_TOKEN);
		timedGet(currentlyIn, `${data.baseUrl}/gym-visits/currently-in`, STAFF_TOKEN);
		timedGet(invoices, `${data.baseUrl}/invoices`, STAFF_TOKEN);
	});
	sleep(1);
}
