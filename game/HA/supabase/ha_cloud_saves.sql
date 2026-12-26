-- HA / 伊利卡拉 云存档 v2（多槽位 + 头像字段 + 压缩编码 + 总配额）
-- 幂等脚本：可直接在旧项目的 Supabase SQL Editor 中重复执行。
-- 不会修改或删除旧的 submissions 表；会把旧版单槽位 ha_cloud_saves 自动迁移为多槽位结构。

-- ============================================================
-- 1. 云存档槽位表（每用户多行，总配额 100 KB）
-- ============================================================
create table if not exists public.ha_cloud_saves (
  user_id      uuid not null references auth.users(id) on delete cascade,
  slot_id      uuid not null default gen_random_uuid(),
  name         text not null default '云存档',
  payload      text not null,
  encoding     text not null default 'json',
  size_bytes   integer not null default 0,
  save_version integer not null default 2,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint ha_cloud_saves_pkey primary key (user_id, slot_id)
);

-- 旧版单槽位表补列
alter table public.ha_cloud_saves add column if not exists slot_id uuid;
alter table public.ha_cloud_saves add column if not exists name text;
alter table public.ha_cloud_saves add column if not exists payload text;
alter table public.ha_cloud_saves add column if not exists encoding text;
alter table public.ha_cloud_saves add column if not exists size_bytes integer;
alter table public.ha_cloud_saves add column if not exists save_version integer;
alter table public.ha_cloud_saves add column if not exists created_at timestamptz;
alter table public.ha_cloud_saves add column if not exists updated_at timestamptz;

-- 把旧单槽位数据补成合法的新结构；旧的单条记录命名为「旧云存档」
update public.ha_cloud_saves set slot_id = gen_random_uuid() where slot_id is null;
update public.ha_cloud_saves set name = '旧云存档' where name is null or trim(name) = '';
update public.ha_cloud_saves set encoding = 'json' where encoding is null or trim(encoding) = '';
update public.ha_cloud_saves set size_bytes = octet_length(payload) where size_bytes is null or size_bytes <= 0;
update public.ha_cloud_saves set save_version = 2 where save_version is null;
update public.ha_cloud_saves set created_at = now() where created_at is null;
update public.ha_cloud_saves set updated_at = coalesce(created_at, now()) where updated_at is null;

alter table public.ha_cloud_saves alter column slot_id set default gen_random_uuid();
alter table public.ha_cloud_saves alter column slot_id set not null;
alter table public.ha_cloud_saves alter column name set default '云存档';
alter table public.ha_cloud_saves alter column name set not null;
alter table public.ha_cloud_saves alter column payload set not null;
alter table public.ha_cloud_saves alter column encoding set default 'json';
alter table public.ha_cloud_saves alter column encoding set not null;
alter table public.ha_cloud_saves alter column size_bytes set default 0;
alter table public.ha_cloud_saves alter column size_bytes set not null;
alter table public.ha_cloud_saves alter column save_version set default 2;
alter table public.ha_cloud_saves alter column save_version set not null;
alter table public.ha_cloud_saves alter column created_at set default now();
alter table public.ha_cloud_saves alter column created_at set not null;
alter table public.ha_cloud_saves alter column updated_at set default now();
alter table public.ha_cloud_saves alter column updated_at set not null;

-- 主键迁移：旧表是 (user_id)，新表是 (user_id, slot_id)
do $$
declare
  pk record;
begin
  select conname, pg_get_constraintdef(oid) as def
    into pk
    from pg_constraint
   where conrelid = 'public.ha_cloud_saves'::regclass
     and contype = 'p';
  if pk is null then
    alter table public.ha_cloud_saves add constraint ha_cloud_saves_pkey primary key (user_id, slot_id);
  elsif pk.def not like 'PRIMARY KEY (user_id, slot_id)%' then
    execute format('alter table public.ha_cloud_saves drop constraint %I', pk.conname);
    alter table public.ha_cloud_saves add constraint ha_cloud_saves_pkey primary key (user_id, slot_id);
  end if;
end $$;

-- 约束（幂等重建）
alter table public.ha_cloud_saves drop constraint if exists ha_cloud_saves_payload_size_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_payload_size_check
  check (octet_length(payload) between 2 and 102400);

alter table public.ha_cloud_saves drop constraint if exists ha_cloud_saves_size_bytes_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_size_bytes_check
  check (size_bytes between 1 and 102400);

alter table public.ha_cloud_saves drop constraint if exists ha_cloud_saves_save_version_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_save_version_check
  check (save_version between 1 and 9999);

alter table public.ha_cloud_saves drop constraint if exists ha_cloud_saves_name_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_name_check
  check (char_length(name) between 1 and 40);

