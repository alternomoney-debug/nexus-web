-- Nexus Chat: channel categories, polls and threads.
-- Run this in the Nexus-chat project's SQL Editor, after roles.sql and social.sql.
-- Safe to run more than once.

do $$
begin
  if to_regprocedure('public.has_perm(text)') is null then
    raise exception 'Run roles.sql first, then this file.';
  end if;
  if to_regprocedure('public.unread_counts()') is null then
    raise exception 'Run social.sql first, then this file.';
  end if;
end $$;

-- ============================================================ channel categories
-- A channel can sit under a category heading in the sidebar. Blank means no heading.
alter table public.channels add column if not exists category text not null default '';
alter table public.channels drop constraint if exists channels_category_check;
alter table public.channels add constraint channels_category_check
  check (char_length(category) <= 24 and category !~ '[[:cntrl:]]');

create or replace function public.set_channel_category(id text, category text) returns public.channels
language plpgsql security definer set search_path = public as $$
declare
  r channels;
begin
  if not public.has_perm('channels') then raise exception 'You don''t have permission to do that.'; end if;
  if set_channel_category.id = 'global' then raise exception '#global can''t be changed.'; end if;
  category := regexp_replace(trim(coalesce(category, '')), '\s+', ' ', 'g');
  if char_length(category) > 24 then raise exception 'Category names can be up to 24 characters.'; end if;
  update channels c set category = set_channel_category.category
  where c.id = set_channel_category.id returning * into r;
  if r is null then raise exception 'That channel is gone.'; end if;
  return r;
end $$;

-- ============================================================ new message columns
alter table public.messages add column if not exists poll jsonb;
alter table public.messages add column if not exists thread_root bigint references public.messages (id) on delete cascade;
alter table public.messages add column if not exists thread_count int not null default 0;
alter table public.messages add column if not exists thread_last timestamptz;
create index if not exists messages_thread on public.messages (thread_root, id) where thread_root is not null;
-- Only the text of a message can be edited; these stay as the server set them.
revoke update on public.messages from anon, authenticated;
grant update (content) on public.messages to authenticated;

-- ============================================================ polls
-- A poll is a message with a question, 2 to 10 answers, and whether people may pick more than one.
-- The message text is the question, so previews and search show it.
create or replace function public.fill_poll() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  q text;
  opts jsonb := '[]'::jsonb;
  o jsonb;
  t text;
begin
  new.thread_count := 0;
  new.thread_last := null;
  if new.poll is null then return new; end if;
  if new.thread_root is not null then raise exception 'Polls can''t go in a thread.'; end if;
  if jsonb_typeof(new.poll) <> 'object' or jsonb_typeof(new.poll -> 'options') <> 'array' then
    raise exception 'That poll is missing its answers.';
  end if;
  q := trim(coalesce(new.poll ->> 'question', ''));
  if char_length(q) < 1 or char_length(q) > 200 then raise exception 'Poll questions are 1 to 200 characters.'; end if;
  for o in select value from jsonb_array_elements(new.poll -> 'options') loop
    t := trim(case when jsonb_typeof(o) = 'string' then o #>> '{}' else '' end);
    if char_length(t) < 1 or char_length(t) > 80 then raise exception 'Each answer is 1 to 80 characters.'; end if;
    opts := opts || to_jsonb(t);
  end loop;
  if jsonb_array_length(opts) < 2 or jsonb_array_length(opts) > 10 then
    raise exception 'A poll needs 2 to 10 answers.';
  end if;
  new.poll := jsonb_build_object('question', q, 'options', opts, 'multi', coalesce((new.poll ->> 'multi')::boolean, false));
  new.content := q;
  new.attachment := null;
  new.attachments := null;
  return new;
end $$;

drop trigger if exists message_poll on public.messages;
create trigger message_poll before insert on public.messages
  for each row execute function public.fill_poll();

create table if not exists public.poll_votes (
  message_id bigint not null references public.messages (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  user_name text not null default '',
  option int not null check (option between 0 and 9),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id, option)
);
alter table public.poll_votes enable row level security;
revoke all on public.poll_votes from anon, authenticated;
grant select on public.poll_votes to authenticated;
drop policy if exists "read votes" on public.poll_votes;
create policy "read votes" on public.poll_votes for select to authenticated
  using (exists (select 1 from messages m where m.id = message_id and public.can_use_channel(m.channel)));

-- Sets your answers on a poll. An empty list takes your vote back.
create or replace function public.vote(msg bigint, picks int[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  m messages;
  me text;
  n int;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  select * into m from messages where id = msg;
  if m.id is null or m.poll is null then raise exception 'That poll was deleted.'; end if;
  if not public.can_use_channel(m.channel) or public.is_banned() then raise exception 'You can''t vote here.'; end if;
  picks := array(select distinct x from unnest(coalesce(picks, '{}')) x order by x);
  n := jsonb_array_length(m.poll -> 'options');
  if exists (select 1 from unnest(picks) x where x is null or x < 0 or x >= n) then raise exception 'That answer isn''t in the poll.'; end if;
  if cardinality(picks) > 1 and not coalesce((m.poll ->> 'multi')::boolean, false) then
    raise exception 'This poll takes one answer.';
  end if;
  select username into me from profiles where id = auth.uid();
  delete from poll_votes v where v.message_id = msg and v.user_id = auth.uid() and not (v.option = any (picks));
  insert into poll_votes (message_id, user_id, user_name, option)
  select msg, auth.uid(), me, x from unnest(picks) x
  on conflict do nothing;
end $$;

-- ============================================================ threads
-- A thread reply is a message with thread_root set to the message it hangs off.
-- It stays out of the main chat; the root message keeps a count of its replies.
create or replace function public.check_thread() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  root messages;
begin
  if new.thread_root is null then return new; end if;
  select * into root from messages where id = new.thread_root;
  if root.id is null or root.channel <> new.channel or root.thread_root is not null then
    raise exception 'That thread is gone.';
  end if;
  new.reply_to := null;
  new.reply_author := null;
  new.reply_excerpt := null;
  return new;
end $$;

drop trigger if exists message_thread on public.messages;
create trigger message_thread before insert on public.messages
  for each row execute function public.check_thread();

create or replace function public.count_thread() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  root bigint := coalesce(new.thread_root, old.thread_root);
begin
  if root is null then return null; end if;
  update messages m set
    thread_count = (select count(*) from messages r where r.thread_root = root),
    thread_last = (select max(r.created_at) from messages r where r.thread_root = root)
  where m.id = root;
  return null;
end $$;

drop trigger if exists message_thread_count on public.messages;
create trigger message_thread_count after insert or delete on public.messages
  for each row execute function public.count_thread();

-- Thread replies don't count toward a chat's unread number, since they aren't in the main chat.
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
      and m.thread_root is null
      and m.author_id is distinct from auth.uid()
      and public.can_use_channel(m.channel)
    group by m.channel;
end $$;

-- ============================================================ access
revoke execute on function public.set_channel_category(text, text), public.vote(bigint, int[]),
  public.fill_poll(), public.check_thread(), public.count_thread() from public, anon;
grant execute on function public.set_channel_category(text, text), public.vote(bigint, int[]) to authenticated;
revoke execute on function public.fill_poll(), public.check_thread(), public.count_thread() from authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'poll_votes'
  ) then
    alter publication supabase_realtime add table public.poll_votes;
  end if;
end $$;

select 'categories, polls and threads ready' as result;
