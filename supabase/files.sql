-- Nexus Chat: file sharing. Run in the Nexus-chat project only. Safe to rerun.
-- Files are stored on Backblaze B2. The "files" function hands out the links,
-- and only to people who can read the chat the file was posted in.
-- Files over 10 MB expire after 2 days, the rest after 7 days.

-- A message can carry one file, and a message with a file may have no text.
alter table public.messages add column if not exists attachment jsonb;
alter table public.messages drop constraint if exists messages_content_check;
alter table public.messages drop constraint if exists messages_text_or_file;
alter table public.messages add constraint messages_text_or_file
  check (char_length(content) <= 4000 and (char_length(content) >= 1 or attachment is not null));

-- The server fills in who wrote it and what it replies to. For a file it checks
-- the file is in this chat's folder and sets when it expires (big/ is over 10 MB).
create or replace function public.fill_message() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  big_days int := 2;    -- big files expire after this many days (match the Backblaze rule)
  small_days int := 7;  -- other files expire after this many days (match the Backblaze rule)
  parent record;
  p text;
begin
  select username, color into new.author_name, new.author_color from profiles where id = new.author_id;
  new.edited := false;
  new.created_at := now();
  new.reply_author := null;
  new.reply_excerpt := null;
  if new.attachment is not null then
    p := new.attachment ->> 'path';
    if jsonb_typeof(new.attachment) <> 'object' or p is null
       or split_part(p, '/', 1) not in ('big', 'small')
       or split_part(p, '/', 2) <> replace(new.channel, ':', '~')
       or split_part(p, '/', 3) !~ '^[0-9a-f-]{36}(\.[a-z0-9]{1,10})?$'
       or split_part(p, '/', 4) <> '' then
      raise exception 'That file does not belong to this chat.';
    end if;
    new.attachment := jsonb_build_object(
      'path', p,
      'name', left(coalesce(nullif(new.attachment ->> 'name', ''), 'file'), 200),
      'type', left(coalesce(new.attachment ->> 'type', ''), 100),
      'size', case when (new.attachment ->> 'size') ~ '^[0-9]{1,12}$' then (new.attachment ->> 'size')::bigint else 0 end,
      'w', case when (new.attachment ->> 'w') ~ '^[0-9]{1,5}$' then (new.attachment ->> 'w')::int end,
      'h', case when (new.attachment ->> 'h') ~ '^[0-9]{1,5}$' then (new.attachment ->> 'h')::int end,
      'expires_at', to_char((now() + make_interval(days => case when split_part(p, '/', 1) = 'big' then big_days else small_days end))
                            at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
  end if;
  if new.reply_to is not null then
    select author_name, content, channel, attachment into parent from messages where id = new.reply_to;
    if found and parent.channel = new.channel then
      new.reply_author := parent.author_name;
      new.reply_excerpt := left(coalesce(nullif(parent.content, ''), parent.attachment ->> 'name', ''), 80);
    else
      new.reply_to := null;
    end if;
  end if;
  return new;
end $$;

grant execute on function public.can_use_channel(text), public.is_admin(), public.is_banned(), public.dm_key(text, text), public.set_banned(text, boolean) to authenticated;

-- Every hour, mark expired files as gone so chats show "File expired".
-- Backblaze deletes the files themselves with its lifecycle rules.
create or replace function public.nexus_expire_files() returns void
language sql security definer set search_path = public as $$
  update messages set attachment = (attachment - 'path') || '{"gone": true}'::jsonb
  where attachment is not null and attachment ->> 'gone' is null
    and (attachment ->> 'expires_at')::timestamptz < now()
$$;
revoke all on function public.nexus_expire_files() from public, anon, authenticated;

create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname = 'nexus-expire-files';
select cron.schedule('nexus-expire-files', '17 * * * *', 'select public.nexus_expire_files()');
