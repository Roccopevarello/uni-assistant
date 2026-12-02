-- Class summaries: one row per class session (a slide deck a professor posted
-- on Blackboard, or one the student added), with the AI summary of it.
-- The extracted slide text stays server-side; the app reads the summary only.

create table public.class_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  course text not null,
  file_name text not null,
  source text not null check (source in ('blackboard', 'upload')),
  -- Blackboard: bb:<course id>:<content id>:<attachment id>. Upload: upload:<sha-256 of the file>.
  -- Slides can be .pptx, .ppt or PDF.
  source_ref text not null,
  posted_at timestamptz not null default now(),
  session_date date not null,
  slide_count integer not null default 0,
  deck jsonb not null,
  -- skipped: a file that isn't class slides (e.g. a portrait PDF reading); kept so it isn't fetched again.
  status text not null default 'pending' check (status in ('pending', 'done', 'failed', 'skipped')),
  attempts smallint not null default 0,
  summary jsonb,
  error text,
  summarized_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, source_ref)
);
create index class_sessions_user_date on public.class_sessions (user_id, session_date desc);
create index class_sessions_pending on public.class_sessions (user_id) where status in ('pending', 'failed');

-- Blackboard sign-in (once, in the app): the server then checks courses daily.
-- The browser extension, the fallback, sends slides with slides_token instead.
alter table public.profiles
  add column blackboard_refresh_enc text,
  add column blackboard_user_id text,
  add column has_blackboard_login boolean generated always as (blackboard_refresh_enc is not null) stored,
  add column slides_token text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  add column last_slides_sync timestamptz;

alter table public.class_sessions enable row level security;
create policy "own class sessions" on public.class_sessions for select to authenticated using (user_id = auth.uid());

revoke all on public.class_sessions from anon, authenticated;
grant select (id, user_id, course, file_name, source, posted_at, session_date, slide_count, status, summary, error, summarized_at, created_at)
  on public.class_sessions to authenticated;
grant select (has_blackboard_login, slides_token, last_slides_sync) on public.profiles to authenticated;
grant select, insert, update, delete on public.class_sessions to service_role;
