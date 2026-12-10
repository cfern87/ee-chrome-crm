# Conversation tracker (beta)

Status: **v1 built, in review** (2026-12-09). Beta-only: hidden until
Settings → Behavior → **Beta features** is on (a synced preference, so it is on
or off on every computer at once).

## The problem

Today a sales conversation is tracked by hand: a tag per stage, a spreadsheet
for who said what, and a guess at which opener works. Nothing records *which
statement* got a yes, which got a no, and which drew an objection — so nobody
can say "the price reframe recovers 40% of 'too expensive', the old one only
15%".

## What it is

A **flow** is the conversation as it *should* go: message steps joined by the
responses that lead from one to the next, ending in a **goal** (booked, bought)
or an **exit** (not a fit). Each contact can be placed in a flow; from then on
every message sent and every response logged moves them through it, and the
flow's canvas shows how everyone is doing at every step.

```
 [Opener] ──✓ Yes──▶ [Qualify] ──✓ Yes──▶ [Pitch] ──✓ Yes──▶ (Booked call)
     │                    │                  │
     ✗ No                 ✗ No               ⚠ Too expensive ──▶ [Price reframe]
     ▼                    ▼                  ⚠ How is AI different? ──▶ [AI explainer]
  (Not now)           (Not a fit)            ✗ No ──▶ (Not now)
```

## Advice from the four roles, and what was built from it

### Senior marketer — measure statements, not stages

* **Every step is one statement** and is measured on its own: sent → replied →
  yes / no / exception, and *eventually converted* (reached a goal later).
  Reply rate and conversion are different numbers and both are shown.
  → built: per-step Sent, Reply %, ✓ / ✗ / ⚠ split, Converted-after %.
* **Revisions are A/B tests.** Editing a message must not reset its history or
  make a new template. "Create revision" adds a version to the same message;
  each send records which version went out, and each response is credited to
  the version that was last sent. → built: versions on templates, per-version
  stats on the step.
* **Objections are first-class.** A ranked objection list across the whole
  flow, with *how often the person still converted after raising it* — that is
  the number that says whether a rebuttal works. → built: Insights → Objections.
* **Conversion is defined, not inferred**: goal and exit steps are explicit.
  → built: Goal / Exit step kinds.

### UX designer — one surface, two clicks, no dead ends

* A separate **Beta** group in the left rail, so a beta feature never looks
  like a finished one. → built.
* Three views of one flow: **Flow** (canvas + inspector), **People** (who's at
  each step, whose turn it is), **Insights** (tables). → built.
* Canvas lays itself out left-to-right by depth from the start; drag a card to
  place it by hand (the position syncs). Editing happens in a side inspector,
  not stacked modals. → built.
* Outcome colours are always paired with a symbol (✓ ✗ ⚠) for colour-blind
  readers, and are the same on the canvas, the panel and the dashboard. → built.
* Logging an unknown response never dead-ends: it opens an inline "add it to
  the flow" form that ends in a plain sentence to confirm — *Add "Too
  expensive" as an exception to "Pitch", answered by "Price reframe"?* → built
  (panel and dashboard).

### ManyChat executive — the builder *is* the report

* Familiar model: message cards with their responses listed on the card like
  buttons, each response wired to the next card. → built.
* Stats live **on the canvas**: every card shows how many people are there
  now, its reply rate, and each response row shows its share. Click "now here"
  to see exactly who. → built.
* Starter flows beat a blank canvas. → built: "Sales starter" (opener →
  qualify → pitch → book, with the two objections from the brief).
* Messages are ordinary saved templates, **grouped under their flow** in the
  template library, so actions and campaigns can reuse them. → built.

### Top-performing salesperson — speed, and whose turn it is

* Logging a response must take two clicks inside Messenger, right where the
  funnels are: **✓ Positive / ✗ Negative / ⚠ Exception**. → built, under the
  funnels in the panel.
* After logging, **propose the next message immediately** and put it in the
  Messenger box rather than sending it blind — the rep personalises it, hits
  Enter, and the send is recorded against that step and version. → built
  (recorded on the real send, not on insert).
* Always show **whose turn it is**: "Your turn" (they answered, you owe the
  next message) vs "Waiting on them" (with how long). → built, in the panel,
  contact detail and People board.
* Never lose a response that doesn't fit the script: log it anyway, map it
  later. → built: a new response can be recorded with no next step yet.

## How it fits the existing pieces

| Piece | Where | Notes |
|---|---|---|
| Flow definitions | `store.settings.convTrackers` (settings collection, merges per record like actions/templates) | `src/tracker.ts` |
| A contact's place in a flow | `Conversation.trackers[flowId]` — current step, when they got there, a capped event log (60) | merges with the contact |
| Message text and versions | `MessageTemplate.versions` / `currentVersion` / `trackerId` | `body` is always the current version, so every existing reader keeps working |
| Edits from the panel | mutations `trackerPlace` / `trackerSent` / `trackerRespond` / `trackerMove` / `trackerRemove` / `trackerAddResponse` | applied by the background under its lock |
| Actions & automations | steps **Place in flow**, **Log a response**, **Send their next flow message**, **Remove from flow**; "Add to campaign" with a flow's template also records the send | beta only in the step menu |

## Deliberately left for review

1. **Search field** "Flow step is …" for saved searches (so an automation's
   source can be "everyone waiting on them at Pitch for 3+ days"). Needs
   settings threaded into `buildFields`; not done in v1.
2. Sends queued by an action are recorded when **queued**, not when the
   campaign actually delivers. Panel sends are recorded on the real send.
3. Flows live in settings; in legacy Chrome Sync mode settings is one 8 KB
   item, shared with templates and actions. Drive mode has no such ceiling.
   Large flows on Chrome Sync could hit it.
4. No per-step wait timers / reminders yet ("no reply in 3 days → follow-up").
   The People board shows the wait; follow-up automation is the next step.
5. Reporting window: all-time only (no date range filter yet).
