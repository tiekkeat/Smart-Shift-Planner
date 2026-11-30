# Compensation leave

Each shift template has one earning rule: **days earned per completed duty** and **Count duties from**. For example, Weekend duty earns 1 day per completed duty, counting from 1 November 2026. Public holiday duty can earn 2 days from its own chosen date.

## Configure an earning rule

1. Open **Compensation leave → Configure earning rules**, beside **Leave applications**.
2. Choose **Set up**, **Edit**, or **Review** beside a template. Enter the leave earned per duty and one counting date. Half days are supported; the shortcuts choose Today or Start of this month.
3. Preview the leave changes. Review each engineer’s days to add/deduct and available leave after the change; expand duty details when needed.
4. Confirm and save. Completed matching duties are recalculated immediately, and future duties earn automatically after they finish. There is no separate activation step or global counting date.

Dates may be past, today, or future. Choosing 1 November includes duties starting on or after 1 November and continues into later months. The duty’s start date uses the roster timezone; an overnight duty earns only when its end time is reached. Repeated groups earn per actual occurrence, never for their outer calendar span. Cancelled duties earn nothing.

The saved shift template determines the rule. Renaming a template retains its identity. Adding a time template alone does not earn leave: configure its earning rule first. Templates without rules show **No earning rule**. Rules earn zero or positive amounts; debit corrections use admin manual adjustments.

## Existing installations

Existing dated-rule history and balances are preserved during the upgrade. An existing template shows **Review existing rule**, prefilled with the current amount and counting date. Confirm through the normal preview/save flow to apply one rule consistently to that whole template, replacing its earlier dated-rule boundaries. The preview shows any resulting additions or deductions; nothing is changed just by opening the popup.

If old rules used a historical cutoff, the proposed counting date respects that cutoff. You can choose an earlier date in the single field to include older duties. Historical leave usage and manual adjustments are retained; the app does not guess unrecorded past leave usage. Admins can record it using a negative manual adjustment when needed.

## Edit or remove a rule

Editing the amount or counting date recalculates all matching completed duties. For example, changing Weekend duty from 1 day to 0.5 days reduces two credited duties from 2 days to 1 day. Moving its counting date later removes credit from earlier duties.

**Remove** previews and reverses the template’s automatic credits, then stops future earning. Manual grants, approved leave deductions, and pending applications are retained. Removed policies cannot fall back to old dated rules. Setting up the same template again updates its existing policy and recalculates its credits, without duplicating them.

Every credit and reversal remains in history. Removing already-used credits can create negative availability; further spending is blocked until enough credit is available. Failed or stale previews never partially apply changes.

## Balances and history

The page shows a simple engineer table with **Available leave**, **Awaiting approval**, and actions. There are no summary cards. Available leave can be used for new applications; awaiting approval is held for pending requests. All amounts are days, and unused days never expire.

Admins/managers see all engineer balances; engineers see their own. **View history** opens the selected engineer’s transactions below the table. Managers/admins can add manual credit with a reason, and only admins can enter negative corrections. Viewers cannot access leave modules. Team membership is not an authorization boundary.

The worker catches up completed duties after downtime, and opening balances also reconciles earnings. Unique source records and the roster transaction lock prevent duplicate credits. Reassigning, cancelling, restoring, or changing the saved template of a duty reconciles its automatic credit. A completed roster assignment is assumed to have been worked; attendance tracking is outside this feature.

## Applying and approving

Engineers open **Leave applications → Apply for leave**. Select a range of up to 63 days, choose full or half days per weekday, enter a reason, and preview the deduction. Dates must start today or later. Saturday/Sunday and the union of subscribed public holidays are excluded. Last good holiday-feed caches remain usable after refresh failures; an unreadable feed blocks calculation until repaired.

All dates use the roster timezone. Morning is midnight–12:00, afternoon is 12:00–midnight, and a full day is midnight–midnight with an exclusive end.

Submission reserves available days. Managers/admins approve or reject pending requests. Approval converts the reservation into a deduction. Rejection or engineer withdrawal releases it. A holiday change affecting the itemized dates blocks approval: reject and resubmit with a fresh preview. Pending requests with a start date in the past can be rejected or withdrawn but cannot be approved.

Engineers can cancel an entire approved request before its first charged interval starts, with a reason, restoring the deduction. Started leave requires an admin cancellation/correction with a reason. Requests cannot be edited or partially cancelled; withdraw and resubmit to change a pending request.

Applications cannot overlap existing pending/approved leave or assigned duty. Duty must be reassigned before submitting/approving leave. Approved leave also blocks ordinary/group duty assignment, swaps, and approved-change restorations. Pending leave does not block scheduling; approval rechecks conflicts and balance.

## Session API

All routes use `/api/app/leave`, session authentication, role checks, and exact-origin validation on writes. Amounts are integer half-day units. External `/api/v1` responses are unchanged.

| Route | Purpose |
| --- | --- |
| `GET /balances` | Existing balance/reserved/available/projected fields, scoped by role; the page displays available and pending only |
| `GET /history/:engineerId` | Up to 500 latest ledger entries |
| `POST /adjustments` | Staff credit or admin debit: `{engineerId, units, reason, operationId}` |
| `GET /settings` | Admin template policies: `policies` includes `templateId`, `templateName`, `configured`, `needsReview`, `startsOn`, `units`, `revision`, and archived status. Legacy `config` and `rules` remain read-only compatibility data |
| `POST /rules/preview` | `{action: "save", templateId, startsOn: "YYYY-MM-DD", units}` or `{action: "delete", templateId}`. Returns counted duties, duty details, affected engineers, totals to add/deduct, and a fingerprint |
| `POST /rules/apply` | `{change: <same change object>, fingerprint}`; confirms and applies the preview atomically |
| `POST /preview` | Engineer application preview: `{from, to, halves: [{date, part: "am" or "pm"}]}` |
| `POST /requests` | Application preview input plus `{reason, fingerprint, operationId}` |
| `GET /requests` | Up to 500 latest applications, scoped by role |
| `POST /requests/:id/action` | `{version, action: "approve", "reject", "withdraw", or "cancel", reason}` |

Old dated-rate payloads and the separate `/rules`, `/setup-preview`, and `/activate` write routes return 409 with instructions to refresh. No separate activation is required. Rule previews are read-only; stale previews must be refreshed and reviewed again. Half-day rates are nonnegative. Manual adjustments and submissions retain UUID operation IDs; application transitions retain optimistic versions.

## Validation and deployment

Run `npm test` and `npm run build`. For MySQL row-lock checks, run `LEAVE_MYSQL_TEST=1 node --test test/leave.test.js` with DB variables pointing to a **disposable empty database**. This creates fixture data and must never run against production.

Back up the database and configuration, then deploy API, worker, and web together. The repeatable migrator adds `leave_earning_policies` without populating it or changing balances. Existing dated rules remain available for compatibility calculations until each template is confirmed. Verify migration exit 0, `/api/health`, and preserved balances. Older API/worker images do not understand single-template policies; after policy confirmation, use a forward fix or review accounting compatibility before reverting application images.
