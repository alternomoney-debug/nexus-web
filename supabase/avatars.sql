-- Nexus Chat profile pictures. Run once in the Nexus-chat project.
-- The picture itself is stored on Backblaze under avatars/<user id>/; this keeps track of which one is yours.
alter table public.profiles add column if not exists avatar text not null default '';
alter table public.profiles drop constraint if exists profiles_avatar_check;
alter table public.profiles add constraint profiles_avatar_check
  check (avatar = '' or avatar ~ '^avatars/[0-9a-f-]{36}/[0-9a-f-]{36}\.(webp|png|jpg)$');

-- Sets your own picture ('' removes it) and returns the old one so it can be deleted.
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
  select avatar into old from profiles where id = auth.uid();
  update profiles set avatar = path where id = auth.uid();
  return coalesce(old, '');
end $$;
revoke execute on function public.set_avatar(text) from public, anon;
grant execute on function public.set_avatar(text) to authenticated;

select 'profile pictures ready' as result;