alter table public.ha_cloud_saves drop constraint if exists ha_cloud_saves_encoding_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_encoding_check
  check (char_length(encoding) between 1 and 40);

alter table public.ha_cloud_saves enable row level security;
revoke all on table public.ha_cloud_saves from anon, authenticated;
grant select, insert, update, delete on table public.ha_cloud_saves to authenticated;

drop policy if exists "ha_cloud_saves_owner_all" on public.ha_cloud_saves;
create policy "ha_cloud_saves_owner_all"
  on public.ha_cloud_saves
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- 写入前触发器：服务端强制 100 KB 总配额、计算 size_bytes、维护 updated_at
-- 使用按用户 advisory xact lock，避免并发上传同时通过检查。
drop trigger if exists ha_cloud_saves_touch_updated_at on public.ha_cloud_saves;
drop function if exists public.ha_cloud_saves_touch_updated_at();
drop trigger if exists ha_cloud_saves_before_write on public.ha_cloud_saves;

create or replace function public.ha_cloud_saves_before_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  total_bytes bigint;
  row_bytes integer;
begin
  if tg_op = 'UPDATE' and (new.user_id is distinct from old.user_id or new.slot_id is distinct from old.slot_id) then
    raise exception 'slot_identity_immutable' using errcode = 'P0001';
  end if;

  row_bytes := octet_length(new.payload);
  if row_bytes is null or row_bytes < 2 then
    raise exception 'cloud_payload_invalid' using errcode = 'P0001';
  end if;

  new.size_bytes := row_bytes;
  new.updated_at := now();

  perform pg_advisory_xact_lock(hashtext(new.user_id::text)::bigint);
  select coalesce(sum(octet_length(payload)), 0)::bigint
    into total_bytes
    from public.ha_cloud_saves
   where user_id = new.user_id
     and (tg_op = 'INSERT' or slot_id <> new.slot_id);

  if total_bytes + row_bytes > 102400 then
    raise exception 'cloud_quota_exceeded' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke all on function public.ha_cloud_saves_before_write() from public;
grant execute on function public.ha_cloud_saves_before_write() to authenticated;

create trigger ha_cloud_saves_before_write
  before insert or update on public.ha_cloud_saves
  for each row
  execute function public.ha_cloud_saves_before_write();

-- ============================================================
-- 2. 用户资料表（头像 URL 字段）
-- ============================================================
create table if not exists public.ha_cloud_profiles (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  avatar_url text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ha_cloud_profiles_avatar_check check (char_length(avatar_url) <= 1024)
);

alter table public.ha_cloud_profiles add column if not exists avatar_url text;
alter table public.ha_cloud_profiles add column if not exists created_at timestamptz;
alter table public.ha_cloud_profiles add column if not exists updated_at timestamptz;
update public.ha_cloud_profiles set avatar_url = '' where avatar_url is null;
update public.ha_cloud_profiles set created_at = now() where created_at is null;
update public.ha_cloud_profiles set updated_at = coalesce(created_at, now()) where updated_at is null;

alter table public.ha_cloud_profiles alter column avatar_url set default '';
alter table public.ha_cloud_profiles alter column avatar_url set not null;
alter table public.ha_cloud_profiles alter column created_at set default now();
alter table public.ha_cloud_profiles alter column created_at set not null;
alter table public.ha_cloud_profiles alter column updated_at set default now();
alter table public.ha_cloud_profiles alter column updated_at set not null;

alter table public.ha_cloud_profiles drop constraint if exists ha_cloud_profiles_avatar_check;
alter table public.ha_cloud_profiles
  add constraint ha_cloud_profiles_avatar_check
  check (char_length(avatar_url) <= 1024);

alter table public.ha_cloud_profiles enable row level security;
revoke all on table public.ha_cloud_profiles from anon, authenticated;
grant select, insert, update, delete on table public.ha_cloud_profiles to authenticated;

drop policy if exists "ha_cloud_profiles_owner_all" on public.ha_cloud_profiles;
create policy "ha_cloud_profiles_owner_all"
  on public.ha_cloud_profiles
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create or replace function public.ha_cloud_profiles_touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.ha_cloud_profiles_touch_updated_at() from public;
grant execute on function public.ha_cloud_profiles_touch_updated_at() to authenticated;

drop trigger if exists ha_cloud_profiles_touch_updated_at on public.ha_cloud_profiles;
create trigger ha_cloud_profiles_touch_updated_at
  before insert or update on public.ha_cloud_profiles
  for each row
  execute function public.ha_cloud_profiles_touch_updated_at();

-- 可选：检查结果
-- select column_name, data_type, is_nullable
-- from information_schema.columns
-- where table_schema = 'public' and table_name in ('ha_cloud_saves','ha_cloud_profiles')
-- order by table_name, ordinal_position;