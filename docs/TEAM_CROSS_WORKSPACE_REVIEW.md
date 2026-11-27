# Cross-workspace review and test plan (2026-11-27, v1.3.147)

Prompted by the bug fixed in `28b322c`: a campaign's queued/sent history was
written to whichever workspace happened to be open, not the one the campaign
was started in. This document asks where else the same mistake lives, reviews
the product from three seats (UX designer, systems architect, senior
engineer), and proposes a test plan. **Status: the plan has been run. Every
finding in scope is fixed (the S1s first, then the rest). See §7.**
Background: [TEAM_WORKSPACES.md](TEAM_WORKSPACES.md),
[TEAM_UX_REVIEW.md](TEAM_UX_REVIEW.md).

Baseline: `npx vitest run` in `packages/extension` → 65 files, 943 tests,
all passing. **No test imports `background.ts` or `content.ts`.** Every bug
below lives in that untested glue.

---

## 1. Why the campaign bug happened: the blind spots

These are the reasoning gaps behind `28b322c`. Each one predicts more bugs, and
section 2 lists the ones found.

| # | Blind spot | What it looks like in code |
| --- | --- | --- |
| B1 | **"The store" means the open workspace.** Most of the codebase grew up with one store. `loadStore()` / `mutateStore()` / `saveStore()` take no workspace argument, so any code that runs *later* than the click that started it (an alarm, a queue tick, a send that finishes minutes later, an inbound poll) silently binds to whatever is open *then*. | 40+ bare `loadStore()` / `mutateStore()` calls in `background.ts`. |
| B2 | **The UI's context is not the background's context.** The dashboard knows `store.workspace`. The background re-derives it with `getActiveWorkspaceId()` when the message arrives, which may be a different moment, a different tab, or (with queue sync) a different machine. | `START_CAMPAIGN` sends no `workspace`, so the background stamps whatever is active on arrival. |
| B3 | **Time-of-check vs time-of-use.** A workspace check followed by an `await`, and only then a write, can land in the wrong workspace. The load-stamp guard in `saveStore` does not catch this because `mutateStore` loads and saves inside the lock, *after* the switch, so the stamp matches. | `moveContact`, `mutateStoreIn` (open-workspace branch), long automation runs, read scans. |
| B4 | **Only the open team is kept fresh.** `onAlarm` → `syncActiveTeam()` pulls just the open team. Any read of another team's cache (`loadStoreIn`) can be stale, or empty if this computer never opened that team. | Scheduled campaign audience, Sending pace, alias lookup for history. |
| B5 | **Per-person facts kept in shared data.** Read receipts, "last contacted", and the Sending pace describe *one Facebook account*. In a team they sit in the shared document and the latest writer wins. `memberChats` fixed this for chat links only. | `Conversation.readState/readStateAt/lastContactedAt`, `settings[SENDING_PACE_KEY]`. |
| B6 | **Side effects follow the open workspace, not the data.** Triggers and outgoing webhooks only run inside `mutateStore` (the open workspace). Writes into another workspace (`mutateStoreIn`, `mutateFromPage`) skip them, and events about workspace A fire the hooks configured in workspace B. | `dispatchWebhook` reads hooks from `loadStore()`. Same for `fireMessageSentTriggers`. |
| B7 | **Lifecycle of the workspace a campaign points at.** A campaign records `workspace` once. Nothing handles that workspace being deleted, merged, left, removed, made read-only, or handed to a new owner while the campaign is queued or scheduled. | `writableTarget` fails, then `console.warn` and a skip. |

---

## 2. Findings

Severity: **S1** sends to the wrong people, loses or deletes data, or leaks
data to a third party. **S2** wrong workspace's data or settings are used, or
history and triggers go missing. **S3** confusing or misleading UI, or a narrow
race.
Status: **C** = confirmed by reading the code; **P** = plausible, needs a test
to confirm.

