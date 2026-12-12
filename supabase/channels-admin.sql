-- Nexus Chat: text channels and admin tools. Paste this whole file into the
-- Supabase SQL editor for the Nexus-chat project and run it once. Safe to re-run.

-- ============================================================ text channels
-- #global keeps the id 'global'. New channels get ids like 'ch-1a2b3c4d5e6f', so
-- renaming a channel never moves its messages or files.
create table if not exists public.channels (
  id text primary key check (id = 'global' or id ~ '^ch-[0-9a-f]{12}$'),
  name text not null unique check (name ~ '^[a-z0-9][a-z0-9_-]{0,23}$'),
  topic text not null default '' check (char_length(topic) <= 120),
  position int not null default 0,
  created_at timestamptz not null default now()
);
insert into public.channels (id, name, topic, position)
values ('global', 'global', 'Everyone on Nexus', 0)
on conflict (id) do nothing;

-- Everyone signed in can read and post in every text channel; DMs stay between friends.
create or replace function public.can_use_channel(ch text) returns boolean
language sql stable security definer set search_path = public as $$
  select ch = 'global'
    or (ch like 'ch-%' and exists (select 1 from channels c where c.id = ch))
    or exists (
      select 1 from friendships f
      where f.status = 'accepted'
        and auth.uid() in (f.requester, f.addressee)
        and public.dm_key(f.requester_name, f.addressee_name) = ch
    )
$$;

create or replace function public.create_channel(name text, topic text) returns public.channels
language plpgsql security definer set search_path = public as $$
declare
  r channels;
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  name := lower(trim(coalesce(name, '')));
  if name !~ '^[a-z0-9][a-z0-9_-]{0,23}$' then
    raise exception 'Channel names use letters, numbers, - and _ (up to 24).';
  end if;
  if exists (select 1 from channels c where c.name = create_channel.name) then
    raise exception 'There''s already a #% channel.', name;
  end if;
  insert into channels (id, name, topic, position)
  values ('ch-' || substr(md5(gen_random_uuid()::text), 1, 12), name, left(trim(coalesce(topic, '')), 120),
          (select coalesce(max(position), 0) + 1 from channels))
  returning * into r;
  return r;
end $$;

create or replace function public.update_channel(id text, name text, topic text) returns public.channels
language plpgsql security definer set search_path = public as $$
declare
  r channels;
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  if update_channel.id = 'global' then raise exception '#global can''t be changed.'; end if;
  name := lower(trim(coalesce(name, '')));
  if name !~ '^[a-z0-9][a-z0-9_-]{0,23}$' then
    raise exception 'Channel names use letters, numbers, - and _ (up to 24).';
  end if;
  if exists (select 1 from channels c where c.name = update_channel.name and c.id <> update_channel.id) then
    raise exception 'There''s already a #% channel.', name;
  end if;
  update channels c set name = update_channel.name, topic = left(trim(coalesce(update_channel.topic, '')), 120)
  where c.id = update_channel.id returning * into r;
  if r is null then raise exception 'That channel is gone.'; end if;
  return r;
end $$;

-- Sets the order of the channels under #global (which always stays on top).
create or replace function public.set_channel_order(ids text[]) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  update channels c set position = x.ord
  from unnest(ids) with ordinality as x(id, ord)
  where c.id = x.id and c.id <> 'global';
end $$;

-- Deletes a channel and every message in it. Its files expire on their own.
create or replace function public.delete_channel(id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  if delete_channel.id = 'global' then raise exception '#global can''t be deleted.'; end if;
  delete from messages m where m.channel = delete_channel.id;
  delete from channels c where c.id = delete_channel.id;
end $$;

alter table public.channels enable row level security;
grant select on public.channels to authenticated;
drop policy if exists "read channels" on public.channels;
create policy "read channels" on public.channels for select to authenticated using (true);

revoke execute on function public.create_channel(text, text), public.update_channel(text, text, text),
  public.set_channel_order(text[]), public.delete_channel(text) from public, anon;
grant execute on function public.create_channel(text, text), public.update_channel(text, text, text),
  public.set_channel_order(text[]), public.delete_channel(text) to authenticated;

-- ============================================================ admin tools
alter table public.profiles add column if not exists timeout_until timestamptz;
alter table public.profiles add column if not exists voice_muted boolean not null default false;
alter table public.profiles add column if not exists voice_kick timestamptz;

-- Timed-out people can't post, react or send friend requests, same as banned ones.
create or replace function public.is_banned() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select banned or coalesce(timeout_until > now(), false) from profiles where id = auth.uid()), true)
$$;

-- The person an admin action is aimed at. Admins can't act on other admins.
create or replace function public.mod_target(target text) returns uuid
language plpgsql stable security definer set search_path = public as $$
declare
  t profiles;
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  select * into t from profiles where username_key = lower(trim(coalesce(target, '')));
  if t.id is null then raise exception 'No one is called %.', target; end if;
  if t.is_admin then raise exception '% is an admin, so that doesn''t work on them.', t.username; end if;
  return t.id;
end $$;

-- seconds = 0 ends a timeout early. Longest is 28 days.
create or replace function public.set_timeout(target text, seconds int) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  who uuid := public.mod_target(target);
  t_until timestamptz;
begin
  if seconds is null or seconds < 0 or seconds > 28 * 86400 then raise exception 'Pick a time up to 28 days.'; end if;
  t_until := case when seconds = 0 then null else now() + make_interval(secs => seconds) end;
  update profiles set timeout_until = t_until where id = who;
  return t_until;
end $$;

create or replace function public.set_voice_mute(target text, value boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  who uuid := public.mod_target(target);
begin
  update profiles set voice_muted = coalesce(value, false) where id = who;
end $$;

create or replace function public.kick_from_voice(target text) returns void
language plpgsql security definer set search_path = public as $$
declare
  who uuid := public.mod_target(target);
begin
  update profiles set voice_kick = now() where id = who;
end $$;

-- Deleted accounts can leave their messages behind, shown under their old name.
alter table public.messages alter column author_id drop not null;
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.messages'::regclass and contype = 'f'
      and conkey = array[(select attnum from pg_attribute where attrelid = 'public.messages'::regclass and attname = 'author_id')]
  loop
    execute format('alter table public.messages drop constraint %I', c);
  end loop;
end $$;
alter table public.messages add constraint messages_author_id_fkey
  foreign key (author_id) references public.profiles (id) on delete set null;

-- Deletes the account (sign-in, profile, friends, reactions). Returns their old
-- profile picture so the site can remove it from storage.
create or replace function public.delete_user(target text, keep_messages boolean) returns text
language plpgsql security definer set search_path = public, auth as $$
declare
  who uuid := public.mod_target(target);
  pic text;
begin
  select avatar into pic from public.profiles where id = who;
  if not coalesce(keep_messages, true) then
    delete from public.messages where author_id = who;
  end if;
  delete from auth.users where id = who;
  delete from public.profiles where id = who;
  return coalesce(pic, '');
end $$;

revoke execute on function public.mod_target(text), public.set_timeout(text, int), public.set_voice_mute(text, boolean),
  public.kick_from_voice(text), public.delete_user(text, boolean) from public, anon;
grant execute on function public.set_timeout(text, int), public.set_voice_mute(text, boolean),
  public.kick_from_voice(text), public.delete_user(text, boolean) to authenticated;

-- ============================================================ live updates
-- Channel changes and admin actions reach everyone right away.
alter table public.channels replica identity full;
do $$
declare t text;
begin
  foreach t in array array['channels', 'profiles'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

select 'channels and admin tools ready' as result;
