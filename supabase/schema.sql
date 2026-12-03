-- Collector — Supabase schema. Paste into Supabase → SQL Editor and run once.

-- Reports ----------------------------------------------------------------
create table if not exists public.reports (
  id                uuid primary key default gen_random_uuid(),
  created_at        timestamptz not null default now(),   -- server time, not spoofable
  user_id           uuid references auth.users (id) on delete set null,
  username          text not null check (char_length(username) between 1 and 60),
  lat               double precision not null check (lat between -90 and 90),
  lng               double precision not null check (lng between -180 and 180),
  accuracy_m        real,
  location_adjusted boolean not null default false,
  category          text check (char_length(category) <= 60),
  notes             text check (char_length(notes) <= 500),
  photo_path        text not null,
  status            text not null default 'pending'
                    check (status in ('pending', 'collected', 'not_found')),
  collected_at      timestamptz,
  collected_by      uuid references auth.users (id) on delete set null
);
create index if not exists reports_status_created_idx on public.reports (status, created_at);

-- Operators (truck crews / municipal staff) ---------------------------------
-- Add one with:  insert into public.operators (user_id)
--                select id from auth.users where email = 'crew@example.org';
create table if not exists public.operators (
  user_id uuid primary key references auth.users (id) on delete cascade
);

create or replace function public.is_operator()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.operators where user_id = auth.uid());
$$;
grant execute on function public.is_operator() to authenticated;

-- Row level security ------------------------------------------------------
-- Residents use anonymous sign-in, so every visitor is "authenticated".
alter table public.reports   enable row level security;
alter table public.operators enable row level security;

drop policy if exists "reports readable" on public.reports;
create policy "reports readable" on public.reports
  for select to authenticated using (true);

drop policy if exists "residents create own pending reports" on public.reports;
create policy "residents create own pending reports" on public.reports
  for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending' and collected_at is null);

drop policy if exists "operators update reports" on public.reports;
create policy "operators update reports" on public.reports
  for update to authenticated using (public.is_operator()) with check (public.is_operator());

drop policy if exists "residents delete own pending reports" on public.reports;
create policy "residents delete own pending reports" on public.reports
  for delete to authenticated using (user_id = auth.uid() and status = 'pending');

-- No policies on operators: only the dashboard / service role can edit it.

-- Explicit table privileges (projects created with "automatically expose new
-- tables" turned off have none). RLS above still decides which rows.
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.reports to authenticated;

-- Photo storage -----------------------------------------------------------
-- Public bucket: photos are readable by URL. Uploads only into the user's own
-- folder (<user id>/<file>.jpg), JPEG only, max 5 MB.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', true, 5242880, array['image/jpeg'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "upload own photos" on storage.objects;
create policy "upload own photos" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);

-- Storage needs SELECT on a file before it lets you delete it.
drop policy if exists "read own photos" on storage.objects;
create policy "read own photos" on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "delete own photos" on storage.objects;
create policy "delete own photos" on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);
