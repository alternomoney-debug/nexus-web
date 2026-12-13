-- Nexus Chat: servers. Today's #global, channels, roles and invites become the first
-- server, "Nexus", which everyone who's been let in belongs to. Anyone let in can make
-- their own server with text and voice channels and bring friends in with a server code.
-- DMs and friends stay outside servers.
-- Run it in the Nexus-chat project's SQL Editor after extras.sql and audit.sql.
-- It's safe to run more than once.

do $$
begin
  if to_regprocedure('public.has_perm(text)') is null then raise exception 'Run roles.sql first.'; end if;
  if to_regclass('public.read_state') is null then raise exception 'Run social.sql first.'; end if;
  if to_regprocedure('public.set_channel_category(text,text)') is null then raise exception 'Run extras.sql first.'; end if;
  if to_regclass('public.audit_log') is null then raise exception 'Run audit.sql first.'; end if;
end $$;

-- ============================================================ tables
create table if not exists public.servers (
  id text primary key,
  name text not null check (char_length(name) between 1 and 40),
  color text not null default '#5b9be6' check (color ~ '^#[0-9a-f]{6}$'),
  owner uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);
insert into public.servers (id, name, color) values ('nexus', 'Nexus', '#5b9be6') on conflict (id) do nothing;

create table if not exists public.server_members (
  server_id text not null references public.servers (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  is_mod boolean not null default false,
  joined_at timestamptz not null default now(),
  primary key (server_id, user_id)
);
create index if not exists server_members_user on public.server_members (user_id);

create table if not exists public.server_invites (
  code text primary key check (code ~ '^[A-Z0-9]{8}$'),
  server_id text not null references public.servers (id) on delete cascade,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  max_uses int check (max_uses is null or max_uses between 1 and 1000),
  uses int not null default 0,
  expires_at timestamptz
);

-- Every channel sits in a server. Voice channels hold voice rooms, not messages.
alter table public.channels add column if not exists server_id text not null default 'nexus'
  references public.servers (id) on delete cascade;
alter table public.channels add column if not exists kind text not null default 'text';
alter table public.channels drop constraint if exists channels_kind_check;
alter table public.channels add constraint channels_kind_check check (kind in ('text', 'voice'));
-- Channel names only have to be different inside one server.
alter table public.channels drop constraint if exists channels_name_key;
drop index if exists public.channels_name_key;
create unique index if not exists channels_server_name on public.channels (server_id, kind, name);
create index if not exists channels_server on public.channels (server_id);

-- Wrong server codes count against the same hourly limit as wrong invite codes.
alter table public.profiles add column if not exists join_tries int not null default 0;
alter table public.profiles add column if not exists join_tries_at timestamptz;

-- ============================================================ who's in, who can do what
create or replace function public.in_server(s text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_approved() and (
    s = 'nexus' or exists (select 1 from server_members m where m.server_id = s and m.user_id = auth.uid()))
$$;

create or replace function public.server_of(ch text) returns text
language sql stable security definer set search_path = public as $$
  select case when ch = 'global' then 'nexus' else (select c.server_id from channels c where c.id = ch) end
$$;

-- In Nexus, roles decide as before. In other servers the owner can do everything and
-- mods can manage channels, messages and server codes.
create or replace function public.server_perm(s text, p text) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when s is null then false
    when s = 'nexus' then public.has_perm(p)
    else public.in_server(s) and not public.is_banned() and (
      exists (select 1 from servers v where v.id = s and v.owner = auth.uid())
      or (p in ('channels', 'messages', 'invites')
          and exists (select 1 from server_members m where m.server_id = s and m.user_id = auth.uid() and m.is_mod)))
  end
$$;

create or replace function public.can_use_channel(ch text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_approved() and (
    ch = 'global'
    or (ch like 'ch-%' and exists (
      select 1 from channels c
      where c.id = ch and c.kind = 'text'
        and (c.server_id = 'nexus' or exists (
          select 1 from server_members m where m.server_id = c.server_id and m.user_id = auth.uid()))))
    or exists (
      select 1 from friendships f
      where f.status = 'accepted'
        and auth.uid() in (f.requester, f.addressee)
        and public.dm_key(f.requester_name, f.addressee_name) = ch
    ))
$$;

create or replace function public.can_pin(ch text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.can_use_channel(ch) and not public.is_banned()
    and (ch like 'dm:%' or public.server_perm(public.server_of(ch), 'messages'))
$$;

-- ============================================================ reading
alter table public.servers enable row level security;
alter table public.server_members enable row level security;
alter table public.server_invites enable row level security;
revoke all on public.servers, public.server_members, public.server_invites from anon, authenticated;
grant select on public.servers, public.server_members, public.server_invites to authenticated;

drop policy if exists "read servers" on public.servers;
create policy "read servers" on public.servers for select to authenticated using (public.in_server(id));
drop policy if exists "read server members" on public.server_members;
create policy "read server members" on public.server_members for select to authenticated
  using (user_id = auth.uid() or public.in_server(server_id));
drop policy if exists "read server codes" on public.server_invites;
create policy "read server codes" on public.server_invites for select to authenticated
  using (public.server_perm(server_id, 'invites'));

drop policy if exists "read channels" on public.channels;
create policy "read channels" on public.channels for select to authenticated using (public.in_server(server_id));

drop policy if exists "delete messages" on public.messages;
create policy "delete messages" on public.messages for delete to authenticated
  using (author_id = auth.uid()
         or (channel like 'dm:%' and public.has_perm('messages'))
         or public.server_perm(public.server_of(channel), 'messages'));

-- ============================================================ channels
create or replace function public.check_channel_name(name text) returns text
language plpgsql immutable as $$
begin
  name := lower(trim(coalesce(name, '')));
  if name !~ '^[a-z0-9][a-z0-9_-]{0,23}$' then
    raise exception 'Channel names use letters, numbers, - and _ (up to 24).';
  end if;
  return name;
end $$;

create or replace function public.create_channel(name text, topic text, server text, kind text) returns public.channels
language plpgsql security definer set search_path = public as $$
declare
  r channels;
begin
  server := coalesce(server, 'nexus');
  kind := coalesce(kind, 'text');
  if not public.server_perm(server, 'channels') then raise exception 'You don''t have permission to do that.'; end if;
  if kind not in ('text', 'voice') then raise exception 'Pick text or voice.'; end if;
  name := public.check_channel_name(name);
  if exists (select 1 from channels c where c.server_id = server and c.kind = create_channel.kind and c.name = create_channel.name) then
    raise exception 'There''s already a % channel called %.', kind, name;
  end if;
  if (select count(*) from channels c where c.server_id = server) >= 60 then
    raise exception 'A server can have up to 60 channels.';
  end if;
  insert into channels (id, name, topic, position, server_id, kind)
  values ('ch-' || substr(md5(gen_random_uuid()::text), 1, 12), name, left(trim(coalesce(topic, '')), 120),
          (select coalesce(max(position), 0) + 1 from channels c where c.server_id = server), server, kind)
  returning * into r;
  return r;
end $$;

-- The old call still makes a text channel in Nexus.
create or replace function public.create_channel(name text, topic text) returns public.channels
language sql security definer set search_path = public as $$
  select public.create_channel(name, topic, 'nexus', 'text')
$$;

create or replace function public.update_channel(id text, name text, topic text) returns public.channels
language plpgsql security definer set search_path = public as $$
declare
  r channels;
  c0 channels;
begin
  if update_channel.id = 'global' then raise exception '#global can''t be changed.'; end if;
  select * into c0 from channels c where c.id = update_channel.id;
  if c0.id is null then raise exception 'That channel is gone.'; end if;
  if not public.server_perm(c0.server_id, 'channels') then raise exception 'You don''t have permission to do that.'; end if;
  name := public.check_channel_name(name);
  if exists (select 1 from channels c where c.server_id = c0.server_id and c.kind = c0.kind
             and c.name = update_channel.name and c.id <> c0.id) then
    raise exception 'There''s already a channel called %.', name;
  end if;
  update channels c set name = update_channel.name, topic = left(trim(coalesce(update_channel.topic, '')), 120)
  where c.id = c0.id returning * into r;
  return r;
end $$;

create or replace function public.set_channel_category(id text, category text) returns public.channels
language plpgsql security definer set search_path = public as $$
declare
  r channels;
begin
  if set_channel_category.id = 'global' then raise exception '#global can''t be changed.'; end if;
  if not public.server_perm(public.server_of(set_channel_category.id), 'channels') then
    raise exception 'You don''t have permission to do that.';
  end if;
  category := regexp_replace(trim(coalesce(category, '')), '\s+', ' ', 'g');
  if char_length(category) > 24 then raise exception 'Category names can be up to 24 characters.'; end if;
  update channels c set category = set_channel_category.category
  where c.id = set_channel_category.id returning * into r;
  if r is null then raise exception 'That channel is gone.'; end if;
  return r;
end $$;

create or replace function public.set_channel_order(ids text[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  s text;
begin
  select min(c.server_id) into s from channels c where c.id = any (ids) and c.id <> 'global';
  if s is null then return; end if;
  if exists (select 1 from channels c where c.id = any (ids) and c.id <> 'global' and c.server_id <> s) then
    raise exception 'Those channels are in different servers.';
  end if;
  if not public.server_perm(s, 'channels') then raise exception 'You don''t have permission to do that.'; end if;
  update channels c set position = x.ord
  from unnest(ids) with ordinality as x(id, ord)
  where c.id = x.id and c.id <> 'global';
end $$;

create or replace function public.delete_channel(id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if delete_channel.id = 'global' then raise exception '#global can''t be deleted.'; end if;
  if not public.server_perm(public.server_of(delete_channel.id), 'channels') then
    raise exception 'You don''t have permission to do that.';
  end if;
  delete from messages m where m.channel = delete_channel.id;
  delete from read_state r where r.channel = delete_channel.id;
  delete from channels c where c.id = delete_channel.id;
end $$;

-- ============================================================ servers
create or replace function public.check_server_input(name text, color text) returns text
language plpgsql immutable as $$
begin
  name := regexp_replace(trim(coalesce(name, '')), '\s+', ' ', 'g');
  if char_length(name) < 1 or char_length(name) > 40 then raise exception 'Server names are 1 to 40 characters.'; end if;
  if coalesce(color, '') !~ '^#[0-9a-f]{6}$' then raise exception 'Pick a color.'; end if;
  return name;
end $$;

create or replace function public.create_server(name text, color text) returns public.servers
language plpgsql security definer set search_path = public as $$
declare
  r servers;
  me profiles;
begin
  select * into me from profiles where id = auth.uid();
  if me.id is null then raise exception 'Sign in first.'; end if;
  if not public.is_approved() or public.is_banned() then raise exception 'You can''t make a server right now.'; end if;
  name := public.check_server_input(name, lower(color));
  if (select count(*) from servers v where v.owner = me.id) >= 10 then
    raise exception 'You can own up to 10 servers.';
  end if;
  insert into servers (id, name, color, owner)
  values ('sv-' || substr(md5(gen_random_uuid()::text), 1, 16), name, lower(color), me.id)
  returning * into r;
  insert into server_members (server_id, user_id, is_mod) values (r.id, me.id, true);
  insert into channels (id, name, topic, position, server_id, kind) values
    ('ch-' || substr(md5(gen_random_uuid()::text), 1, 12), 'general', '', 1, r.id, 'text'),
    ('ch-' || substr(md5(gen_random_uuid()::text), 1, 12), 'lounge', '', 2, r.id, 'voice');
  return r;
end $$;

create or replace function public.update_server(id text, name text, color text) returns public.servers
language plpgsql security definer set search_path = public as $$
declare
  r servers;
begin
  if update_server.id = 'nexus' then
    if not public.is_admin() then raise exception 'Only admins can change Nexus.'; end if;
  elsif not exists (select 1 from servers v where v.id = update_server.id and v.owner = auth.uid()) then
    raise exception 'Only the owner can change this server.';
  end if;
  name := public.check_server_input(name, lower(color));
  update servers v set name = update_server.name, color = lower(update_server.color)
  where v.id = update_server.id returning * into r;
  return r;
end $$;

create or replace function public.delete_server(id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if delete_server.id = 'nexus' then raise exception 'Nexus can''t be deleted.'; end if;
  if not exists (select 1 from servers v where v.id = delete_server.id and v.owner = auth.uid()) then
    raise exception 'Only the owner can delete this server.';
  end if;
  delete from messages m where m.channel in (select c.id from channels c where c.server_id = delete_server.id);
  delete from read_state r where r.channel in (select c.id from channels c where c.server_id = delete_server.id);
  delete from servers v where v.id = delete_server.id;
end $$;

create or replace function public.leave_server(id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if leave_server.id = 'nexus' then raise exception 'Everyone stays in Nexus.'; end if;
  if exists (select 1 from servers v where v.id = leave_server.id and v.owner = auth.uid()) then
    raise exception 'You own this server. Give it to someone else or delete it.';
  end if;
  delete from server_members m where m.server_id = leave_server.id and m.user_id = auth.uid();
end $$;

-- Owners can kick anyone, mods can kick people who aren't mods.
create or replace function public.kick_member(server text, target uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  owner_id uuid;
begin
  if server = 'nexus' then raise exception 'Use a ban for Nexus.'; end if;
  select v.owner into owner_id from servers v where v.id = server;
  if target = auth.uid() then raise exception 'Use Leave server instead.'; end if;
  if target = owner_id then raise exception 'The owner can''t be kicked.'; end if;
  if not (owner_id = auth.uid()
          or (public.server_perm(server, 'channels')
              and not exists (select 1 from server_members m where m.server_id = server and m.user_id = target and m.is_mod))) then
    raise exception 'You don''t have permission to do that.';
  end if;
  delete from server_members m where m.server_id = server and m.user_id = target;
end $$;

create or replace function public.set_server_mod(server text, target uuid, value boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from servers v where v.id = server and v.owner = auth.uid() and v.id <> 'nexus') then
    raise exception 'Only the owner can pick mods.';
  end if;
  if target = auth.uid() then raise exception 'You''re the owner already.'; end if;
  update server_members m set is_mod = coalesce(value, false) where m.server_id = server and m.user_id = target;
  if not found then raise exception 'They aren''t in this server.'; end if;
end $$;

create or replace function public.give_server(server text, target uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from servers v where v.id = server and v.owner = auth.uid() and v.id <> 'nexus') then
    raise exception 'Only the owner can do that.';
  end if;
  if not exists (select 1 from server_members m where m.server_id = server and m.user_id = target) then
    raise exception 'They aren''t in this server.';
  end if;
  update server_members m set is_mod = true where m.server_id = server and m.user_id = target;
  update servers v set owner = target where v.id = server;
end $$;

-- ============================================================ server codes
create or replace function public.create_server_invite(server text, max_uses int, seconds int) returns public.server_invites
language plpgsql security definer set search_path = public as $$
declare
  r server_invites;
  pick text;
  letters constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
begin
  if server = 'nexus' then raise exception 'Everyone let in is already in Nexus.'; end if;
  if not public.server_perm(server, 'invites') then raise exception 'You don''t have permission to do that.'; end if;
  if max_uses is not null and (max_uses < 1 or max_uses > 1000) then raise exception 'Pick 1 to 1000 uses.'; end if;
  if seconds is not null and (seconds < 0 or seconds > 365 * 86400) then raise exception 'Pick a time up to a year.'; end if;
  if (select count(*) from server_invites i where i.server_id = server) >= 50 then
    raise exception 'This server has 50 codes already. Delete one first.';
  end if;
  loop
    pick := '';
    for i in 1..8 loop
      pick := pick || substr(letters, 1 + floor(random() * length(letters))::int, 1);
    end loop;
    exit when not exists (select 1 from server_invites i where i.code = pick)
          and not exists (select 1 from invites i where i.code = pick);
  end loop;
  insert into server_invites (code, server_id, created_by, max_uses, expires_at)
  values (pick, server, auth.uid(), create_server_invite.max_uses,
          case when coalesce(seconds, 0) = 0 then null else now() + make_interval(secs => seconds) end)
  returning * into r;
  return r;
end $$;

create or replace function public.delete_server_invite(code text) returns void
language plpgsql security definer set search_path = public as $$
declare
  s text;
begin
  select i.server_id into s from server_invites i where i.code = upper(trim(delete_server_invite.code));
  if s is null then return; end if;
  if not public.server_perm(s, 'invites') then raise exception 'You don''t have permission to do that.'; end if;
  delete from server_invites i where i.code = upper(trim(delete_server_invite.code));
end $$;

-- Joins the server a code belongs to and returns its id, or null for a code that doesn't work.
-- Wrong guesses are limited to 10 an hour.
drop function if exists public.join_server(text);
create or replace function public.join_server(code text) returns text
language plpgsql security definer set search_path = public as $$
declare
  me profiles;
  inv server_invites;
  r servers;
  c text := upper(regexp_replace(coalesce(code, ''), '[^A-Za-z0-9]', '', 'g'));
begin
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null then raise exception 'Sign in first.'; end if;
  if not public.is_approved() or public.is_banned() then raise exception 'You can''t join servers right now.'; end if;
  if me.join_tries_at is null or me.join_tries_at < now() - interval '1 hour' then me.join_tries := 0; end if;
  if me.join_tries >= 10 then raise exception 'Too many wrong codes. Try again in an hour.'; end if;
  select * into inv from server_invites i where i.code = c for update;
  if inv.code is null or (inv.expires_at is not null and inv.expires_at < now())
     or (inv.max_uses is not null and inv.uses >= inv.max_uses) then
    update profiles set join_tries = me.join_tries + 1, join_tries_at = now() where id = me.id;
    return null;
  end if;
  select * into r from servers v where v.id = inv.server_id;
  if exists (select 1 from server_members m where m.server_id = r.id and m.user_id = me.id) then return r.id; end if;
  if (select count(*) from server_members m where m.server_id = r.id) >= 500 then
    raise exception 'That server is full.';
  end if;
  if (select count(*) from server_members m where m.user_id = me.id) >= 100 then
    raise exception 'You''re in 100 servers already. Leave one first.';
  end if;
  update server_invites set uses = uses + 1 where server_invites.code = inv.code;
  update profiles set join_tries = 0 where id = me.id;
  insert into server_members (server_id, user_id) values (r.id, me.id);
  return r.id;
end $$;

revoke execute on function
  public.create_channel(text, text, text, text), public.create_server(text, text), public.update_server(text, text, text),
  public.delete_server(text), public.leave_server(text), public.kick_member(text, uuid), public.set_server_mod(text, uuid, boolean),
  public.give_server(text, uuid), public.create_server_invite(text, int, int), public.delete_server_invite(text),
  public.join_server(text), public.in_server(text), public.server_of(text), public.server_perm(text, text)
  from public, anon;
grant execute on function
  public.create_channel(text, text, text, text), public.create_server(text, text), public.update_server(text, text, text),
  public.delete_server(text), public.leave_server(text), public.kick_member(text, uuid), public.set_server_mod(text, uuid, boolean),
  public.give_server(text, uuid), public.create_server_invite(text, int, int), public.delete_server_invite(text),
  public.join_server(text), public.in_server(text), public.server_of(text), public.server_perm(text, text)
  to authenticated;

-- ============================================================ audit log
-- The audit log is for Nexus. What happens inside people's own servers stays out of it.
create or replace function public.audit_messages() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if auth.uid() is null then return null; end if;
  for r in
    select g.author_id, max(g.author_name) as name, min(g.channel) as ch, count(*) as n, min(g.content) as sample
    from gone g
    where g.author_id is distinct from auth.uid()
      and coalesce(public.server_of(g.channel), 'nexus') = 'nexus'
    group by g.author_id
  loop
    perform audit_add('message_delete', r.author_id, r.name, r.ch,
      jsonb_build_object('count', r.n, 'text', case when r.n = 1 then left(coalesce(r.sample, ''), 120) else '' end));
  end loop;
  return null;
end $$;

create or replace function public.audit_channels() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb;
begin
  if coalesce(to_jsonb(new)->>'server_id', to_jsonb(old)->>'server_id', 'nexus') <> 'nexus' then return null; end if;
  if tg_op = 'INSERT' then perform audit_add('channel_create', null, new.name, new.id, '{}'); return null; end if;
  if tg_op = 'DELETE' then
    delete from audit_log where action = 'message_delete' and channel = old.id and created_at = now() and actor = auth.uid();
    perform audit_add('channel_delete', null, old.name, old.id, '{}');
    return null;
  end if;
  o := to_jsonb(old); n := to_jsonb(new);
  if o->>'name' is distinct from n->>'name' then
    perform audit_add('channel_rename', null, new.name, new.id, jsonb_build_object('from', old.name));
  end if;
  if o->>'topic' is distinct from n->>'topic' then
    perform audit_add('channel_topic', null, new.name, new.id, jsonb_build_object('topic', left(coalesce(n->>'topic', ''), 120)));
  end if;
  if coalesce(o->>'category', '') is distinct from coalesce(n->>'category', '') then
    perform audit_add('channel_category', null, new.name, new.id, jsonb_build_object('category', coalesce(n->>'category', '')));
  end if;
  return null;
end $$;

-- ============================================================ live updates
do $$
declare t text;
begin
  foreach t in array array['servers', 'server_members'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

select 'servers ready' as done;