| ID | Sev | St | Where | Scenario → result |
| --- | --- | --- | --- | --- |
| F1 | S1 | C | `background.ts` `dispatchWebhook` (≈592), callers at 2460, 2510, 2619, 2739, 2762, 2780, 2856, 2981 | A **Personal** campaign is sending while a **team** is open, so `message.sent` / `campaign.*` go to the **team's shared webhooks** carrying Personal contact names and chat URLs (data leak to the team's endpoint). The Personal hooks don't fire. The reverse also happens. `recordDeliveries` then writes receipts into the open store. |
| F2 | S1 | C | `moveContact` (368–393) | The contact is copied to the target, then `mutateStore(deleteContact)` runs on **whatever is open now**. The panel offers "Switch to X" right after a save, so if the user switches to the target first, the **just-moved copy (or a teammate's existing record) is deleted and tombstoned across the team**, and the source keeps it. `current` is also read outside the lock. |
| F3 | S1 | C | `runSearchAutomationJob`, `runUnreadAutomationJob` (≈2068), `applyAutomationActions*` (1901, 1947, 1976) | An automation run takes seconds (search) or minutes (unread scroll) and re-loads "the store" several times. If the user switches mid-run, the steps are **planned and applied in the other workspace**. Thread ids are the same person in both, so **tags, funnel moves, deletes, archives and the message campaign land on the wrong workspace's copy of the same people**. The message campaign is stamped with the new workspace (B2). |
| F4 | S1 | C | Inbound webhooks: `inboundDeps.loadStore/getSettings`, `sendInboundMessage` (2215), `runInboundAutomation` | Incoming-webhook commands run against **whichever workspace is open on the sender machine**. A Zapier `message.send` for a team contact while Personal is open gets either "not in the CRM", or (if the person is in both) a send logged to Personal, with Personal's inbound settings deciding whether it's allowed. |
| F5 | S2 | C | `fireMessageSentTriggers` (493) via 2625 / 2769 | "Message sent" actions are looked up in the **open** workspace. A team campaign sent while Personal is open fires Personal's actions on Personal's copy of the contact, and the team's actions never fire. |
| F6 | S2 | C | `resolveChatUrl` (1039), `resolveProfileUrl` (1065) | A campaign send reads the contact's current chat/profile URL from the open store. A URL corrected in the campaign's workspace is ignored, and the other workspace's copy (which may be a different member's e2ee thread) can be used instead. Profile-recovery fallback is weakened the same way. |
| F7 | S2 | C | `teamService.onAlarm` → `syncActiveTeam` only; `loadStoreTeam` (1421) | **Scheduled team campaign** on a machine where that team isn't open (or was never opened, e.g. the sender-lease machine): the audience is resolved from a **stale or empty cache**, giving 0 or wrong recipients, and the campaign is marked started. The Sending pace falls back to defaults or stale values. History aliases miss contacts added since. |
| F8 | S2 | C | `pace.ts` + `settingsPaceFor` (2869) | The Sending pace is a **per-workspace setting**, but it protects a **per-Facebook-account** rate limit. (a) Any team member editing the team's pace changes how fast **every member's** queued team campaigns send ("applies live", `f79f7ab`). (b) One person's queue interleaves Personal and team campaigns at different paces, so the account's real send rate isn't what either setting says. |
| F9 | S2 | C | `Conversation.readState/readStateAt/lastContactedAt` in shared team doc; `noteReadState` (content 4575), `applyScanReport` (1487) | Member A's read receipt (A's thread) overwrites the shared field, and member B's "needs response" / unread searches, unread automations and tiles then show **A's conversation state as B's**. A bulk scan finishing after a switch writes observations into the newly open workspace (B3). |
| F10 | S2 | C | Lifecycle (B7): `mutateStoreIn`, `logCampaignSend`, `startDueScheduled` | Owner deletes the team (merge into Personal), member leaves or is removed, or the owner's plan lapses, while a team campaign is queued or scheduled: **the messages still go out**, history is silently skipped (`console.warn`), and failure alerts are filtered to a workspace that no longer exists, so **nobody ever sees them**. After a merge-delete the history should follow the contacts to the merge target, but it doesn't. Policy question: should a removed member keep messaging team contacts at all? |
| F11 | S2 | C | `runDailyReportIfDue` (3340), `sendDailyReport` (3312) | The report config, "due" check, metrics and log all come from the open workspace. A Personal report doesn't fire on days a team stays open and fires late when Personal reopens. A team report fires only while the owner has the team open. Not listed in the documented known limits. |
| F12 | S2 | C | Triggers only in `mutateStore` (B6); `mutateFromPage`, `mutateStoreIn` | Tag-change triggers and outgoing webhooks for edits saved into a non-open workspace (panel "Save to", campaign history, moves) never fire. The same edit behaves differently depending on what's open. |
| F13 | S2 | C | `Campaigns.tsx` 2257–2261, 2188; campaign list | The campaign list shows **every workspace's campaigns, unlabelled**. A recipient row looks up `store.conversations[r.threadId]` in the **open** store, so "Edit profile URL" on a team campaign's recipient while Personal is open **edits the Personal contact** (or shows nothing). The failure report reads profile URLs from the wrong store. |
| F14 | S2 | C | `START_CAMPAIGN` payload (Campaigns.tsx 438), `startCampaign` 2949/2966 | The dashboard doesn't send the workspace it composed in, so a switch from the popup or another tab between composing and the background receiving it stamps the campaign with the wrong workspace. The recipients come from one workspace and history and pace from another (B2). |
| F15 | S2 | C | `mutateStoreIn` (329–331) | Open-workspace branch: `active` is checked, then `mutateStore` loads inside the lock, which may be held by a long write. A switch in between writes to the new workspace (B3). Same TOCTOU as F2, in the code that fixed the original bug. |
| F16 | S3 | P | `logCampaignSend` + content `markContacted` | The "sent" log is a background round-trip with a timeout, and its failure is swallowed. If the service worker is slow, the send succeeds and the history entry is lost. The contact must already exist in the campaign's workspace, so a contact **moved** after queuing loses its history. |
| F17 | S3 | P | `saveStoreIn` personal while team open | Personal written while a team is open (history, Save-to): does the Drive-dirty flag and push run? Is the dashboard's Personal load cache invalidated when switching back? Needs a test. |
| F18 | S3 | P | First write into a never-pulled team cache | `mutateStoreIn` into a team whose local cache is empty → `saveStoreTeam(previous = null)` → push with no base → `mergeStores` fallback. It must not tombstone or overwrite the server doc. Needs a test (S1 if wrong). |
| F19 | S3 | C | `withoutAlreadyQueued` | The duplicate guard ignores workspace. A Personal campaign to X with the same text blocks a team campaign to X. That's arguably right (same Facebook account sends), but it's undocumented and has no message. |
| F20 | S3 | P | Sign-out / different platform account on same browser | The active-workspace key, team caches and queued campaigns survive an account change. The queue can keep sending team campaigns for an account that isn't a member. (Already open item 4 in TEAM_UX_REVIEW.) |
| F21 | S3 | P | Ownership transfer | Automations without "Runs on" and the team daily report move runner within the 5-minute list TTL. If either the old or new owner has the team **not open**, nobody runs them (compounds the known limit). |

