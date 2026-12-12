-- Nexus Chat: profile bios, pinned messages and unread counts that last between visits.
-- Run this in the Nexus-chat project's SQL Editor, after roles.sql. It's safe to run more than once.

do $$ begin
  if to_regprocedure('public.has_perm(text)') is null then
    raise exception 'Run roles.sql first, then this file.';
  end if;
end $$;

-- ============================================================ bios
alter table public.profiles add column if not exists bio text not null default '';
alter table public.profiles drop constraint if exists profiles_bio_check;
alter table public.profiles add constraint profiles_bio_check check (char_length(bio) <= 190);
grant update (bio) on public.profiles to authenticated;

-- ============================================================ pins
alter table public.messages add column if not exists pinned_at timestamptz;
alter table public.messages add column if not exists pinned_by text;
create index if not exists messages_pinned on public.messages (channel, pinned_at desc) where pinned_at is not null;

-- In a DM both people can pin. In #global and other channels it takes the Delete messages power.
create or replace function public.can_pin(ch text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.can_use_channel(ch) and not public.is_banned()
    and (ch like 'dm:%' or public.has_perm('messages'))
$$;

create or replace function public.set_pin(msg bigint, value boolean) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  ch text;
  at timestamptz;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  select channel into ch from messages where id = msg;
  if ch is null then raise exception 'That message was deleted.'; end if;
  if not public.can_pin(ch) then raise exception 'You can''t pin messages here.'; end if;
  if value then
    if (select count(*) from messages where channel = ch and pinned_at is not null and id <> msg) >= 50 then
      raise exception 'This chat has 50 pins already. Unpin one first.';
    end if;
    update messages
      set pinned_at = coalesce(pinned_at, now()),
          pinned_by = coalesce(pinned_by, (select username from profiles where id = auth.uid()))
      where id = msg
      returning pinned_at into at;
  else
    update messages set pinned_at = null, pinned_by = null where id = msg;
  end if;
  return at;
end $$;

-- ============================================================ unread counts
-- One row per person and chat: the newest message they've seen there.
-- The '*' row is where counting starts for chats they've never opened.
create table if not exists public.read_state (
  user_id uuid not null references public.profiles(id) on delete cascade,
  channel text not null,
  last_read bigint not null default 0,
  primary key (user_id, channel)
);
alter table public.read_state enable row level security;
drop policy if exists "own read state" on public.read_state;
create policy "own read state" on public.read_state for select to authenticated using (user_id = auth.uid());
grant select on public.read_state to authenticated;

create or replace function public.mark_read(ch text, upto bigint) returns void
language sql security definer set search_path = public as $$
  insert into read_state (user_id, channel, last_read)
  select auth.uid(), ch, upto
  where auth.uid() is not null and ch <> '*' and public.can_use_channel(ch)
  on conflict (user_id, channel) do update set last_read = greatest(read_state.last_read, excluded.last_read)
$$;

create or replace function public.unread_counts() returns table (channel text, unread int)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  base bigint;
begin
  if auth.uid() is null then return; end if;
  select r.last_read into base from read_state r where r.user_id = auth.uid() and r.channel = '*';
  if base is null then
    select coalesce(max(m.id), 0) into base from messages m;
    insert into read_state (user_id, channel, last_read) values (auth.uid(), '*', base) on conflict do nothing;
  end if;
  return query
    select m.channel, least(count(*), 100)::int
    from messages m
    left join read_state r on r.user_id = auth.uid() and r.channel = m.channel
    where m.id > coalesce(r.last_read, base)
      and m.author_id is distinct from auth.uid()
      and public.can_use_channel(m.channel)
    group by m.channel;
end $$;

revoke execute on function public.can_pin(text), public.set_pin(bigint, boolean),
  public.mark_read(text, bigint), public.unread_counts() from public, anon;
grant execute on function public.can_pin(text), public.set_pin(bigint, boolean),
  public.mark_read(text, bigint), public.unread_counts() to authenticated;
