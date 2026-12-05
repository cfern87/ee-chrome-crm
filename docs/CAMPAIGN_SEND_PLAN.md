# Campaign Send Plan — priority, shares and stages

Status: **built** (2026-12-04) — `src/sendPlan.ts` (model + picker), `campaigns.ts` (sender, estimate, merge), `dashboard/SendPlanPanel.tsx` (queue card), and the composer's "Where in the queue".
Mockup: [`docs/mockups/send-plan.html`](mockups/send-plan.html) — open it in a browser; it runs the proposed scheduler live.

## The ask

Today the send queue has one global switch (`QueueState.mode`):

- **Interleave** — round-robin, one message per running campaign per turn.
- **One at a time** — oldest-started campaign drains first, then the next.

The user's examples:

1. Send **two messages from campaign A for every one from B**.
2. Let a **group of campaigns interleave**, and hold another campaign until that group is **done**.
3. **Choose the order** in sequential mode (today it's fixed to start time).

These are three faces of one missing thing: the queue has no *structure*. It's a flat set with one rule for all of it.

---

## The discussion

Four roles, argued separately, then reconciled.

### Senior marketing engineer (what campaigns actually need)

> "Priority" in outreach is never one number. I need three different knobs, and they mean different things:
>
> - **Share** — *how much of the send budget* a campaign gets while it's competing. The account's pace is fixed (Facebook rate-limits the account, not the campaign), so weighting is about *dividing* the ~20 sends/hour, not speeding anything up. VIPs 2×, general list 1×.
> - **Order** — *what has to finish before what starts*. Launch announcement before the follow-up nudge. The nudge going out to someone who never got the announcement is a real mistake, not a cosmetic one.
> - **Urgency** — *this one jumps the line*. A hot "doors close tonight" message has to go now, ahead of the slow nurture drip, without me rebuilding the whole queue.
>
> Things I'd hate: having to think in percentages; a deadline campaign silently getting cut off because it was queued behind 400 nurture messages; a pause on one campaign (to fix a typo) letting the *next* campaign start early and break my order.
>
> Nice later, not now: per-campaign daily caps, send windows ("only 9–5"), A/B splits.

### Software engineer (what the scheduler can carry)

> The scheduler is already the right shape: one pure `pickNext(campaigns, queue)` and one sender lease. Anything we add must stay **pure, deterministic and replayable**, because `estimateCompletion` replays the picker to produce ETAs — and today it re-implements the pick logic a second time. That duplication is the design flaw to fix *first*: one picker function, called by both the sender and the estimator, so the ETA can never disagree with what actually sends.
>
> Model proposal — two levels, no more:
>
> - The queue holds an ordered list of **stages**. Only the **earliest stage that has sendable work** sends. That one rule covers "group before other" (two stages), "sequential order" (one campaign per stage, or an *in order* stage), and "jump the line" (put it in a stage at the top — it preempts immediately).
> - Inside a stage, a **mix**: `share` (weighted interleave) or `in order` (rank order, drain one then the next).
> - Weighted interleave uses **smooth weighted round-robin** (the nginx algorithm). 2:1 gives `A B A A B A`, not `A A B A A B` — spread out, deterministic, and its state is one integer per campaign. Equal shares degrade exactly to today's round-robin.
>
> Storage, given cross-machine sync:
> - Stage list (`id, name, mix, holdOnPause`) is **CONTROL** on `QueueState` → last-write-wins on `controlUpdatedAt`, same as `mode` today.
> - A campaign's placement (`stageId, share, rank`) is **also CONTROL**, in the same `plan` on the queue. *(As built. The first idea was to keep it on the campaign, but the sender re-stamps a campaign on every send, so a reorder made on another machine would lose to its next cursor move. The sender never writes control.)* A campaign made on another machine, or pointing at a deleted stage, falls into the **last stage**. Nothing can be "lost from the plan."
> - Smooth-WRR credits are **PACING** (sender-owned). Losing them only resets fairness for a few sends — harmless.
> - `rank` is a fractional number so a drag writes one campaign, not the whole list.
>
> Back-compat: `mode: 'interleave'` ≡ one stage, share mix, all shares 1. `mode: 'sequential'` ≡ one stage, in-order mix, rank = start time. We keep writing `mode` (derived from stage 1's mix) so an older build holding the lease on another machine still does something sensible during rollout.
>
> Pushback: no nesting (groups-in-groups). Two levels covers all three examples; nesting multiplies UI and merge complexity for a case nobody has asked for.

### UX designer (how it should feel)

> Users don't want a "priority system", they want to *see the next twenty messages* and nudge them. So the centerpiece is a **"Next up" strip**: the next ~30 sends as coloured chips, recomputed live as you drag or change a share. Weights become visible (`● ● ○ ● ● ○`) instead of abstract.
>
> The queue card becomes a **Send plan**: stages stacked top to bottom with a "then" connector between them. Each campaign row: drag handle, name, remaining, a **share stepper** (`− 2× +`) with the resulting % of the stage, and its ETA. Stage header: name, a two-way toggle **Mix by share / In order**, and its ETA.
>
> Progressive disclosure is non-negotiable — most users have one or two campaigns:
> - **One stage = today's card.** Same "Interleave / One at a time" buttons (they're now just the stage-1 mix). Shares stay hidden behind "Adjust shares".
> - "**+ Add a stage**" is the only door into stages.
> - Every drag has a non-drag twin (a "Move to…" menu per row) for keyboard and touch.
>
> Guard rails shown *in place*, not in a modal: a campaign with a stop time that will be cut off by what's ahead of it gets a red line — "*5 of 25 won't send before 6:00 PM*" — with a one-click **Move up**. A stage that's holding later stages because something in it is paused says so, with **Let later stages go**.
>
> In the composer, one new control: **"Where in the queue"** — *Send next* (new stage at the top) · *Join "Launch week"* · *After everything* (default). Plus the share stepper when joining a share-mixed stage.

### Project manager (what ships, in what order)

> Scope check against the three asks: share = example 1, stages = example 2, in-order mix + drag = example 3. "Send next" is the urgency case the marketer raised and costs almost nothing once stages exist. Everything else (caps, windows, A/B, nesting) is out of v1.
>
> Phasing — each phase is shippable on its own:
>
> | Phase | What | Visible change |
> |---|---|---|
> | 1 | One pure `planPick()` shared by sender + estimator; stage/share/rank model; migration from `mode`; merge rules; unit tests (2:1 sequence, stage gating, preempt, hold-on-pause, deleted stage, migration both ways) | None — behaviour identical to today with the migrated plan |
> | 2 | Send plan card: stages, share stepper, drag + "Move to…", Next-up strip, cut-off warnings | The feature |
> | 3 | Composer "Where in the queue"; automations get a default placement | Placement at creation |
>
> Risks: (a) another machine on an old build holding the lease — mitigated by keeping `mode` derived; (b) ETA drift — mitigated by the single picker; (c) the UI becoming a power-user tool that scares one-campaign users — mitigated by "one stage looks like today".
>
> Done means: each of the three examples can be set up in under 30 seconds from the queue card, and the Next-up strip matches the real send order in a harness test.

---

## Where they disagreed, and what we settled

| Question | Positions | Decision |
|---|---|---|
| A paused campaign in stage 1 — does stage 2 wait? | Marketer: *yes*, order is the point. Engineer: a forgotten pause stalls everything forever, and the queue looking idle while stuck is the worst state we have. | Per-stage **"Hold later stages while something here is paused"**, **on by default** for every stage (it only matters once there are two). When holding, the stage says so with **Let later stages go**. |
| A *scheduled* campaign starts in a stage that already finished | Preempt or append? | **Preempt.** The rule is "earliest stage with work sends" — no special case. That's what makes "Send next" work. |
| Weights as numbers or percentages? | Marketer: ratios ("2 for 1"). Designer: percentages read better. | Stepper edits the **ratio** (`2×`); the row shows the **resulting %** beside it. |
| Nesting groups inside stages | Marketer: maybe someday. Engineer/PM: no. | **No** in v1. |
| Where does a new campaign go by default? | — | **Last stage**, share 1 (= today's behaviour for interleave users). |

## Scheduler rule, exactly

```
for each stage, top to bottom:
    runnable = campaigns in stage that are running, not past stopAt, with recipients left
    held     = stage.holdOnPause && some campaign in stage is paused with recipients left
    if runnable is empty:
        if held: return WAIT (reason: "Stage X is holding — <campaign> is paused")
        continue
    if stage.mix == 'ordered': return lowest-rank runnable
    # smooth weighted round-robin
    for c in runnable: credit[c] += share[c]
    pick = max credit (tie → lower rank)
    credit[pick] -= sum(share[runnable])
    return pick
return IDLE
```

Pacing (gaps, batch pauses, sender lease) is unchanged and global.

## Review answers (2026-12-04)

1. **Hold on pause** — yes: on by default for stages the user creates, with "Let later stages go".
2. **"Send next"** — offered on an **already-running** campaign's row too (moves it into a new top stage), not only in the composer.
3. **Share range** — **1× to 10×**.
4. **Finished stages** — **stay, but out of the way**: a finished stage collapses to one thin line ("✓ Launch week — done 2:14 PM · 160 sent"). After **7 days** it moves under a "Show finished stages (n)" link. Dropping a campaign onto a collapsed stage reopens it, so a setup can be reused. Removing a stage stays a manual action.

### Share range (settled: 10×)

A share is "how many messages this campaign sends for each one a 1× campaign sends." The stepper needs a top limit. At **5×** the most lopsided mix is 5 to 1 (≈83% / 17%); at **10×** it's 10 to 1 (≈91% / 9%). Proposal: **1× to 10×** — it costs nothing, and anything more lopsided than 10 to 1 is better expressed as a separate stage.
