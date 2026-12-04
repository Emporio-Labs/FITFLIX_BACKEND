import { group, sleep } from "k6";
import { Trend } from "k6/metrics";
import { assertSafeTarget, P95_MS, timedGet } from "./lib/common.js";

/**
 * FX-26.1 — the Front-desk bookings screen under load (main's routes).
 *
 * On main, GET /bookings returns the whole branch-scoped list (there is no
 * ?page/&limit yet) and GET /slots returns every slot of the branch (there is
 * no today-forward bound). Both therefore grow with history; the p95 here is
 * the number to watch as bookings accumulate.
 *
 * Needs a STAFF token (admin): -e STAFF_TOKEN=<jwt>. Optionally
 * -e LOCATION_ID=<id> (sent as X-Location-Id) to scope to one branch.
 */

const STAFF_TOKEN = __ENV.STAFF_TOKEN || "";
const bookings = new Trend("frontdesk_bookings_ms", true);
const slots = new Trend("frontdesk_slots_ms", true);

const VUS = Number(__ENV.VUS || 15);

export const options = {
	scenarios: {
		frontdesk_bookings: {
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
		// Unpaginated full list: looser budget, tracked for growth.
		frontdesk_bookings_ms: [`p(95)<${P95_MS * 4}`],
		frontdesk_slots_ms: [`p(95)<${P95_MS * 2}`],
		http_req_failed: ["rate<0.01"],
	},
};

export function setup() {
	return assertSafeTarget();
}

export default function (data) {
	group("front-desk bookings", () => {
		timedGet(bookings, `${data.baseUrl}/bookings`, STAFF_TOKEN);
		timedGet(slots, `${data.baseUrl}/slots`, STAFF_TOKEN);
	});
	sleep(1);
}
