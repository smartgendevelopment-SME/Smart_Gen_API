/**
 * BE-14 load test: 20 virtual users for 2 minutes. Each iteration loads every dashboard endpoint in
 * parallel (as the dashboard page does), plus a search and the notification list, then waits
 * 0.5-1.5 s (1 s on average): 20 users each reloading the whole dashboard about every second
 * (~130 requests/s). Without the pause one machine exceeds the app's global limit of
 * 10,000 requests/min per IP and measures 429s.
 *
 * THINK=fixed makes every user wait exactly 1 s: the users stay in step and ~140 requests arrive in
 * the same millisecond every second (worst case; the event loop works through each burst in turn).
 * Half the users are the company owner (all 5 branches), half are branch admins (1 branch).
 *
 *   TOKENS=$(npx ts-node -r tsconfig-paths/register loadtest/tokens.ts) \
 *   BASE_URL=http://localhost:4100/api/v1 k6 run loadtest/dashboard.k6.js
 *
 * Thresholds (ticket targets at 10,000 jobs): KPI (summary) < 300 ms, series < 400 ms,
 * search < 300 ms, others < 500 ms, all at p95.
 */
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const nonOk = new Counter("non_200_responses");

const BASE = __ENV.BASE_URL || "http://localhost:4100/api/v1";
const TOKENS = JSON.parse(__ENV.TOKENS);
const RANGES = ["7d", "30d", "90d"];
const TERMS = ["SG-1", "SG-05", "Screen", "Battery Apple", "SKU-3", "Tech", "Admin 2"];

export const options = {
  scenarios: {
    dashboard: { executor: "constant-vus", vus: Number(__ENV.VUS || 20), duration: __ENV.DURATION || "2m" },
  },
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
  thresholds: {
    "http_req_duration{endpoint:summary}": ["p(95)<300"],
    "http_req_duration{endpoint:revenue-jobs}": ["p(95)<400"],
    "http_req_duration{endpoint:search}": ["p(95)<300"],
    "http_req_duration{endpoint:branches}": ["p(95)<500"],
    "http_req_duration{endpoint:team-performance}": ["p(95)<500"],
    "http_req_duration{endpoint:activity}": ["p(95)<500"],
    "http_req_duration{endpoint:notifications}": ["p(95)<500"],
    http_req_failed: ["rate<0.01"],
  },
};

export default function () {
  const owner = __VU % 2 === 0;
  const admin = owner ? TOKENS.owner : TOKENS.admins[__VU % TOKENS.admins.length];
  const desk = TOKENS.desks[__VU % TOKENS.desks.length];
  const range = RANGES[__ITER % RANGES.length];
  const term = TERMS[(__VU + __ITER) % TERMS.length];
  const auth = (t) => ({ headers: { Authorization: `Bearer ${t}` } });
  const get = (endpoint, path, token) => ["GET", `${BASE}${path}`, null, { ...auth(token), tags: { endpoint } }];

  const res = http.batch([
    get("summary", "/admin/dashboard/summary?branch_id=all", admin),
    get("revenue-jobs", `/admin/dashboard/revenue-jobs?range=${range}`, admin),
    get("branches", "/admin/dashboard/branches", admin),
    get("team-performance", "/admin/dashboard/team-performance?range=month&limit=3", admin),
    get("activity", "/admin/dashboard/activity?limit=10", admin),
    get("search", `/search?q=${encodeURIComponent(term)}&limit=5`, desk),
    get("notifications", "/notifications?unread=true", admin),
  ]);
  for (const r of res) {
    if (!check(r, { "status 200": (x) => x.status === 200 })) nonOk.add(1, { status: String(r.status), endpoint: r.request.tags?.endpoint ?? "" });
  }
  sleep(__ENV.THINK === "fixed" ? 1 : 0.5 + Math.random());
}
