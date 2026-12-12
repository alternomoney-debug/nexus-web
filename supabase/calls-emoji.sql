-- Nexus Chat: voice calls in DMs, and custom emoji.
-- Run this in the Nexus-chat project's SQL Editor, after roles.sql and social.sql.
-- Safe to run more than once.

do $$
begin
  if to_regprocedure('public.has_perm(text)') is null then
    raise exception 'Run roles.sql first, then this file.';
  end if;
  if to_regprocedure('public.can_use_channel(text)') is null then
    raise exception 'Run channels-admin.sql first, then this file.';
  end if;
end $$;

-- ============================================================ DM calls
-- One row per call in a DM. Pressing Call rings the other person (ringer, rang_at).
create table if not exists public.calls (
  id bigint generated always as identity primary key,
  channel text not null check (channel like 'dm:%'),
  started_by uuid references public.profiles (id) on delete set null,
  started_at timestamptz not null default now(),
  ringer uuid references public.profiles (id) on delete set null,
  ringer_name text not null default '',
  rang_at timestamptz,
  ended_at timestamptz
);
create index if not exists calls_open on public.calls (channel) where ended_at is null;

alter table public.calls enable row level security;
revoke all on public.calls from anon, authenticated;
grant select on public.calls to authenticated;
drop policy if exists "read calls" on public.calls;
create policy "read calls" on public.calls for select to authenticated
  using (public.can_use_channel(channel));

-- Start a call in a DM, or ring again in the one already going.
create or replace function public.start_call(ch text) returns public.calls
language plpgsql security definer set search_path = public as $$
declare
  r calls;
  me text;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  if ch is null or ch not like 'dm:%' or not public.can_use_channel(ch) then
    raise exception 'You can only call friends.';
  end if;
  if public.is_banned() then raise exception 'You can''t call right now.'; end if;
  select username into me from profiles where id = auth.uid();

  -- Calls nobody ended (a closed tab) stop counting after 6 hours.
  update calls set ended_at = now()
  where channel = ch and ended_at is null and started_at < now() - interval '6 hours';

  select * into r from calls where channel = ch and ended_at is null order by id desc limit 1;
  if found then
    if r.ringer = auth.uid() and r.rang_at > now() - interval '10 seconds' then return r; end if;
    update calls set ringer = auth.uid(), ringer_name = coalesce(me, ''), rang_at = now()
    where id = r.id returning * into r;
    return r;
  end if;

  if (select count(*) from calls where started_by = auth.uid() and started_at > now() - interval '1 minute') >= 4 then
    raise exception 'Slow down a little with the calls.';
  end if;
  insert into calls (channel, started_by, ringer, ringer_name, rang_at)
  values (ch, auth.uid(), auth.uid(), coalesce(me, ''), now())
  returning * into r;
  return r;
end $$;

-- Stop the ringing without ending the call (the other person said no).
create or replace function public.decline_call(call_id bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  update calls set rang_at = null
  where id = call_id and ended_at is null and ringer is distinct from auth.uid()
    and public.can_use_channel(channel);
end $$;

create or replace function public.end_call(call_id bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  update calls set ended_at = now(), rang_at = null
  where id = call_id and ended_at is null and public.can_use_channel(channel);
end $$;

revoke execute on function public.start_call(text), public.decline_call(bigint), public.end_call(bigint) from public, anon;
grant execute on function public.start_call(text), public.decline_call(bigint), public.end_call(bigint) to authenticated;

-- Calls talk over private realtime channels named call:<dm>.
-- Only the two friends in that DM can listen or send there.
do $$
begin
  if to_regclass('realtime.messages') is not null then
    execute 'drop policy if exists "nexus calls listen" on realtime.messages';
    execute $p$create policy "nexus calls listen" on realtime.messages for select to authenticated
      using (realtime.messages.extension in ('broadcast', 'presence')
        and realtime.topic() like 'call:dm:%'
        and public.can_use_channel(substr(realtime.topic(), 6)))$p$;
    execute 'drop policy if exists "nexus calls send" on realtime.messages';
    execute $p$create policy "nexus calls send" on realtime.messages for insert to authenticated
      with check (realtime.messages.extension in ('broadcast', 'presence')
        and realtime.topic() like 'call:dm:%'
        and public.can_use_channel(substr(realtime.topic(), 6)))$p$;
  end if;
end $$;

-- ============================================================ custom emoji
create table if not exists public.emojis (
  name text primary key check (name ~ '^[a-z0-9_]{2,32}$'),
  path text not null unique check (path ~ '^emoji/[0-9a-f-]{36}\.(png|webp|gif)$'),
  added_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.emojis enable row level security;
revoke all on public.emojis from anon, authenticated;
grant select on public.emojis to authenticated;
drop policy if exists "read emojis" on public.emojis;
create policy "read emojis" on public.emojis for select to authenticated using (true);

-- A new power for roles: adding and removing custom emoji.
create or replace function public.clean_perms(perms text[]) returns text[]
language sql immutable set search_path = public as $$
  select coalesce(array_agg(distinct p order by p), '{}')
  from unnest(coalesce(perms, '{}')) p
  where p = any (array['channels', 'messages', 'voice', 'timeout', 'ban', 'invites', 'emoji'])
$$;
alter table public.roles drop constraint if exists roles_perms_check;
alter table public.roles add constraint roles_perms_check
  check (perms <@ array['channels', 'messages', 'voice', 'timeout', 'ban', 'invites', 'emoji']::text[]);

create or replace function public.add_emoji(name text, path text) returns public.emojis
language plpgsql security definer set search_path = public as $$
declare r emojis;
begin
  if not public.has_perm('emoji') then raise exception 'You don''t have permission to do that.'; end if;
  name := lower(trim(coalesce(name, '')));
  if name !~ '^[a-z0-9_]{2,32}$' then raise exception 'Emoji names are 2 to 32 letters, numbers or underscores.'; end if;
  if coalesce(path, '') !~ '^emoji/[0-9a-f-]{36}\.(png|webp|gif)$' then raise exception 'That picture didn''t upload.'; end if;
  if exists (select 1 from emojis e where e.name = add_emoji.name) then raise exception 'There''s already an emoji called :%:.', name; end if;
  if (select count(*) from emojis) >= 200 then raise exception 'Nexus can have 200 custom emoji. Remove one first.'; end if;
  insert into emojis (name, path, added_by) values (name, path, auth.uid()) returning * into r;
  return r;
end $$;

-- Returns the picture's path so the site can delete it from storage.
create or replace function public.remove_emoji(name text) returns text
language plpgsql security definer set search_path = public as $$
declare p text;
begin
  if not public.has_perm('emoji') then raise exception 'You don''t have permission to do that.'; end if;
  delete from emojis e where e.name = remove_emoji.name returning e.path into p;
  return p;
end $$;

revoke execute on function public.add_emoji(text, text), public.remove_emoji(text) from public, anon;
grant execute on function public.add_emoji(text, text), public.remove_emoji(text) to authenticated;

-- Custom emoji can be reactions too (written as :name:).
alter table public.reactions drop constraint if exists reactions_emoji_check;
alter table public.reactions add constraint reactions_emoji_check
  check (char_length(emoji) between 1 and 8 or emoji ~ '^:[a-z0-9_]{2,32}:$');

-- ============================================================ live updates
do $$
declare t text;
begin
  foreach t in array array['calls', 'emojis'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

select 'calls and custom emoji ready' as result;