---

## 3. Three reviews

### 3a. UX designer

The model users have in mind: **"I'm working in a workspace, and everything I
start belongs to it."** The product mostly honours that while you're looking,
and breaks it as soon as something runs in the background.

1. **Where does this belong?** A campaign, automation run, scheduled report or
   inbound command is a commitment made *in a workspace*. Every surface that
   shows one should show **which workspace** it belongs to, with a chip on the
   campaign row, the automation run log, the failure banner and the report log
   (F13, F10, F11). Today the Campaigns list mixes them with no label.
2. **Silent skips.** "History skipped, can't write to that workspace" goes to
   the console. A user whose team was deleted, or who was removed, sees sends
   continue and contacts with no history. That needs a visible notice and a
   choice: pause, keep sending, or move the history (F10).
3. **Switching mid-task.** The switcher appears in three places (dashboard,
   popup, panel strip), and the panel actively invites a switch right after a
   save. A switch while something is running should either be safe or say what
   will happen, e.g. "An automation is running in Acme. It will finish there."
   (F2, F3).
4. **Settings that look per-workspace but aren't.** Sending pace, "Send as" and
   read state are about *your Facebook account*. In a team, showing them as
   team settings invites one member to slow down or speed up everyone
   (F8, F9). Put them under a "Your account" group, or label them "applies to
   your sends only".
