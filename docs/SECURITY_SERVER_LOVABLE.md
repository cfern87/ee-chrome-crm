# Security hardening (server side) — instructions for Lovable

Companion to `docs/SECURITY_REVIEW_2026-12-03.md`. The extension (v1.4.184 and
later) is already built against everything below and keeps working without it:
each new call answers "server not set up yet" until it exists, and the UI says so.

Paste everything below the line into Lovable. It only **adds** functions and one
table, and **edits two existing functions by one line each** (§1). §6 undoes all of it.

What is deliberately NOT here: locking "behaviour" settings (webhooks,
automations) to owners/admins on the server. Members legitimately create their
own automations. Instead, every computer holds anything a teammate changed
until someone on that computer approves it (`teamTrust.ts`). That check runs on
the computer that would act, so a teammate can't get around it.

---

## Prompt for Lovable

We are hardening Not Another Social CRM's Supabase backend. Please implement
**exactly** the names and signatures below; the Chrome extension already calls
them. Don't change anything else.

### 1. Team invites need a confirmed email (security review A4)

Today `crm_accept_invite` trusts the JWT `email` claim. If someone can sign up
with an address they don't own, they can accept that address's invite. Google
sign-ins are always confirmed; this closes the email/password path.

```sql
-- Has the caller confirmed their email address?
create or replace function public.crm_email_confirmed()
returns boolean
language sql stable security definer set search_path = public, auth
as $$
  select exists (select 1 from auth.users u
                  where u.id = auth.uid() and u.email_confirmed_at is not null);
$$;
revoke all on function public.crm_email_confirmed() from public, anon;
grant execute on function public.crm_email_confirmed() to authenticated;
```

Then **edit the existing functions**. Don't replace them, because they carry later changes:

1. In `public.crm_accept_invite(uuid)`, add this as the first statement after
   the `not signed in` check:
   ```sql
   if not crm_email_confirmed() then
     raise exception 'Confirm your email address first, then accept the invite.';
   end if;
   ```
2. In `public.crm_my_workspaces()`, in the `where` clause's invited branch,
   change `(m.status = 'invited' and m.email = crm_jwt_email() and crm_jwt_email() <> '')`
   to `(m.status = 'invited' and m.email = crm_jwt_email() and crm_jwt_email() <> '' and crm_email_confirmed())`.

Also confirm, in Supabase → Authentication → Providers → Email, that
**"Confirm email" is ON**.

### 2. Team version history and restore (security review A1 / C1)

Any member can overwrite the shared team document, by mistake or on purpose.
Keep the last 20 versions, and let an owner or admin restore one.

```sql
create table public.crm_team_store_history (
  team_id   uuid not null references public.crm_teams(id) on delete cascade,
  version   bigint not null,
  data      jsonb not null,
  saved_at  timestamptz not null default now(),
  saved_by  uuid,
  primary key (team_id, version)
);
alter table public.crm_team_store_history enable row level security;
revoke all on public.crm_team_store_history from anon, authenticated;

-- Every write to crm_team_stores is copied here; only the newest 20 are kept.
create or replace function public.crm_team_store_keep_history()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into crm_team_store_history (team_id, version, data, saved_by)
  values (new.team_id, new.version, new.data, new.updated_by)
  on conflict (team_id, version) do nothing;
  delete from crm_team_store_history h
   where h.team_id = new.team_id
     and h.version < (select min(v) from (select x.version as v from crm_team_store_history x
                                           where x.team_id = new.team_id
                                           order by x.version desc limit 20) keep);
  return new;
end $$;

drop trigger if exists crm_team_store_history_trg on public.crm_team_stores;
create trigger crm_team_store_history_trg
  after insert or update of data on public.crm_team_stores
  for each row execute function public.crm_team_store_keep_history();

-- Owner/admin: recent versions, newest first.
create or replace function public.crm_team_store_history(p_team uuid)
returns table (version bigint, saved_at timestamptz, saved_by_email text, contact_count int)
language plpgsql stable security definer set search_path = public, auth
as $$
begin
  if not crm_is_team_manager(p_team) then raise exception 'Only the team owner or an admin can see earlier versions.'; end if;
  return query
    select h.version, h.saved_at,
           (select u.email from auth.users u where u.id = h.saved_by)::text,
           (select count(*)::int from jsonb_object_keys(coalesce(h.data -> 'conversations', '{}'::jsonb)))
      from crm_team_store_history h
     where h.team_id = p_team
     order by h.version desc;
end $$;

-- Owner/admin: make an earlier version current again (as a NEW version, so
-- every member's next sync pulls it and nothing is lost).
create or replace function public.crm_team_store_restore(p_team uuid, p_version bigint)
returns void
language plpgsql security definer set search_path = public
as $$
declare v_data jsonb;
begin
  if not crm_is_team_manager(p_team) then raise exception 'Only the team owner or an admin can restore a version.'; end if;
  select h.data into v_data from crm_team_store_history h where h.team_id = p_team and h.version = p_version;
  if v_data is null then raise exception 'That version is no longer kept.'; end if;
  update crm_team_stores s
     set data = v_data, version = s.version + 1, updated_at = now(), updated_by = auth.uid()
   where s.team_id = p_team;
end $$;

revoke all on function public.crm_team_store_history(uuid) from public, anon;
revoke all on function public.crm_team_store_restore(uuid, bigint) from public, anon;
grant execute on function public.crm_team_store_history(uuid) to authenticated;
grant execute on function public.crm_team_store_restore(uuid, bigint) to authenticated;

-- Seed history with each team's current version.
insert into crm_team_store_history (team_id, version, data, saved_by, saved_at)
select team_id, version, data, updated_by, updated_at from crm_team_stores
on conflict do nothing;
```

