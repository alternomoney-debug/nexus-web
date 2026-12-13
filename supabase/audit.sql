-- Nexus Chat: the audit log. A list of what mods and admins did and when: bans, timeouts,
-- voice kicks and mutes, deleted messages, channel, role, invite and emoji changes.
-- Admins see it, and so does anyone with a role that has the "Audit log" power.
-- Run it in the Nexus-chat project's SQL Editor. It's safe to run more than once.

do $$
begin
  if to_regprocedure('public.has_perm(text)') is null then
    raise exception 'Run roles.sql first.';
  end if;
end $$;

create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  actor uuid,
  actor_name text not null default '',
  action text not null,
  target uuid,
  target_name text not null default '',
  channel text,
  extra jsonb not null default '{}'
);
create index if not exists audit_log_time on public.audit_log (id desc);

-- ============================================================ the new power
create or replace function public.clean_perms(perms text[]) returns text[]
language sql immutable set search_path = public as $$
  select coalesce(array_agg(distinct p order by p), '{}')
  from unnest(coalesce(perms, '{}')) p
  where p = any (array['channels', 'messages', 'voice', 'timeout', 'ban', 'invites', 'emoji', 'audit'])
$$;
alter table public.roles drop constraint if exists roles_perms_check;
alter table public.roles add constraint roles_perms_check
  check (perms <@ array['channels', 'messages', 'voice', 'timeout', 'ban', 'invites', 'emoji', 'audit']::text[]);

alter table public.audit_log enable row level security;
revoke all on public.audit_log from anon, authenticated;
grant select on public.audit_log to authenticated;
drop policy if exists "read audit log" on public.audit_log;
create policy "read audit log" on public.audit_log for select to authenticated using (public.has_perm('audit'));

