-- Nexus Chat: roles and Nexus+ perks. Admins make roles, pick what each one can do,
-- and give them to people. Admins can also give Nexus+ (free perks) to anyone.
-- Paste this whole file into the Supabase SQL editor for the Nexus-chat project and
-- run it once. Safe to re-run. Needs security.sql first.

-- ============================================================ tables
-- What a role can do:
--   channels  make, rename, reorder and delete text channels
--   messages  delete anyone's messages
--   voice     kick people from voice and mute them there
--   timeout   time people out
--   ban       ban and unban people
--   invites   make invite codes and let people in
create table if not exists public.roles (
  id text primary key check (id ~ '^r-[0-9a-f]{12}$'),
  name text not null check (char_length(name) between 1 and 24),
  color text not null default '#9cc4f2' check (color ~ '^#[0-9a-fA-F]{6}$'),
  perms text[] not null default '{}' check (perms <@ array['channels', 'messages', 'voice', 'timeout', 'ban', 'invites']::text[]),
  position int not null default 0,
  created_at timestamptz not null default now()
);
create unique index if not exists roles_name_key on public.roles (lower(name));

create table if not exists public.user_roles (
  user_id uuid not null references public.profiles (id) on delete cascade,
  role_id text not null references public.roles (id) on delete cascade,
  primary key (user_id, role_id)
);
create index if not exists user_roles_role on public.user_roles (role_id);

-- Everyone who's been let in can see roles and who has them. Changes only go through the functions below.
alter table public.roles enable row level security;
alter table public.user_roles enable row level security;
grant select on public.roles, public.user_roles to authenticated;
drop policy if exists "read roles" on public.roles;
create policy "read roles" on public.roles for select to authenticated using (public.is_approved());
drop policy if exists "read user roles" on public.user_roles;
create policy "read user roles" on public.user_roles for select to authenticated using (public.is_approved());

-- ============================================================ checks
-- Admins can do everything; anyone else needs a role with that power.
create or replace function public.has_perm(p text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from user_roles ur join roles r on r.id = ur.role_id
    where ur.user_id = auth.uid() and p = any (r.perms)
  )
$$;

-- Admins, and anyone with a role that has a power, are staff.
create or replace function public.is_staff(who uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from profiles where id = who), false) or exists (
    select 1 from user_roles ur join roles r on r.id = ur.role_id
    where ur.user_id = who and cardinality(r.perms) > 0
  )
$$;

-- The person a moderation action is aimed at. Nobody acts on an admin, and
-- people with a role can't act on other people who have a role with powers.
create or replace function public.mod_target(target text, perm text) returns uuid
language plpgsql stable security definer set search_path = public as $$
declare
  t profiles;
begin
  if not public.has_perm(perm) then raise exception 'You don''t have permission to do that.'; end if;
  select * into t from profiles where username_key = lower(trim(coalesce(target, '')));
  if t.id is null then raise exception 'No one is called %.', target; end if;
  if t.is_admin then raise exception '% is an admin, so that doesn''t work on them.', t.username; end if;
  if not public.is_admin() and public.is_staff(t.id) then
    raise exception '% has a role with powers, so only an admin can do that.', t.username;
  end if;
  return t.id;
end $$;

-- ============================================================ moderation, now by role
create or replace function public.set_timeout(target text, seconds int) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  who uuid := public.mod_target(target, 'timeout');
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
  who uuid := public.mod_target(target, 'voice');
begin
  update profiles set voice_muted = coalesce(value, false) where id = who;
end $$;

create or replace function public.kick_from_voice(target text) returns void
language plpgsql security definer set search_path = public as $$
declare
  who uuid := public.mod_target(target, 'voice');
begin
  update profiles set voice_kick = now() where id = who;
end $$;

-- Returns false when there's no such person or they can't be banned by you.
create or replace function public.set_banned(target text, value boolean) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  who uuid;
begin
  if not public.has_perm('ban') then raise exception 'You don''t have permission to do that.'; end if;
  select id into who from profiles p
  where p.username_key = lower(trim(coalesce(target, ''))) and not p.is_admin
    and (public.is_admin() or not public.is_staff(p.id));
  if who is null then return false; end if;
  update profiles set banned = coalesce(value, false) where id = who;
  return true;
end $$;

-- Deleting someone else's message needs the messages power.
drop policy if exists "delete messages" on public.messages;
create policy "delete messages" on public.messages for delete to authenticated
  using (author_id = auth.uid() or public.has_perm('messages'));