5. **The same person in two workspaces** looks identical everywhere, so a
   mis-filed action is invisible. Showing the workspace on the contact details
   header (and in webhook payloads) makes mistakes noticeable.
6. **Known limits read as bugs.** "Automations only run for the open workspace"
   and the same for the daily report (F11) mean a missed run. Users will just
   see that "it didn't run". Either fix it, or show "Paused: open Acme on this
   computer to run" on the automation and the report.

### 3b. Systems architect

The core problem is that **workspace is ambient state, not a parameter.**

1. **Make the workspace explicit at the storage boundary.** `mutateStore`,
   `loadStore` and `dispatchWebhook` should take (or be wrapped by a call that
   requires) a workspace id, with "the open one" an explicit choice at the UI
   edge. Every background entry point should resolve it once, at the moment of
   intent, and carry it (campaign, automation run, scan, inbound command,
   report). `mutateStoreIn` is the right primitive. It should become the only
   way to write, and it should run triggers and webhooks for *its* workspace
   (B6, F12).
2. **Check the workspace inside the lock.** Re-check (or pin) the workspace
   inside `withStoreLock`, and give `mutateStore` an `expectWorkspace` that
   refuses on mismatch (F2, F15, F3). The existing load-stamp guard only covers
   whole-store saves from pages.
3. **Split per-account state from shared state.** Treat `readState*`,
   `lastContactedAt` (arguably), and the pace and sender settings like
   `memberChats`: keyed by actor, or kept out of the team document entirely
   (F8, F9). This is a data-model change, so it needs a migration and older
   clients must still work.
4. **Freshness contract for non-open teams.** Anything that reads a team it
   isn't viewing (scheduled start, history, pace) should `syncTeam` first, with
   a short bound, or refuse and retry (F7, F18).
5. **Workspace lifecycle events.** Deleting, merging, leaving, removal,
   read-only and transfer should be events the campaign, automation and report
   subsystems subscribe to: re-point to the merge target, pause and notify, or
   cancel (F10, F21).
6. **Background schedulers per workspace.** Automations and the daily report
   should iterate every workspace this machine may run (already possible with
   `loadStoreIn`/`saveStoreIn`) instead of only the open one. That removes a
   documented limit and F11.

### 3c. Senior software engineer

1. **The risk is all in untested glue.** `background.ts` (4,037 lines) and
   `content.ts` (5,928) have zero tests, and the pure modules are well covered.
   The bug class is "right function, wrong store". Only an integration harness
   that runs the real background handlers against two in-memory workspaces,
   with a switch at chosen moments, can catch it. `teamStorage.test.ts`
   already has most of the fake `chrome.storage`.
2. **Audit rule for review.** Every `loadStore()` / `mutateStore()` /
   `saveStore()` / `dispatchWebhook()` in the background is a question: *whose
   data is this?* Section 2 is that audit. A lint-style test that counts bare
   calls (an allow-list with reasons) would stop new ones creeping in.
3. **Same ids, different records.** Thread ids are identical across
   workspaces, so a wrong-workspace write never errors. It quietly succeeds on
   the wrong copy. Tests must put **the same contact in both workspaces with
   different tags** so a mis-filed write is visible.
4. **Swallowed errors.** `try { … } catch { /* non-fatal */ }` around history
   and logs hides F10 and F16. Keep them non-fatal for the send, but surface a
   counter or notice.
5. **Test isolation pitfalls.** `storage.ts` keeps module state
   (`activeWorkspaceSeen`, `lastKnownRev`, load cache). Tests must
   `invalidateLoadCache()` and reset the fake storage each time, and use fresh
   module instances for "two machines".

---

## 4. Feature inventory: single-team assumptions and existing coverage

"Team-aware tests" means tests that put two workspaces side by side. ✅ = has
them, ⚠️ = pure logic only, ❌ = none.

