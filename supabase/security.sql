-- Nexus Chat: invite codes and spam limits. Paste this whole file into the
-- Supabase SQL editor for the Nexus-chat project and run it once. Safe to re-run.
-- Everyone who already has an account keeps it and stays in. New accounts need an
-- invite code before they can read or post anything.

-- ============================================================ who's let in
alter table public.profiles add column if not exists approved boolean not null default true;
alter table public.profiles alter column approved set default false;

create or replace function public.is_approved() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select approved from profiles where id = auth.uid()), false)
$$;

-- People without an invite count as banned: they can't post, react or add friends.
create or replace function public.is_banned() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select banned or not approved or coalesce(timeout_until > now(), false)
                   from profiles where id = auth.uid()), true)
$$;

-- ...and they can't read any chat either.
create or replace function public.can_use_channel(ch text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_approved() and (
    ch = 'global'
    or (ch like 'ch-%' and exists (select 1 from channels c where c.id = ch))
    or exists (
      select 1 from friendships f
      where f.status = 'accepted'
        and auth.uid() in (f.requester, f.addressee)
        and public.dm_key(f.requester_name, f.addressee_name) = ch
    ))
$$;

drop policy if exists "read channels" on public.channels;
create policy "read channels" on public.channels for select to authenticated using (public.is_approved());

-- ============================================================ invite codes
create table if not exists public.invites (
  code text primary key check (code ~ '^[A-Z0-9]{8}$'),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  max_uses int check (max_uses is null or max_uses between 1 and 1000),
  uses int not null default 0,
  expires_at timestamptz
);
alter table public.invites enable row level security;
grant select on public.invites to authenticated;
drop policy if exists "admins see invites" on public.invites;
create policy "admins see invites" on public.invites for select to authenticated using (public.is_admin());

-- Who made the code someone joined with. (Not the code itself: profiles are public.)
alter table public.profiles add column if not exists invited_by uuid;

-- max_uses null = no limit. seconds null or 0 = never runs out.
create or replace function public.create_invite(max_uses int, seconds int) returns public.invites
language plpgsql security definer set search_path = public as $$
declare
  r invites;
  pick text;
  letters constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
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
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  delete from invites i where i.code = upper(trim(delete_invite.code));
end $$;

-- Lets the signed-in account in with a code. Wrong guesses are limited to 10 an hour.
alter table public.profiles add column if not exists invite_tries int not null default 0;
alter table public.profiles add column if not exists invite_tries_at timestamptz;

create or replace function public.redeem_invite(code text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  me profiles;
  inv invites;
  c text := upper(regexp_replace(coalesce(code, ''), '[^A-Za-z0-9]', '', 'g'));
begin
  select * into me from profiles where id = auth.uid() for update;
  if me.id is null then raise exception 'Sign in first.'; end if;
  if me.approved then return true; end if;
  if me.invite_tries_at is null or me.invite_tries_at < now() - interval '1 hour' then
    me.invite_tries := 0;
  end if;
  if me.invite_tries >= 10 then raise exception 'Too many wrong codes. Try again in an hour.'; end if;
  select * into inv from invites i where i.code = c for update;
  if inv.code is null or (inv.expires_at is not null and inv.expires_at < now())
     or (inv.max_uses is not null and inv.uses >= inv.max_uses) then
    update profiles set invite_tries = me.invite_tries + 1, invite_tries_at = now() where id = me.id;
    return false;
  end if;
  update invites set uses = uses + 1 where invites.code = inv.code;
  update profiles set approved = true, invited_by = inv.created_by, invite_tries = 0 where id = me.id;
  return true;
end $$;

-- Admins can also let someone in by name, no code needed.
create or replace function public.approve_user(target text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only admins can do that.'; end if;
  update profiles set approved = true where username_key = lower(trim(coalesce(target, '')));
  if not found then raise exception 'No one is called %.', target; end if;
end $$;

revoke execute on function public.create_invite(int, int), public.delete_invite(text),
  public.redeem_invite(text), public.approve_user(text) from public, anon;
grant execute on function public.create_invite(int, int), public.delete_invite(text),
  public.redeem_invite(text), public.approve_user(text), public.is_approved() to authenticated;

-- ============================================================ spam limits
-- Admins skip these. The error text is what people see in the app.
create index if not exists messages_author_time on public.messages (author_id, created_at desc);

create or replace function public.limit_messages() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin() then return new; end if;
  if (select count(*) from messages m where m.author_id = new.author_id and m.created_at > now() - interval '10 seconds') >= 5 then
    raise exception 'Slow down a little. You can send 5 messages every 10 seconds.';
  end if;
  if (select count(*) from messages m where m.author_id = new.author_id and m.created_at > now() - interval '1 minute') >= 30 then
    raise exception 'Slow down a little. You can send 30 messages a minute.';
  end if;
  return new;
end $$;
-- Runs after message_fill (triggers run in name order), so author_id is already set.
drop trigger if exists message_rate on public.messages;
create trigger message_rate before insert on public.messages
  for each row execute function public.limit_messages();

alter table public.reactions add column if not exists created_at timestamptz not null default now();
create or replace function public.limit_reactions() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin() then return new; end if;
  if (select count(*) from reactions r where r.user_id = new.user_id and r.created_at > now() - interval '10 seconds') >= 15 then
    raise exception 'Slow down a little with the reactions.';
  end if;
  return new;
end $$;
drop trigger if exists reaction_rate on public.reactions;
create trigger reaction_rate before insert on public.reactions
  for each row execute function public.limit_reactions();

create or replace function public.limit_friend_requests() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin() then return new; end if;
  if (select count(*) from friendships f where f.requester = new.requester and f.created_at > now() - interval '1 hour') >= 15 then
    raise exception 'That''s a lot of friend requests. Try again in a bit.';
  end if;
  return new;
end $$;
drop trigger if exists friendship_rate on public.friendships;
create trigger friendship_rate before insert on public.friendships
  for each row execute function public.limit_friend_requests();
