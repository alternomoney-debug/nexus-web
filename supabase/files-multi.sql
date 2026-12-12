-- Nexus Chat: up to 10 files in one message. Run in the Nexus-chat project only. Safe to rerun.
-- Needs files.sql to have run first (it has). Old messages with one file keep working.

-- New messages keep their files in "attachments", a list of up to 10.
alter table public.messages add column if not exists attachments jsonb;
alter table public.messages drop constraint if exists messages_text_or_file;
alter table public.messages add constraint messages_text_or_file
  check (char_length(content) <= 4000
         and (char_length(content) >= 1 or attachment is not null or attachments is not null));

-- Check one file belongs in this chat's folder, keep only the known fields, and set when it expires.
create or replace function public.clean_attachment(a jsonb, ch text) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  big_days int := 2;    -- big files expire after this many days (match the Backblaze rule)
  small_days int := 7;  -- other files expire after this many days (match the Backblaze rule)
  p text;
begin
  if jsonb_typeof(a) <> 'object' then raise exception 'That file does not belong to this chat.'; end if;
  p := a ->> 'path';
  if p is null
     or split_part(p, '/', 1) not in ('big', 'small')
     or split_part(p, '/', 2) <> replace(ch, ':', '~')
     or split_part(p, '/', 3) !~ '^[0-9a-f-]{36}(\.[a-z0-9]{1,10})?$'
     or split_part(p, '/', 4) <> '' then
    raise exception 'That file does not belong to this chat.';
  end if;
  return jsonb_build_object(
    'path', p,
    'name', left(coalesce(nullif(a ->> 'name', ''), 'file'), 200),
    'type', left(coalesce(a ->> 'type', ''), 100),
    'size', case when (a ->> 'size') ~ '^[0-9]{1,12}$' then (a ->> 'size')::bigint else 0 end,
    'w', case when (a ->> 'w') ~ '^[0-9]{1,5}$' then (a ->> 'w')::int end,
    'h', case when (a ->> 'h') ~ '^[0-9]{1,5}$' then (a ->> 'h')::int end,
    'expires_at', to_char((now() + make_interval(days => case when split_part(p, '/', 1) = 'big' then big_days else small_days end))
                          at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
end $$;

-- What a reply shows when the message it answers has no text.
create or replace function public.files_excerpt(one jsonb, many jsonb) returns text
language sql immutable as $$
  select case
    when jsonb_typeof(many) = 'array' and jsonb_array_length(many) > 1
      then (many -> 0 ->> 'name') || ' and ' || (jsonb_array_length(many) - 1) || ' more'
    when jsonb_typeof(many) = 'array' then many -> 0 ->> 'name'
    else one ->> 'name'
  end
$$;

-- The server fills in who wrote it and what it replies to, and checks every file.
create or replace function public.fill_message() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  parent record;
  list jsonb := '[]'::jsonb;
  item jsonb;
begin
  select username, color into new.author_name, new.author_color from profiles where id = new.author_id;
  new.edited := false;
  new.created_at := now();
  new.reply_author := null;
  new.reply_excerpt := null;
  if new.attachment is not null and new.attachments is not null then
    raise exception 'Send files one way or the other, not both.';
  end if;
  if new.attachment is not null then
    new.attachment := clean_attachment(new.attachment, new.channel);
  end if;
  if new.attachments is not null then
    if jsonb_typeof(new.attachments) <> 'array' or jsonb_array_length(new.attachments) = 0 then
      raise exception 'That file list is empty.';
    end if;
    if jsonb_array_length(new.attachments) > 10 then
      raise exception 'You can send up to 10 files at once.';
    end if;
    for item in select value from jsonb_array_elements(new.attachments) loop
      list := list || jsonb_build_array(clean_attachment(item, new.channel));
    end loop;
    if (select count(distinct x ->> 'path') from jsonb_array_elements(list) x) <> jsonb_array_length(list) then
      raise exception 'The same file is in there twice.';
    end if;
    new.attachments := list;
  end if;
  if new.reply_to is not null then
    select author_name, content, channel, attachment, attachments into parent from messages where id = new.reply_to;
    if found and parent.channel = new.channel then
      new.reply_author := parent.author_name;
      new.reply_excerpt := left(coalesce(nullif(parent.content, ''), files_excerpt(parent.attachment, parent.attachments), ''), 80);
    else
      new.reply_to := null;
    end if;
  end if;
  return new;
end $$;

-- Lets the files function find files by path, in messages the caller is allowed to read.
-- It runs as the caller, so the chat's own read rules apply.
create index if not exists messages_attachments_paths on public.messages using gin (attachments jsonb_path_ops);
create index if not exists messages_attachment_path on public.messages ((attachment ->> 'path'));

create or replace function public.message_files(paths text[]) returns table (
  path text, name text, expires_at text, gone boolean, author_id uuid
)
language sql stable security invoker set search_path = public as $$
  select a ->> 'path', a ->> 'name', a ->> 'expires_at', coalesce((a ->> 'gone')::boolean, false), m.author_id
  from unnest(paths[1:100]) as p(path)
  join messages m on m.attachments @> jsonb_build_array(jsonb_build_object('path', p.path))
  cross join lateral jsonb_array_elements(m.attachments) a
  where a ->> 'path' = p.path
  union all
  select m.attachment ->> 'path', m.attachment ->> 'name', m.attachment ->> 'expires_at',
         coalesce((m.attachment ->> 'gone')::boolean, false), m.author_id
  from messages m
  where m.attachment ->> 'path' = any (paths[1:100])
$$;
revoke all on function public.message_files(text[]) from public, anon;
grant execute on function public.message_files(text[]) to authenticated;

-- Every hour, mark expired files as gone so chats show "File expired".
-- Backblaze deletes the files themselves with its lifecycle rules.
create or replace function public.nexus_expire_files() returns void
language plpgsql security definer set search_path = public as $$
begin
  update messages set attachment = (attachment - 'path') || '{"gone": true}'::jsonb
  where attachment is not null and attachment ->> 'gone' is null
    and (attachment ->> 'expires_at')::timestamptz < now();

  update messages m set attachments = (
    select jsonb_agg(case when x.e ->> 'gone' is null and (x.e ->> 'expires_at')::timestamptz < now()
                          then (x.e - 'path') || '{"gone": true}'::jsonb else x.e end order by x.n)
    from jsonb_array_elements(m.attachments) with ordinality as x(e, n))
  where m.attachments is not null
    and exists (select 1 from jsonb_array_elements(m.attachments) e
                where e ->> 'gone' is null and (e ->> 'expires_at')::timestamptz < now());
end $$;
revoke all on function public.nexus_expire_files() from public, anon, authenticated;

select 'several files per message ready' as result;