| Feature | Assumes one workspace? | Team-aware tests |
| --- | --- | --- |
| Storage load/save, stamps, stale-write guard | No (designed for it) | ✅ teamStorage (5), teamSync (8) |
| 3-way merge, tombstones, history union | No | ✅ teamMerge (19) |
| Team service: create/invite/roles/transfer/leave/delete, setupPending | No | ✅ teamService (25), team (17), TeamSettings (13) |
| Move-in / copy / merge-on-delete / backup merge | No | ✅ workspaceTransfer (10) |
| Per-member chat links, history attribution | No | ✅ memberChats (12), teamAttribution (10) |
| Messenger panel: capture, Save to, Move, workspace strip | Partly (F2) | ❌ |
| Campaigns: immediate, scheduled start, stop-at, requeue, ETA | **Yes** (F1, F5–F8, F10, F13–F16, F19) | ⚠️ failures-per-workspace only |
| Send queue, sender lease, queue sync across machines | Yes (B2, F7) | ⚠️ pure election/merge only |
| Automations: search, unread, tag-change, message sent/read/replied, runOn | **Yes** (F3, F5, F12, F21) | ⚠️ planning only |
| Quick actions / presets, "Run another action" | Yes (via mutateStore) | ⚠️ |
| Outgoing webhooks (events, preset steps, receipts) | **Yes** (F1, F12) | ❌ |
| Incoming webhooks (message.send, run automation) | **Yes** (F4) | ⚠️ inbound.ts with injected deps |
| Read state: passive, bulk scan, needs-response | **Yes** (F9) | ⚠️ |
| Daily report, dashboard tiles | Yes (F11) | ⚠️ |
| Sending pace / Send as | Yes (F8) | ⚠️ |
| Templates, saved searches, tags/funnels, fields, tasks | Fine within one store; cross-workspace refs (campaign audience, automation searchId) | ⚠️ |
| CSV import/export, plan limits, Drive sync | Personal only (F17) | ⚠️ |
| Sign-in / account change | F20 | ❌ |

---

## 5. Test plan

### Approach

