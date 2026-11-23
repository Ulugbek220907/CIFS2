-- 0017_subject_links.sql
-- Some Level 4 subjects have no quizzes: their page is a single button that opens a Notion page
-- (e.g. Introduction to International Relations -> "Coursework Report Prep"). The admin sets that link here.
-- Anyone can read the links; only admins can change them. Safe to run more than once. Requires 0010 (is_admin).

create table if not exists public.subject_links (
  subject text primary key check (char_length(subject) between 1 and 120),
  url text not null check (url ~ '^https://[^[:space:]]+$' and char_length(url) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.subject_links enable row level security;

drop policy if exists "subject_links are readable by anyone" on public.subject_links;
create policy "subject_links are readable by anyone" on public.subject_links for select using (true);

drop policy if exists "subject_links are insertable by admins" on public.subject_links;
create policy "subject_links are insertable by admins" on public.subject_links for insert with check ((select public.is_admin()));

drop policy if exists "subject_links are updatable by admins" on public.subject_links;
create policy "subject_links are updatable by admins" on public.subject_links for update using ((select public.is_admin())) with check ((select public.is_admin()));

drop policy if exists "subject_links are deletable by admins" on public.subject_links;
create policy "subject_links are deletable by admins" on public.subject_links for delete using ((select public.is_admin()));

select pg_notify('pgrst', 'reload schema');
