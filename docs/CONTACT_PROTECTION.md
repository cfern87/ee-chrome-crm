# Contact protection: campaigns that don't talk over a reply

Status: design agreed 2026-12-15, built in v1.5.228. Code: `packages/extension/src/contactPolicy.ts`
(pure rules), `background.ts` (queue wiring), `content.ts` (send-time check),
`dashboard/Campaigns.tsx` + `dashboard/ContactProtection.tsx` (UI).

## The problem

Several campaigns can run at once and all feed one send queue. A contact in two
of them can get campaign A's message, reply, and then get campaign B's message
with no answer to their reply. That reads as "you ignored me" and damages trust
with them.

What guarded against overlap before this change, and what each guard missed:

| Guard | Catches | Misses |
|---|---|---|
| Composer overlap warning (`pendingRecipientIndex`) | Someone still waiting in another live campaign | Someone that campaign already **sent** to; anything after creation |
| `skipAlreadyQueued` | The same message queued twice | A different message |
| Automations skip queued contacts | Automation vs. live campaign | Someone already sent to |
| Skip if unread (opt-in) | Unread last message | **Read and replied**: the receipt on ours is "read", so it sends |

## The table

The earlier pass covered three angles: UX ("never talk over a reply"), sales
("a reply ends the campaign for that person") and CEO ("contacts belong to the
account; one policy, enforced in the queue"). This pass adds a senior software
engineer (SWE) and a senior test developer (SDET) to turn those into something
buildable and testable.

### Where the rule lives

**SWE:** Enforce it in exactly two places. Putting it in four would let them drift apart.
1. **The queue picker (background)**, using what the store already knows: a stored
   "they responded" observation, a recent send, a higher-priority campaign
   waiting for the same person. This is cheap and never opens a thread.
2. **The send itself (content script)**, which opens the thread anyway. It looks
   at whose message is last before typing anything. `threadTurnState` already
   answers that question for the passive observers. This check is the only one
   that sees a reply the store doesn't know about yet.

Both call into one pure module, `contactPolicy.ts`, so the rules can be tested
without Chrome.

**SDET:** Then a test suite can pin the rules exhaustively, because the
wiring has to stay thin. I want one table-driven test per rule and one
end-to-end queue test per source (campaign, automation, resend, webhook).

### How a hold is stored

**SWE:** A held recipient stays `status: 'pending'` and gets a `hold` field:
`{ reason, since, until? }`. I rejected adding a new `RecipientStatus` because:
- every status switch in the codebase (stats, merge rank, history, failure
  notices, resends) would need a new branch, and missing one is a silent bug;
- an older build on another machine would see an unknown status.

With `pending + hold`, older builds see an ordinary pending recipient. The cost
is real: an old build holding the sender lease would send a held person. Since
all machines auto-update from the Web Store within a day, we accept that and
note it here.

**SDET:** Then I need a test that `summarize`, `queueDepth`, `notSentCount` and
the merge all still treat a held recipient as pending, and a test that the hold
survives a cross-machine merge both ways.

**SWE:** `hold` is part of the recipient, so `stampCampaigns` stamps it and the
recipient-level last-writer-wins merge carries it. No new merge rule.

### The cursor

**SWE:** `cursor` means "everything before here is finished". Today, a send at
index *i* sets `cursor = i + 1`. With holds, that would jump past a held
recipient at *j < i*, which would then never be sent. After every send or hold,
the cursor is re-derived as the first index still needing work, held or not.
The picker scans from there and skips active holds.

**SDET:** Regression test: held recipient at index 0, sendable at 1 and 2.
After both send, the campaign is still running and the cursor is 0. When the
hold lifts, index 0 sends and the campaign completes.

### The rules (the policy)

Settings → Sending → **Contact protection**. Stored per workspace in
`store.settings.touchPolicy` (follows the user between machines, like the
Sending pace). Defaults are on.

| # | Rule | Default | Hold reason | Lifts when |
|---|---|---|---|---|
| R1 | **Their turn.** Their message is the last in the thread and it's recent. | on | `their-turn` | You reply (observed, or a send from the panel), you choose *Send anyway*, or after *give up after* days |
| R2 | **Conversation cool-down.** They replied in the last *reply window* and you've answered. Campaigns wait until the thread has been quiet. | 3 days quiet | `conversation` | `max(their reply, your reply) + quiet days` |
| R3 | **Touch cap.** At most one automated message per contact per window, across every campaign and automation. Your own and webhook messages count as touches. | 24 h | `cap` | `last touch + window` |
| R4 | **Priority.** The same person waits in a campaign in an *earlier* send-plan stage: that one goes first. | on (uses the send plan) | `priority` | The other campaign sends to them, or drops them |
| R5 | **Flow answer.** Their latest flow event is an answer newer than the last flow send. | on | `their-turn` | A flow send, or the R1 conditions |

"Recent" (R1, R2) = within the **reply window** (default 14 days). The window
is judged against the newest of: our last touch, their observed reply, and the
contact's last message time. It exists because many old threads end with their
"thanks!" from months ago. Without it, a re-engagement campaign would hold
half the list.

**Sales:** R2's quiet period is shorter than I'd like (I said 5–7 days), but
it's a setting.

**CEO:** A reply that gets no answer still has to end somehow, or campaigns
never finish. **Give up after** (default 14 days) turns a hold that never lifts
into a terminal skip (`errorKind: 'held'`) so the campaign can complete. It
counts as a deliberate skip, not a failure, so it doesn't trip the failure-streak
pause or the failure alerts.

### Precedence and edge cases

- Order of evaluation: **override → their-turn → conversation → priority → cap.**
  The first match wins. Holds without an end (their-turn, priority) are reported
  ahead of timed ones because they need you to act.
- **Dry runs** are evaluated like real sends (so a dry run shows what *would*
  be held). Their sends don't count as touches.
- **"Send anyway"** sets `policyOverride` on that recipient only. It skips R1–R5
  and the send-time check for that one send.
- **Webhook `message.send`** is a single, deliberate message (often
  transactional, such as "payment received"). It is **not held** by default,
  because holding would silently break existing integrations. It still counts
  as a touch for R3. `respectContactPolicy: true` in the payload opts in.
- **Manual sends from the panel** are never held: that's you answering. They
  count as touches.
- **Unknown direction** at send time (the thread never showed whose message is
  last) → **send**, and it's logged. Unlike *Skip if unread*, this check is on
  for everyone, so failing closed would turn a slow page load into a held contact.
  We poll for up to the same few seconds *Skip if unread* waits.
- **Policy off:** no holds are placed and existing holds are ignored. Turning
  it back on re-evaluates everyone.
- **Opening the thread marks their reply as seen.** The send-time check can't
  avoid opening the thread, so a person held by it may see "Seen" on their
  reply. That's why a their-turn hold creates a **Reply to …** follow-up task
  right away. The store-level R1 check holds people *without* opening the
  thread whenever the passive observers already caught the reply.

### Visible to the user (UX)

- **Waiting on you**, at the top of Campaigns: one row per their-turn hold, showing
  their name, the campaign that was about to send, how long ago, and three
  actions: *Open chat*, *Send anyway*, *Drop*.
- Recipient rows say why they're held ("Waiting on your reply", "Next message
  allowed in 18 h", "Another campaign messages them first").
- Campaign cards: "3 held". The completion estimate leaves held people out.
- Composer: the overlap warning also names people messaged within the touch
  window and people waiting on your reply, with **Leave them out**.
- Send plan: one line says earlier stages go first when someone is in both.
- Daily report: `protection: { held, theirTurn, conversation, cap, priority, gaveUp }`
  for the day.
- A held send does not count toward batch pacing. The queue moves to the next
  person after a short human-like gap (20–40 s), not the full 2–4 minutes.

## Test plan

**SDET:** Four layers. Every rule is pinned at the lowest layer that can see
it, and the layers above only prove the wiring.

### 1. Policy (pure, `contactPolicy.test.ts`)

Each rule both ways (holds / doesn't hold), plus every boundary:

- R1 their-turn: responded + recent → hold. Responded but stale (outside the
  window) → no hold. Responded, then a later manual send (`lastContactedAt >
  readStateAt`) → no R1 (falls to R2). Policy off → none. Rule off → none.
- R2 conversation: replied 2 d ago, answered 1 d ago, quiet 3 d → hold until
  answered + 3 d. Exactly at `until` → lifted. Reply outside the window → none.
- R3 cap: last automated send 2 h ago, 24 h window → `until = sent + 24h`.
  Exactly 24 h → lifted. Dry-run sends ignored. Manual `lastContactedAt`
  counts. The same campaign's own earlier send of this person counts (a
  requeue).
- R4 priority: pending in an earlier-stage campaign → hold. Same stage → none.
  Earlier campaign has them *sent* / *error* / *held by R1* → no R4 hold (R1 or
  R3 decides instead). Earlier campaign paused → still holds (it will send them).
- R5 flow answer: `rx` newer than the last `tx` → hold. A `tx` after it → none.
- Precedence: their-turn beats cap. Override beats everything.
- Give up: a their-turn hold older than the give-up days → `expired`. A timed
  hold never expires this way.
- Settings: missing, partial or garbage `touchPolicy` → defaults per field
  (same as `readPace`). Out-of-range numbers are clamped.
- `applyHolds` sets, updates and clears `hold` and reports `changed` only when
  something really changed (no churn: the same input twice → no write, so sync
  isn't triggered every tick).

### 2. Queue behaviour (pure, `campaigns` + `contactPolicy`)

- `pickNext` with an eligibility check skips held recipients but returns a later
  sendable one. With every recipient held → null. Without the check → exactly
  today's behaviour (existing `sendPlan`/`campaigns` tests unchanged).
- Cursor regression (above). `sweepFinished` never completes a campaign with
  held recipients. `nextHoldWake` = earliest `until`, capped at the re-check
  interval when only open-ended holds exist.
- Statistics: `summarize` / `queueDepth` count held as pending.
  `heldCount` and the estimate leave them out.
- Merge: a hold placed on machine A and a send on machine B: the newest
  recipient stamp wins; `sent` still beats a stale `pending + hold` at equal
  stamps (STATUS_RANK unchanged).

### 3. Behaviour across sources (scenario tests)

The exact story that started this: A sends to Jane, Jane replies (observed
`responded`), B's turn comes → B holds Jane, a "Reply to Jane" task exists,
and B moves on to the next person. Then:
- Jane answered from the panel → R2 cool-down → after 3 quiet days B sends.
- *Send anyway* → sends at once, once.
- *Drop* → terminal skip, not a failure, not counted in the failure streak.
- Two campaigns in different plan stages with Jane in both → the earlier sends
  first, and the later is held (cap) for 24 h after.
- Automation message campaign → same holds. Resend of failures → same holds.
- Webhook send → not held, counts toward the cap. With `respectContactPolicy` → held.
- Their-turn result from the content script → recipient back to `pending + hold`,
  attempts not consumed, no failure, no profile-recovery attempt
  (`shouldRecover` false), no batch-pacing count, short gap.

### 4. Design / UI (jsdom, `contactProtection.test.tsx`)

- The Waiting on you list renders only their-turn holds, newest first, with the
  three actions, and is hidden when empty.
- Recipient hold labels per reason.
- Settings section: defaults shown, edits saved through the stamped settings
  key, policy off disables the inputs.
- Composer overlap: "messaged 2 h ago" and "waiting on your reply" chips, and
  *Leave them out* removes exactly those.

### Regression guard

These existing suites cover the touched code and must stay green: `campaign*`,
`sendPlan`, `automations`, `failureStreak`, `readState`, `threadTurn`,
`dailyReport`, `settingsMerge`, `tracker`, `flowEnrollRun`, `recentSends`,
`campaignReplay`. The full suite runs at nightly deploy.