Build one **workspace-contract harness**, then write a scenario per finding.
Each scenario puts **the same contact (same thread id) in Personal and in team
`acme` with different tags and settings**, triggers the operation, **switches
workspace at the dangerous moment**, and asserts on both stores, the webhooks
fired, and the triggers run. Scenarios that expose a confirmed bug are written
as `it.fails(...)` (they show the bug and flip to normal tests when it's fixed),
so the suite stays green and the gap stays visible.

### Phase 0: harness (prerequisite)

- `src/test/fakeChrome.ts`: in-memory `chrome.storage.local/sync`,
  `onChanged`, `runtime.sendMessage/onMessage`, `alarms`, `tabs` (stubbed).
  Lifted from `teamStorage.test.ts`. A `fetch` stub that records webhook POSTs
  and fakes the team RPCs (`get`/`put` with versions, membership,
  `owner_is_pro`).
- `src/test/workspaces.ts`: `seed({ personal, teams: { acme } })`,
  `switchTo(ws)`, `storeOf(ws)`, `webhookCalls()`, and a **switch injector**
  that runs a switch when the N-th `await` of a named function is hit (wraps
  `withStoreLock` / `sendViaPort`).
- Make `background.ts` importable in tests. It registers listeners at import
  time, so import it under the fake and drive it through `onMessage` (the same
  path the dashboard uses). Expose test-only hooks behind `import.meta.env.TEST`
  only where unavoidable (`processTick`, `startDueScheduled`, `runDueAutomations`,
  `pollInboundNow`).
- Fake content-script responder for `CRM_SEND_MESSAGE` that replies `ok` and
  sends `LOG_CAMPAIGN_SEND` back, with a configurable delay so a switch can
  land mid-send.

### Phase 1: regression for the fixed bug (should pass today)

1. Immediate team campaign, switch to Personal before the send, so both the
   queued and sent history land in `acme` only.
2. Scheduled team campaign starts while Personal is open, so the audience comes
   from `acme`, `logQueued` goes to `acme` and Personal is untouched.
3. Requeue a failed recipient while a different workspace is open.
4. Legacy campaign (no `workspace`) is treated as Personal.

### Phase 2: confirmed findings (expected `it.fails` today)

| Test | Finding |
| --- | --- |
| Personal campaign sends with acme open, so only Personal hooks receive `message.sent`, receipts land in Personal, and acme hooks get **nothing** | F1 |
| Move contact Personal→acme, switch to acme before the delete step, so the acme copy survives and Personal's is removed. Repeat with "already there" | F2 |
| Search automation and unread automation: switch at each `loadStore` inside the run, so every edit and the message campaign stay in the start workspace | F3 |
| Inbound `message.send` / run-automation for an acme token or contact with Personal open goes to acme (or is refused clearly), never to Personal | F4 |
| Team campaign sent with Personal open fires acme's message-sent action, not Personal's | F5 |
| Contact chatUrl edited in acme, Personal copy different, sent with Personal open, so the acme URL is used | F6 |
| Two members A and B (two fake actor sessions): A records `read`, so B's unread/needs-response search must not change | F9 |
| Daily report configured in Personal, team open all day, so it still sends at its time with Personal metrics | F11 |
| Tag added via panel "Save to acme" while Personal is open fires acme's tag-change trigger and webhooks | F12 |
| Campaigns view (render test): a team campaign's recipient row with Personal open must not edit Personal's contact; rows show the workspace | F13 |
| START_CAMPAIGN composed in acme, active switched before the message is handled, so the campaign workspace is `acme` | F14 |
| `mutateStoreIn` with the lock held by a slow write and a switch queued, so the write still lands in the requested workspace | F15 |

### Phase 3: freshness and lifecycle (B4, B7)

1. Sender machine with acme never opened (empty cache), team scheduled campaign
   due, so it pulls first, or defers and retries, never starts with 0 from an
   empty cache (F7).
2. Stale acme cache plus a teammate's new matching contact on the server,
   scheduled start includes them (F7).
3. First write into an empty acme cache, then push, so the server doc is not
   reduced and no tombstones are created (F18).
4. Team deleted with merge into Personal while a campaign is queued, then the
   next send's history lands in Personal and a notice is recorded (F10).
5. Member removed / leaves, and separately owner plan lapses (read-only), with
   a queued team campaign. Assert the behaviour the user picks (pause vs
   continue), and that it's visible, not a console line (F10).
6. Ownership transfer with automations lacking "Runs on", so exactly one machine
   runs them, never zero for more than the TTL, never two (F21).
7. Account change on the same browser with queued team campaigns (F20).

### Phase 4: pace and multi-machine (B2, B5)

1. Personal and acme campaigns interleaved with different paces, so the
   effective gap between any two sends is ≥ the stricter pace (or whatever rule
   the user picks) (F8).
2. Teammate changes acme's pace, so my queued acme campaign's pace changes only
   if that's the intended rule (F8).
3. Two simulated machines (two module instances sharing a fake Drive):
   campaign created on machine 1 in acme, machine 2 holds the lease with
   Personal open. Covers start, sends, history, webhooks and triggers. This is
   the original bug's real shape.
4. Duplicate guard across workspaces, as documented (F19).

### Phase 5: whole-product switch sweep

Table-driven: for **every background message type that writes**
(`MUTATE`, `SET_STORE`, `MOVE_CONTACT`, campaign start/requeue/stop/reschedule,
run automation/preset, read scan, webhook test, inbound poll, report test), run
it in acme, switch to Personal at each await point the injector can reach, and
assert that **Personal is byte-for-byte unchanged**. Repeat in the other
direction. This catches the B1/B3 class generically, including future
regressions.

Plus a static guard test that greps `background.ts` for bare `loadStore()`,
`mutateStore(`, `saveStore(` and `dispatchWebhook(` and fails on any call not
in an allow-list with a reason.

### Phase 6: UI render tests (jsdom works on this machine now)

- Dashboard: switch clears selection, open contact, composer, pending edits.
  Campaign rows show a workspace label. Failure banner for a deleted
  workspace's campaign is still reachable.
- Popup / panel strip: switch while a save is in flight, "Saved to X → Switch
  to X → Move" sequence (F2 from the UI side).
- TeamSettings: delete/leave with queued campaigns shows the consequence.

### Phase 7: live (you, after deploy; not in your day-to-day Chrome)

Needs two real platform accounts and the Lovable server sections applied. A
short checklist: create team, invite, both members edit one contact, read
receipts, a scheduled team campaign with Personal open on the sender machine,
delete-with-merge while queued, transfer ownership. Only after Phases 1–6 are
green.

### Done means

- Phases 0–6 are in the suite and run in `npx vitest run`.
- Every finding is either a passing test (it was fine), an `it.fails` linked to
  its F-number (a confirmed bug waiting for a fix), or a test showing the
  behaviour you chose.
- A results table added to this document: finding → test → result.

---

## 6. Decisions (made 2026-11-27)

1. **Fixes:** the S1 findings first (F1–F4). Then, at your request, F5–F7,
   F10–F14, F16 and every N finding.
2. **Removed / left / read-only team with queued campaigns (F10):** pause and
   notify. Built.
3. **Sending pace (F8):** stays per workspace (by design).
4. **Read state in teams (F9):** stays shared, as now (by design).

---

## 7. Results (run 2026-11-27, v1.3.147 + this change)

`npx vitest run` in `packages/extension`: **75 files, 1,058 passed, 0
expected-fail, 0 failed**. Before: 65 files, 943 tests. The new suite
is `src/test/`: 111 tests.

Test cases came from three role reviews (UX designer 37, systems architect 39,
senior engineer 30). They were merged and de-duplicated into the files below.

### How the suite works

- **`src/test/bgHarness.ts`** runs the real background worker. It uses an
  in-memory `chrome.*`, a fake platform server (team store get/put with
  version checks, workspace list, delete/leave) and a fake Messenger content
  script that answers sends and hands back the "sent" log. A **switch
  injector** switches workspace on the n-th storage read
  (`onRead('*', fn, n)`), right after a given key is written (`onWrite`), or
  while a webhook is being delivered.
- **Known bugs** are written as `bug(...)`, which is `it.fails`. Each one tests
  the correct behaviour, so the suite stays green while the bug stands and turns
  red the moment it is fixed (then `bug(` becomes `it(`). `XWS_STRICT=1` runs
  them as plain tests to show why each fails. None are left: every one was
  confirmed failing on its assertion first, then fixed and flipped to `it(`.
- **Ratchets:**
  - `xws.sweep.test.ts` runs 10 write paths × 10 switch points. It must leave
    the other workspace unchanged, apart from a checked-in list of known
    leaks.
  - `xws.static.test.ts` lists every bare `loadStore()` / `mutateStore()` /
    `saveStore()` / `dispatchWebhook()` in `background.ts`, with a reason for
    each.
  
  Both fail on a new entry and on a stale one, so the lists can only shrink.

### Fixed, first pass (S1)

| Finding | Fix | Tests |
| --- | --- | --- |
| F1 campaign webhooks | `dispatchWebhook(..., ws)` and `recordDeliveries(results, ws)`. All 8 campaign/message events pass `campaignWorkspace(c)`. | xws.campaigns › F1 (5) |
| F2 move deletes in the wrong workspace | `moveContact` fixes the source workspace at the start, reads it by name inside the lock, and deletes through `mutateStoreIn(from)`. | xws.contacts › F2 (5) |
| F3 automation runs drift | `AutomationRunOptions.workspace` is pinned in `startAutomation`. Every load and write in the run, its webhook steps and its message campaign use it. | xws.automations › Manual runs, sweep |
| F4 inbound commands | Each command is read against one workspace and runs pinned to it. A `message.send` whose contact is only in one other writable workspace goes there, and that workspace's "allow messages" setting applies. If the contact is in several, the command is refused and names them. | xws.automations › F4 (8) |
| F15 (needed by F2/F3) | `mutateStoreIn` resolves the workspace inside the lock and loads and saves it by name. | xws.contacts › F15 |
| N4 (side effect) | An empty workspace id now means Personal everywhere, as `campaignWorkspace` already did. | xws.contacts › N4 |
| N6 (found by the run, S1) | "Delete team, merge into…" loads and saves the merge target by name (`teamService.mergeInto`) and pushes that team (`syncOnce`) rather than "the active one". | xws.lifecycle › N6 |
| N12 (found by the run, S1) | "Create team, move my whole Personal workspace": Personal is emptied by name. Before, a switch at the wrong moment emptied (tombstoned) **the other team** instead. | xws.lifecycle › Creating a team (2) |

N6 and N12 were checked against the old `teamService.ts`: both of their tests fail
there and pass with the fix.

### Fixed, second pass (everything else in scope)

| Finding | Fix |
| --- | --- |
| F5 "message sent" actions | Triggers carry the workspace they fired in (`queueTriggeredRun(..., ws)`, keyed per workspace). A campaign send fires its own workspace's actions on its own copy. |
| F6 send-path links | `resolveChatUrl` / `resolveProfileUrl` / `recordChatUrl` / `recordResolvedThread` use the campaign's workspace. |
| F7, F16 stale or missing team copy | `freshStoreIn(ws)` pulls a team that isn't open before a scheduled start resolves its audience, and before history gives up on a contact. With no copy and no server, a scheduled start waits and retries. |
| F10 lost team | `lostWorkspace` + `pauseForLostWorkspace`: before the next send (and before a scheduled start), a campaign whose team is gone or read-only is paused, with a notice naming it and the team. Resume = send the rest without history (`workspaceLossAccepted`). "Delete and merge" re-points the team's campaigns to the merge target. Campaigns now keep `workspaceName` for this. |
| F11 schedules and the report | `runDueAutomations` and `runDailyReportIfDue` go through every workspace this computer may run (`scheduledWorkspaces`). `mayRunScheduledAutomations(job, ws)` checks the job's own workspace. The old "only the open workspace runs" limit is gone. |
| F12 writes into another workspace | `mutateStoreIn` fires that workspace's webhooks and triggers whether or not it's open. "Save to" goes through it. |
| F13 campaign cards | `WorkspaceChip` on active and past cards when the campaign isn't the open workspace's. The scheduled preview and the recipient rows (contact, "Edit profile URL", failure report) only use the open store when it's the campaign's workspace. |
| F14 START_CAMPAIGN | The dashboard composer, the bulk actions and the panel's "Add to campaign" send the workspace they were in. |
| N1 refused save | `success: false`, no webhooks, no triggers. The dashboard puts the real store back. |
| N2 refused SET_STORE | No webhook diff, no triggers. |
| N3 pace, no copy | No copy of the team → the campaign's own config, not the shipped defaults. |
| N5 report sent twice | The report's numbers and its "sent today" log both go to its own workspace by name. |
| N7 scheduled start, team gone | Paused with a reason (F10), not started as "sent to nobody". |
| N8 leave with unsynced edits | They're uploaded first. If that fails, this computer keeps its copy and the reply says so. |
| N9 dirty team not open | The minute alarm pushes every dirty team, not only the open one. |
| N10 page/popup writes | `MUTATE_STORE` (panel, dashboard, popup) and `ADVANCE_FUNNEL` say which workspace they were showing, and the background writes there by name. The old popup handlers take a top-level `workspace`. With no stamp (an older page), the fallback is the workspace open when the message arrives. The sweep now has no leaks. |
| N11 merge with an older build | `mergeCampaign` keeps `workspace` / `workspaceName` when the newer copy lacks them. |
| F9 (switch part) bulk reply check | The dashboard sends the workspace the selection was made in. The check loads that workspace's contacts and writes what it saw back there by name, even if you switch while the list scrolls. Tests: `xws.readscan` (5), and the mid-scroll switch test fails against the old code. |

### Known limits left (by design or out of scope)

- F8 pace per workspace and F9 shared read state: as decided.
- Automation run records (`facebook_crm_automation_runs`) and "already running"
  are keyed by automation id, not workspace. The same id in two workspaces
  would share one record. Copying a workspace doesn't copy automations, and
  moving one removes the source, so this shouldn't arise.
- Note: `processTick` doesn't check `nextSendAt` itself and relies on its
  callers (alarm, `kickQueue`). It's safe today, but a new caller would skip
  the pace.

### Not covered automatically

- **True two-computer queue sync** (two worker instances over a fake Drive)
  was not built: Drive needs OAuth and a big fake. Covered instead:
  - the empty or stale team copy on the sending computer (F7, F16, N3)
  - `workspace` surviving a campaign merge (N11)
- **Phase 7 live checks** with two real accounts, after deploy.