Storage note: a team document is capped at 25 MB, so the worst case is 20 × 25 MB
per team. Real documents are far smaller. Lower the `20` if storage becomes a concern.

### 3. Incoming webhooks: retention and rate limits (security review A5 / C6)

As built, `inbound_commands.user_id` has no foreign key and finished commands are
kept forever. Their payloads hold contact names, profile URLs and message text.

```sql
-- Delete a user's tokens and commands with the account.
delete from public.inbound_commands c where not exists (select 1 from auth.users u where u.id = c.user_id);
delete from public.inbound_tokens   t where not exists (select 1 from auth.users u where u.id = t.user_id);
alter table public.inbound_commands
  add constraint inbound_commands_user_fk foreign key (user_id) references auth.users(id) on delete cascade;
alter table public.inbound_tokens
  drop constraint if exists inbound_tokens_user_fk,
  add constraint inbound_tokens_user_fk foreign key (user_id) references auth.users(id) on delete cascade;

-- Purge finished commands after 30 days. No pg_cron, so it runs from the
-- functions that are called anyway.
create or replace function public.inbound_purge_old()
returns void
language sql security definer set search_path = public
as $$
  delete from inbound_commands
   where status in ('done', 'failed', 'expired')
     and coalesce(finished_at, created_at) < now() - interval '30 days';
$$;
revoke all on function public.inbound_purge_old() from public, anon, authenticated;
```

Then **edit the existing `claim_inbound_commands`**: add `perform inbound_purge_old();`
as its first statement after the `not signed in` check.

**Rate limit in the website route** `/api/public/crm-inbox` (POST): after the token
is resolved and before the insert, refuse with HTTP 429 and
`{"error":"Too many requests for this token. Try again in a minute."}` when this
token already created **60 or more commands in the last 60 seconds**:

```sql
select count(*) from inbound_commands where token_id = $1 and created_at > now() - interval '60 seconds';
```

### 4. Website sign-in page: echo the nonce (security review A3) — optional but recommended

The extension now opens `https://notanothersocialcrm.com/extension-auth?nonce=<32 hex>`
and only accepts a session handed back within 15 minutes of that. Please make
the `/extension-auth` page read the `nonce` query parameter and include it in the
message it already sends:

```js
chrome.runtime.sendMessage(EXTENSION_ID, {
  type: 'CRM_EXTENSION_SESSION',
  payload: { ...session, nonce: new URLSearchParams(location.search).get('nonce') || undefined },
});
```

The extension already handles both: no nonce works within the 15-minute window,
and a nonce that doesn't match is refused.

Also: the extension no longer accepts sessions from `notanothersocialcrm.lovable.app`.
Sign-in must happen on `notanothersocialcrm.com` (or `www.`).

### 5. Acceptance checks (please run before telling me it's done)

1. As a signed-in user with an **unconfirmed** email, `select crm_accept_invite('<team>')`
   fails with "Confirm your email address first".
2. Write to a team twice through `crm_team_store_put`; `select * from crm_team_store_history(<team>)`
   as the owner lists both versions, newest first. As a plain member it raises.
3. `select crm_team_store_restore(<team>, <older version>)` as the owner bumps
   `crm_team_stores.version` by 1 and its `data` equals the older version's.
4. 61 POSTs to `/api/public/crm-inbox` with one token inside a minute: the 61st gets 429.
5. Deleting a test user removes their `inbound_tokens` and `inbound_commands` rows.

## 6. Rollback

```sql
drop trigger if exists crm_team_store_history_trg on public.crm_team_stores;
drop function if exists public.crm_team_store_keep_history();
drop function if exists public.crm_team_store_history(uuid);
drop function if exists public.crm_team_store_restore(uuid, bigint);
drop table if exists public.crm_team_store_history;
drop function if exists public.inbound_purge_old();
alter table public.inbound_commands drop constraint if exists inbound_commands_user_fk;
alter table public.inbound_tokens   drop constraint if exists inbound_tokens_user_fk;
-- Then remove the one-line edits from crm_accept_invite, crm_my_workspaces and
-- claim_inbound_commands, and drop public.crm_email_confirmed().
```