-- ============================================================ channels, now by role
create or replace function public.create_channel(name text, topic text) returns public.channels
language plpgsql security definer set search_path = public as $$
declare
  r channels;
begin
  if not public.has_perm('channels') then raise exception 'You don''t have permission to do that.'; end if;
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
  if not public.has_perm('channels') then raise exception 'You don''t have permission to do that.'; end if;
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

create or replace function public.set_channel_order(ids text[]) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.has_perm('channels') then raise exception 'You don''t have permission to do that.'; end if;
  update channels c set position = x.ord
  from unnest(ids) with ordinality as x(id, ord)
  where c.id = x.id and c.id <> 'global';
end $$;

create or replace function public.delete_channel(id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.has_perm('channels') then raise exception 'You don''t have permission to do that.'; end if;
  if delete_channel.id = 'global' then raise exception '#global can''t be deleted.'; end if;
  delete from messages m where m.channel = delete_channel.id;
  delete from channels c where c.id = delete_channel.id;
end $$;

-- ============================================================ managing roles (admins only)
create or replace function public.clean_perms(perms text[]) returns text[]
language sql immutable set search_path = public as $$
  select coalesce(array_agg(distinct p order by p), '{}')
  from unnest(coalesce(perms, '{}')) p
  where p = any (array['channels', 'messages', 'voice', 'timeout', 'ban', 'invites'])
$$;

create or replace function public.check_role_input(name text, color text) returns text
language plpgsql immutable set search_path = public as $$
begin
  name := trim(coalesce(name, ''));
  if char_length(name) < 1 or char_length(name) > 24 then raise exception 'Role names are 1 to 24 characters.'; end if;
  if coalesce(color, '') !~ '^#[0-9a-fA-F]{6}$' then raise exception 'Pick a color for the role.'; end if;
  return name;
end $$;

create or replace function public.create_role(name text, color text, perms text[]) returns public.roles
language plpgsql security definer set search_path = public as $$
declare
  r roles;
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  name := public.check_role_input(name, color);
  if exists (select 1 from roles x where lower(x.name) = lower(create_role.name)) then
    raise exception 'There''s already a role called %.', name;
  end if;
  insert into roles (id, name, color, perms, position)
  values ('r-' || substr(md5(gen_random_uuid()::text), 1, 12), name, lower(color), public.clean_perms(perms),
          (select coalesce(max(position), 0) + 1 from roles))
  returning * into r;
  return r;
end $$;

create or replace function public.update_role(id text, name text, color text, perms text[]) returns public.roles
language plpgsql security definer set search_path = public as $$
declare
  r roles;
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  name := public.check_role_input(name, color);
  if exists (select 1 from roles x where lower(x.name) = lower(update_role.name) and x.id <> update_role.id) then
    raise exception 'There''s already a role called %.', name;
  end if;
  update roles x set name = update_role.name, color = lower(update_role.color), perms = public.clean_perms(update_role.perms)
  where x.id = update_role.id returning * into r;
  if r is null then raise exception 'That role is gone.'; end if;
  return r;
end $$;

create or replace function public.delete_role(id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  delete from roles x where x.id = delete_role.id;
end $$;

-- Gives or takes a role. Returns the person's username.
create or replace function public.set_user_role(target text, role_id text, value boolean) returns text
language plpgsql security definer set search_path = public as $$
declare
  t profiles;
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  select * into t from profiles where username_key = lower(trim(coalesce(target, '')));
  if t.id is null then raise exception 'No one is called %.', target; end if;
  if not exists (select 1 from roles r where r.id = set_user_role.role_id) then raise exception 'That role is gone.'; end if;
  if coalesce(value, true) then
    insert into user_roles (user_id, role_id) values (t.id, set_user_role.role_id) on conflict do nothing;
  else
    delete from user_roles ur where ur.user_id = t.id and ur.role_id = set_user_role.role_id;
  end if;
  return t.username;
end $$;

revoke execute on function public.has_perm(text), public.is_staff(uuid), public.mod_target(text, text),
  public.create_role(text, text, text[]), public.update_role(text, text, text, text[]), public.delete_role(text),
  public.set_user_role(text, text, boolean), public.clean_perms(text[]), public.check_role_input(text, text) from public, anon;
grant execute on function public.has_perm(text), public.create_role(text, text, text[]),
  public.update_role(text, text, text, text[]), public.delete_role(text), public.set_user_role(text, text, boolean)
  to authenticated;
grant execute on function public.set_banned(text, boolean) to authenticated;

-- ============================================================ live updates
alter table public.roles replica identity full;
alter table public.user_roles replica identity full;
do $$
declare t text;
begin
  foreach t in array array['roles', 'user_roles'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;



-- Tables made by an earlier run keep working with the new invites power.
alter table public.roles drop constraint if exists roles_perms_check;
alter table public.roles add constraint roles_perms_check
  check (perms <@ array['channels', 'messages', 'voice', 'timeout', 'ban', 'invites']::text[]);

-- ============================================================ invites, now by role
drop policy if exists "admins see invites" on public.invites;
create policy "admins see invites" on public.invites for select to authenticated using (public.has_perm('invites'));

create or replace function public.create_invite(max_uses int, seconds int) returns public.invites
language plpgsql security definer set search_path = public as $$
declare
  r invites;
  pick text;
  letters constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
begin
  if not public.has_perm('invites') then raise exception 'You don''t have permission to do that.'; end if;
  if max_uses is not null and (max_uses < 1 or max_uses > 1000) then raise exception 'Pick 1 to 1000 uses.'; end if;
  if seconds is not null and (seconds < 0 or seconds > 365 * 86400) then raise exception 'Pick a time up to a year.'; end if;
  loop
    pick := '';
    for i in 1..8 loop
      pick := pick || substr(letters, 1 + floor(random() * length(letters))::int, 1);
    end loop;
    exit when not exists (select 1 from invites i where i.code = pick);
  end loop;
  insert into invites (code, created_by, max_uses, expires_at)
  values (pick, auth.uid(), create_invite.max_uses,
          case when coalesce(seconds, 0) = 0 then null else now() + make_interval(secs => seconds) end)
  returning * into r;
  return r;
end $$;

create or replace function public.delete_invite(code text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.has_perm('invites') then raise exception 'You don''t have permission to do that.'; end if;
  delete from invites i where i.code = upper(trim(delete_invite.code));
end $$;

create or replace function public.approve_user(target text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.has_perm('invites') then raise exception 'You don''t have permission to do that.'; end if;
  update profiles set approved = true where username_key = lower(trim(coalesce(target, '')));
  if not found then raise exception 'No one is called %.', target; end if;
end $$;

-- ============================================================ Nexus+ (free perks admins hand out)
-- plus: has Nexus+. color2: second name color, for a two-color name (Nexus+ only).
alter table public.profiles add column if not exists plus boolean not null default false;
alter table public.profiles add column if not exists color2 text check (color2 is null or color2 ~ '^#[0-9A-Fa-f]{6}$');
grant update (color2) on public.profiles to authenticated;

-- Without Nexus+ the second color is cleared, whatever the app sends.
create or replace function public.keep_perks() returns trigger
language plpgsql set search_path = public as $$
begin
  if not new.plus then new.color2 := null; end if;
  return new;
end $$;
drop trigger if exists profile_perks on public.profiles;
create trigger profile_perks before update on public.profiles
  for each row execute function public.keep_perks();

create or replace function public.set_plus(target text, value boolean) returns text
language plpgsql security definer set search_path = public as $$
declare
  t profiles;
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  select * into t from profiles where username_key = lower(trim(coalesce(target, '')));
  if t.id is null then raise exception 'No one is called %.', target; end if;
  update profiles set plus = coalesce(value, false) where id = t.id;
  return t.username;
end $$;
revoke execute on function public.set_plus(text, boolean), public.keep_perks() from public, anon;
grant execute on function public.set_plus(text, boolean) to authenticated;

-- Nexus+ people can have a moving (GIF) profile picture.
alter table public.profiles drop constraint if exists profiles_avatar_check;
alter table public.profiles add constraint profiles_avatar_check
  check (avatar = '' or avatar ~ '^avatars/[0-9a-f-]{36}/[0-9a-f-]{36}\.(webp|png|jpg|gif)$');

create or replace function public.set_avatar(path text) returns text
language plpgsql security definer set search_path = public as $$
declare
  old text;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  path := coalesce(path, '');
  if path <> '' and (split_part(path, '/', 1) <> 'avatars' or split_part(path, '/', 2) <> auth.uid()::text) then
    raise exception 'That picture isn''t yours.';
  end if;
  if path like '%.gif' and not coalesce((select plus from profiles where id = auth.uid()), false) then
    raise exception 'Moving profile pictures come with Nexus+.';
  end if;
  select avatar into old from profiles where id = auth.uid();
  update profiles set avatar = path where id = auth.uid();
  return coalesce(old, '');
end $$;

select 'roles and Nexus+ ready' as result;
