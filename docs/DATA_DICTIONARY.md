# Data dictionary: dashboard metrics (BE-14)

Every number on the Admin dashboard comes from one SQL function in `prisma/sql/dashboard.sql`.
The functions are `SECURITY INVOKER`, so Postgres row-level security decides which rows they see.
The Reports module calls the same revenue function, so the two always agree.

Definitions agreed for BE-14; items marked *to confirm* still need the client's sign-off.

## Time

| Term | Definition |
|---|---|
| Stored timestamps | `timestamp without time zone`, holding UTC. SQL uses `public.utc_now()`, never `now()`, so the database session's time zone cannot shift results. |
| Company time zone | `business_settings.timezone`, default `Asia/Colombo` (`public.company_tz`). |
| Today | From local midnight to the next local midnight in the company time zone, converted to UTC (`public.day_start_utc`). Never a UTC day. |
| Series day | One local day in the company time zone. `range=7d` is today plus the 6 days before it: exactly 7 points, oldest first, days without data return 0. |

## Jobs (`Repair`)

| Metric | Definition | Function |
|---|---|---|
| Open job | Status NOT_STARTED, IN_PROGRESS, AWAITING_PARTS or READY_TO_TAKE. Open at a past moment *t*: created by *t*, and not completed or cancelled by *t*. | `metric_open_jobs` |
| Completed job | Handed over to the customer: status DELIVERED or PAID. `completed_at` is set by a trigger when the job first reaches one of these statuses. It stays the same when DELIVERED becomes PAID, and is cleared if the job is reopened. | `metric_completed_jobs` |
| Completed today | Jobs whose `completed_at` falls within today. | `metric_completed_jobs` |
| Cancelled | Status CANCELLED (`cancelled_at` set by the same trigger). Neither open nor completed. | — |
| Overdue job | Open, and its due date (`estimatedCompletionDate`) is before now. | `metric_overdue_jobs` |
| Average turnaround | Average of `completed_at − createdAt`, in hours to 1 decimal, for jobs completed in the last 30 days. Compared with the 30 days before that. | `metric_avg_turnaround_hours` |
| Rework | A new job for the **same device** created within N days of that device's last completed job. It is linked by `rework_of_job_id` when the job is created. N = `business_settings.rework_window_days`, default 30. *To confirm: N, and whether the fault must also match. There is no fault code to compare yet, so the match is on device only.* | trigger `trg_repair_lifecycle` |
| Rework rate | For one technician: jobs they completed in the range that later received a rework, divided by all jobs they completed in the range, as a %, to 1 decimal. Example: 24 completed, 1 reworked → 4.2. | `metric_team_performance` |
| Repair snapshot | Open jobs by stage: received = NOT_STARTED, in_repair = IN_PROGRESS, awaiting_parts = AWAITING_PARTS, ready_for_pickup = READY_TO_TAKE. The segments always add up to the total. | `metric_repair_snapshot` |

## Money

| Metric | Definition | Function |
|---|---|---|
| Revenue | Sum of `Payment.amount` with status COMPLETED, by `paymentDate`. Department repair = payments linked to a job; inventory = payments without a job (counter sales); all = both. Includes advance payments on jobs that are still open. | `metric_revenue` |
| Revenue today | Revenue for today. | `metric_revenue` |
| Currency | `business_settings.currency`, default LKR. |  |
| Format | `numeric(14,2)` in SQL; returned by the API as a string with 2 decimals (`"1250.50"`). Never a float. |  |

## Stock (`PartsInventory`, active items only)

The three levels are exclusive and add up to the total item count.

| Metric | Definition |
|---|---|
| Out of stock | `quantityInStock` ≤ 0 |
| Low stock | 0 < `quantityInStock` ≤ `minimumStockLevel` (the reorder level) |
| In stock | `quantityInStock` > `minimumStockLevel` |
| Stock value | Sum of max(qty, 0) × `unitCost`, rounded to 2 decimals |

The older inventory report counts quantity 0 as low stock as well; the dashboard does not.

## Deltas

| Field | Definition |
|---|---|
| `previous` | The same metric at the same time of day 7 days earlier (`compare: "same_time_last_week"`). For turnaround, the previous 30 days. |
| `delta` | value − previous |
| `delta_pct` | delta ÷ previous × 100, to 1 decimal. **null when previous is 0** (no division by zero). |

## Rollup: `daily_branch_metrics`

One row per branch × department (repair / inventory) × local day: jobs_created, jobs_completed,
revenue, rework_count, and overdue (counted at the end of that day, or now for today). The values
come from the same metric functions as the live numbers. Triggers on Repair and Payment refresh
the affected day at once, and a job refreshes the previous day every night at 00:30
Asia/Colombo. `/admin/dashboard/revenue-jobs` reads the series from this table.

## Scope

| Parameter | Values | Rule |
|---|---|---|
| `branch_id` | `all` or a branch id | `all` = every branch the admin may administer. A branch of another company returns 404; a branch the admin doesn't administer returns 403. |
| `department` | `repair`, `inventory`, `all` | For `inventory`, the job KPIs and the repair snapshot are null; for `repair`, the inventory snapshot and stock counts are null. Revenue is split as described above. |
