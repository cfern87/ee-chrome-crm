# Follow-ups screen redesign

A design review held in three roles — UX designer, daily user, product manager —
against what the product already does. These are simulated roles used to test
the design, not research with real users.

## How the screen gets used

The CRM already knows a lot about each person: tags and funnels, custom fields,
whose turn it is (read state), when they were last messaged, a history log,
quick actions and paced campaigns. The old Follow-ups page showed almost none of
it. It was a list of titles, so every "who is this and what did we last say?"
meant leaving the page and losing your place.

## The discussion

**User.** "My morning is: what's overdue, who are these people, deal with the
easy ones, push the rest. Pushing twenty tasks one click at a time is the part
I skip, so the overdue pile only grows."

**UX.** Master and detail: list on the left, profile docked on the right, never
a modal, so the next row is always one click or one key away. Selecting and
completing must look different. The old checkbox meant "done"; with multi-select
a checkbox means "selected", and "done" becomes a round tick.

**PM.** Don't build a second contact profile that drifts from the first. Reuse
the Contacts detail in the panel. Postpone is "change the due date" — no new
snooze state, no schema change, no new permissions.

**User.** "I want to open the chats for everything I picked. But if I pick forty
I don't want forty tabs by accident." Also: "When I'm working one at a time, one
chat tab that moves along with me."

**UX.** Ask once above eight tabs. The panel gets Previous / Next and a chat
button that reuses one tab.

**User.** "Overdue and *they wrote back* is a different job from overdue and
*they never read it*."

**PM.** Add reply-state and tag filters: both are already on the contact.

**UX.** Bulk edits need Undo more than they need "are you sure?". Only delete
asks first.

**PM.** The note pointing people at Advanced search becomes a button that does
it: "View N matching contacts". It hands over the exact contacts rather than
rebuilding the filter as a query, because two task conditions in one query can
be met by two different tasks, and the count would not match the list.

## What shipped

- Due-date chips with counts; priority, tag, reply-state and text filters.
- Group by due date, contact or priority (the choice syncs between computers).
- Rows show last-messaged date, reply state, last message or notes, and how
  many other tasks that person has.
- Multi-select (Shift for a range, per group, all, all overdue) with bulk
  postpone (+N days, next Monday, any date), priority, done, delete, open chats,
  message, and view in Contacts. Undo for each.
- Side panel with the full contact profile.
- Keyboard: J/K, X, Enter, O, D, 1/3/5/7/0, `/`, Esc.

## Left out on purpose

Calendar and board views, recurring tasks, saved follow-up views, and running
quick actions from this page (use "View in Contacts", which has all of them).
