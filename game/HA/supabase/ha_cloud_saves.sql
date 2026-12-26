-- HA / 伊利卡拉 云存档表（幂等，可重复执行）
-- 在旧项目的 Supabase SQL Editor 中执行一次即可；不会修改或删除旧的 submissions 表。
--
-- 设计：
--   * 每个账号只有一行（user_id 主键），总限额自然就是每用户 100 KB；
--   * 仅 authenticated 角色可读写自己的行，anon 无任何权限；
--   * 100 KB 限制同时在服务端用 CHECK 强制，客户端超限也会提前拒绝；
--   * updated_at 由触发器在每次写入时更新为服务端时间。

create table if not exists public.ha_cloud_saves (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  payload      text not null constraint ha_cloud_saves_payload_size_check check (octet_length(payload) between 2 and 102400),
  size_bytes   integer not null constraint ha_cloud_saves_size_bytes_check check (size_bytes between 1 and 102400),
  save_version integer not null default 2 constraint ha_cloud_saves_save_version_check check (save_version between 1 and 9999),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- 如果之前调试过旧版本表结构，补列/修正约束（已是最新结构时不会产生副作用）
alter table public.ha_cloud_saves add column if not exists size_bytes integer;
alter table public.ha_cloud_saves add column if not exists save_version integer default 2;
alter table public.ha_cloud_saves add column if not exists created_at timestamptz default now();
alter table public.ha_cloud_saves add column if not exists updated_at timestamptz default now();

alter table public.ha_cloud_saves
  drop constraint if exists ha_cloud_saves_payload_size_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_payload_size_check
  check (octet_length(payload) between 2 and 102400);

alter table public.ha_cloud_saves
  drop constraint if exists ha_cloud_saves_size_bytes_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_size_bytes_check
  check (size_bytes between 1 and 102400);

alter table public.ha_cloud_saves
  drop constraint if exists ha_cloud_saves_save_version_check;
alter table public.ha_cloud_saves
  add constraint ha_cloud_saves_save_version_check
  check (save_version between 1 and 9999);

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

create or replace function public.ha_cloud_saves_touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.ha_cloud_saves_touch_updated_at() from public;
grant execute on function public.ha_cloud_saves_touch_updated_at() to authenticated;

drop trigger if exists ha_cloud_saves_touch_updated_at on public.ha_cloud_saves;
create trigger ha_cloud_saves_touch_updated_at
  before insert or update on public.ha_cloud_saves
  for each row
  execute function public.ha_cloud_saves_touch_updated_at();

-- 可选：查看表是否就绪
-- select column_name, data_type, is_nullable
-- from information_schema.columns
-- where table_schema = 'public' and table_name = 'ha_cloud_saves'
-- order by ordinal_position;