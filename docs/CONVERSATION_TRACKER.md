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

## v1.5 changes (2026-12-10) — same four roles

**Goals reached by conditions.** A goal step can carry conditions — the same
builder as Contacts' advanced search (tags, fields, dates, "in saved search").
Matching never moves anyone by itself (*marketer*: a conversion must be
defined, and a stray tag must not inflate it). People in the flow who match and
haven't been moved there are proposed for a one-click **Confirm** / **Not yet**:

* in the Messenger panel, as a banner at the top that only exists while there
  is something to confirm — the same pattern as the "name changed" notice, so
  no new space (*UX designer*; *salesperson*: confirm where you're already
  working);
* on the flow canvas — the goal card says "N to confirm", the toolbar has
  "🏁 N goals to confirm", and the goal's inspector lists them with
  Confirm / Not yet / Confirm all (*ManyChat exec*: the builder is the report).

"Not yet" is remembered per contact and goal (`ContactTrack.notYet`), off the
capped event log so it can't fall off. Settled contacts (at a goal or exit) are
never proposed. Code: `goalsToConfirm` in `src/tracker.ts`.

**Templates are made lazily.** v1 created an empty template for every new
message step (new flow, "+ Message", "＋ New message step", "add it to the
flow" in the panel and contact card). Linking the step to an existing template
or never writing its text left that empty template in the library for good —
the library filled with "Flow · New message" entries nobody used.

* Root cause: the step and its template were created together, before the
  user had chosen between writing new text and reusing a template.
* Fix: a message step is created with **no template**. One is made only when
  its text is first saved ("Save as this step's message", disabled while
  empty), or the step is linked to an existing template — no new one at all.
* Clean-up: `sweepFlowTemplates` runs with every flow save and flow delete and
  removes templates that are flow-made, empty in every version, linked from no
  step and referenced nowhere else in settings. Templates with text, and the
  user's own templates, are never removed. The empties v1 left behind go on the
  next edit of any flow.

**Cards show the whole message** (no 2-line clamp, in the panel too); card
height is estimated from the text so the arrows still line up. The
"+ Add a response" link on cards is gone — responses are added in the
inspector, which a click on the card opens anyway. The page is now full width
(it sat in the dashboard's centred 1100 px column, leaving an empty band on
the left).

## v1.5.217 (2026-12-10) — goal cards replaced by conversion marks

The user noticed goal cards "aren't connected to anything in the sequence".
Correct: a goal only counted when someone *arrived* on its card, through a
response arrow or by hand, so "+ Goal" made a card that sat unconnected, and
the conditions added in v1.5.216 were a second route that ignored the
sequence entirely. In a real conversation a conversion is something that
*happens* — an answer ("yes, book it") or something you send ("here's your
booking link") — not a place.

Conversion is still the point of the tracker (*marketer*: every "converted
after", objection "still converted" and per-version ✓ depends on it), so the
concept stays and the card goes:

| Converted when… | Where it's set | Recorded |
|---|---|---|
| they give a response marked **🏁 Counts as converted** | response in the step inspector; also when adding an answer from the panel / contact card | on `trackerRespond` |
| you send a message marked **🏁 Sending this means they converted** | message step inspector | on `trackerSent` (panel send, Mark sent, actions) |
| they match the flow's **Also converted when…** conditions | Conversion panel (canvas, nothing selected) | only after **Confirm** (Messenger banner or Conversion panel) |
| you say so | **🏁 Mark converted** in the panel / contact card (Undo for hand marks) | `trackerConvert` / `trackerUnconvert` |

* `ContactTrack.converted` stores the time; `convertedAt` also reads the log,
  so marking a response as converting later counts everyone who already gave
  it (*marketer*: definitions can change without losing history).
* Converted contacts stay at their step — the canvas keeps showing where they
  were when it happened (*ManyChat exec*: the builder is the report).
* Migration (`normalizeTracker`): goal cards are removed; responses that led
  to one become converting responses; their conditions become the flow rule
  (any of them); their ids go to `Tracker.legacyGoals` so people who reached
  one under v1 still count, shown on the People board as "Converted
  (finished)". Exit cards stay — "not a fit" really is an end point.

## v1.5.220 (2026-12-11): enroll, split tests, {a|b}

**Enroll in conversation flow** (action step `trackerEnroll`) puts someone at
the flow's start *and* sends its first message. "Place in flow" followed by
"Send their next flow message" never did this in one action: every step reads
the contact as they were when the action started, so the second step saw
someone who wasn't in the flow. Enrolling is all or nothing. Anyone already in
the flow, with no chat link, or where the opener has no text is left alone, so
a repeated run never messages anyone twice.

**Split tests.** A message step can send several different messages
(`TrackerNode.variants`, up to 6), each its own template with its own
revisions. Responses are shared: the step is still one question in the flow.

* Who gets which is worked out from the contact's id (`chooseVariant`), not
  rolled, because the campaign, the record of the send and the panel preview
  each ask separately and must agree, on any computer. It is an even split, and
  adding or stopping a message doesn't reshuffle the others.
* A send records its message in `tx.a`. Absent means message A, so sends from
  before the split count for A. Version ids repeat between templates, so
  version stats are keyed by message too.
* Per message: sent, replied, ✓ / ✗ / ⚠, converted after. If someone was sent
  two, the answer and the conversion go to the one they had last.
* `splitVerdict` stays "too early" until each message has 30 sends, and only
  names a leader on positive answers when the gap is beyond chance (z ≥ 1.96).
* A message that has gone out can be turned off, not removed.

**{a|b}** already worked in flow messages sent by actions; the Messenger panel
typed the braces literally. `renderForContact` now picks the wording, seeded so
redraws don't change it and what is inserted is what was shown. The contact
card shows, copies and sends the rendered text too. The flow editor explains
the syntax and flags mistakes.

Not built: different follow-up steps per split-test message; a per-run limit
on enroll (a run queues everyone who matches, at the normal sending pace).

## v1.5.222 (2026-12-12): link by dragging, one-line title bar

**Linking.** Every answer row ends in a dot. Drag it to a card and the answer
leads there (`linkResponse`). An answer with no next step, dropped on empty
canvas, gets a new message at that spot. One that already leads somewhere is
left alone there, so a missed drop can't undo a link; unlinking is clicking the
arrow and pressing Unlink. The "+ New answer" row at the bottom of a card does
the same for an answer that doesn't exist yet, and asks whether it is positive,
negative or an exception, because the statistics depend on it. Linking saves
every card's shown position, so the auto layout doesn't move cards just after a
drop; "Tidy layout" goes back to it. The step panel's "then →" list still works
and is the way to link by keyboard.

**Split test button.** It was under the message editor and only appeared once
the message was saved, so it wasn't found. It is now beside the "Message"
heading on every step that isn't split yet.

**Title bar.** Flow picker (with "New flow" inside it), rename, delete and the
views, on one line. The totals are in Insights only.