-- ============================================================ writing entries
-- Only actions people take count. Changes made from the Supabase dashboard (no signed-in user) don't.
create or replace function public.audit_add(act text, who uuid, who_name text, ch text, more jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if me is null then return; end if;
  insert into audit_log (actor, actor_name, action, target, target_name, channel, extra)
  values (me, coalesce((select username from profiles where id = me), ''), act, who, coalesce(who_name, ''), ch, coalesce(more, '{}'));
  -- Keep 90 days.
  if random() < 0.02 then delete from audit_log where created_at < now() - interval '90 days'; end if;
end $$;
revoke execute on function public.audit_add(text, uuid, text, text, jsonb) from public, anon, authenticated;

-- People: bans, timeouts, voice, letting in, Nexus+.
create or replace function public.audit_profiles() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb; mine boolean := auth.uid() = coalesce(new.id, old.id);
begin
  if auth.uid() is null then return null; end if;
  if tg_op = 'DELETE' then
    if not mine then perform audit_add('user_delete', old.id, old.username, null, '{}'); end if;
    return null;
  end if;
  o := to_jsonb(old); n := to_jsonb(new);
  if (o->>'approved') is distinct from (n->>'approved') and (n->>'approved')::boolean then
    perform audit_add(case when mine then 'join_invite' else 'approve' end, new.id, new.username, null, '{}');
  end if;
  if mine then return null; end if;
  if (o->>'banned') is distinct from (n->>'banned') then
    perform audit_add(case when (n->>'banned')::boolean then 'ban' else 'unban' end, new.id, new.username, null, '{}');
  end if;
  if (o->>'timeout_until') is distinct from (n->>'timeout_until') then
    if (n->>'timeout_until') is not null and (n->>'timeout_until')::timestamptz > now() then
      perform audit_add('timeout', new.id, new.username, null,
        jsonb_build_object('seconds', round(extract(epoch from (n->>'timeout_until')::timestamptz - now()))));
    else
      perform audit_add('untimeout', new.id, new.username, null, '{}');
    end if;
  end if;
  if (o->>'voice_muted') is distinct from (n->>'voice_muted') then
    perform audit_add(case when (n->>'voice_muted')::boolean then 'voice_mute' else 'voice_unmute' end, new.id, new.username, null, '{}');
  end if;
  if (o->>'voice_kick') is distinct from (n->>'voice_kick') and (n->>'voice_kick') is not null then
    perform audit_add('voice_kick', new.id, new.username, null, '{}');
  end if;
  if (o->>'plus') is distinct from (n->>'plus') then
    perform audit_add(case when (n->>'plus')::boolean then 'plus_give' else 'plus_take' end, new.id, new.username, null, '{}');
  end if;
  return null;
end $$;
drop trigger if exists audit_profiles on public.profiles;
create trigger audit_profiles after update or delete on public.profiles
  for each row execute function public.audit_profiles();

-- Messages someone deleted that weren't theirs. Deleting many at once makes one entry per author.
create or replace function public.audit_messages() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if auth.uid() is null then return null; end if;
  for r in
    select g.author_id, max(g.author_name) as name, min(g.channel) as ch, count(*) as n, min(g.content) as sample
    from gone g where g.author_id is distinct from auth.uid()
    group by g.author_id
  loop
    perform audit_add('message_delete', r.author_id, r.name, r.ch,
      jsonb_build_object('count', r.n, 'text', case when r.n = 1 then left(coalesce(r.sample, ''), 120) else '' end));
  end loop;
  return null;
end $$;
drop trigger if exists audit_messages on public.messages;
create trigger audit_messages after delete on public.messages
  referencing old table as gone for each statement execute function public.audit_messages();

-- Channels: made, renamed, topic, category, deleted. Reordering isn't logged.
create or replace function public.audit_channels() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb;
begin
  if tg_op = 'INSERT' then perform audit_add('channel_create', null, new.name, new.id, '{}'); return null; end if;
  if tg_op = 'DELETE' then
    -- Deleting a channel deletes its messages first; one entry for the channel says it all.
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
drop trigger if exists audit_channels on public.channels;
create trigger audit_channels after insert or update or delete on public.channels
  for each row execute function public.audit_channels();

-- Roles: made, changed, deleted, given and taken.
create or replace function public.audit_roles() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then perform audit_add('role_create', null, new.name, null, '{}'); return null; end if;
  if tg_op = 'DELETE' then perform audit_add('role_delete', null, old.name, null, '{}'); return null; end if;
  if old.name is distinct from new.name or old.color is distinct from new.color or old.perms is distinct from new.perms then
    perform audit_add('role_update', null, new.name, null, jsonb_build_object(
      'from', case when old.name is distinct from new.name then old.name else '' end,
      'added', to_jsonb(array(select unnest(new.perms) except select unnest(old.perms))),
      'removed', to_jsonb(array(select unnest(old.perms) except select unnest(new.perms))),
      'color', old.color is distinct from new.color));
  end if;
  return null;
end $$;
drop trigger if exists audit_roles on public.roles;
create trigger audit_roles after insert or update or delete on public.roles
  for each row execute function public.audit_roles();

create or replace function public.audit_user_roles() returns trigger
language plpgsql security definer set search_path = public as $$
declare rname text; uname text; r record;
begin
  if tg_op = 'INSERT' then r := new; else r := old; end if;
  select name into rname from roles where id = r.role_id;
  select username into uname from profiles where id = r.user_id;
  -- Deleting a role or an account takes its role rows with it; that's already logged.
  if rname is null or uname is null then return null; end if;
  perform audit_add(case when tg_op = 'INSERT' then 'role_give' else 'role_take' end, r.user_id, uname, null, jsonb_build_object('role', rname));
  return null;
end $$;
drop trigger if exists audit_user_roles on public.user_roles;
create trigger audit_user_roles after insert or delete on public.user_roles
  for each row execute function public.audit_user_roles();

-- Invites.
create or replace function public.audit_invites() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform audit_add('invite_create', null, new.code, null, jsonb_build_object('uses', new.max_uses, 'expires', new.expires_at));
  else
    perform audit_add('invite_delete', null, old.code, null, '{}');
  end if;
  return null;
end $$;
drop trigger if exists audit_invites on public.invites;
create trigger audit_invites after insert or delete on public.invites
  for each row execute function public.audit_invites();

-- Custom emoji, if calls-emoji.sql has been run. Running this file again after it picks them up.
create or replace function public.audit_emojis() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then perform audit_add('emoji_add', null, new.name, null, '{}');
  else perform audit_add('emoji_remove', null, old.name, null, '{}'); end if;
  return null;
end $$;
do $$
begin
  if to_regclass('public.emojis') is not null then
    drop trigger if exists audit_emojis on public.emojis;
    create trigger audit_emojis after insert or delete on public.emojis
      for each row execute function public.audit_emojis();
  end if;
end $$;

revoke execute on function public.audit_profiles(), public.audit_messages(), public.audit_channels(), public.audit_roles(),
  public.audit_user_roles(), public.audit_invites(), public.audit_emojis() from public, anon, authenticated;

select 'audit log ready' as result;
