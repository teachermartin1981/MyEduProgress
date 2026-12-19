-- Fraction Mastery student progress. Writes are restricted to the maths-practice Edge Function.
create table if not exists public.maths_practice_progress (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  student_id uuid not null references public.workspace_students(id) on delete cascade,
  module_key text not null,
  completed_lessons integer[] not null default '{}',
  best_score numeric(5,2) not null default 0 check (best_score between 0 and 100),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  last_score numeric(5,2) check (last_score between 0 and 100),
  last_level text,
  last_attempt_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (workspace_id, student_id, module_key)
);
create table if not exists public.maths_practice_attempts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  student_id uuid not null references public.workspace_students(id) on delete cascade,
  module_key text not null,
  practice_level text not null check (practice_level in ('foundation','intermediate','entrance','all')),
  score_percent numeric(5,2) not null check (score_percent between 0 and 100),
  correct_count integer not null check (correct_count >= 0),
  question_count integer not null check (question_count > 0),
  answers jsonb not null default '[]'::jsonb,
  completed_at timestamptz not null default now()
);
create index if not exists idx_maths_progress_workspace_student on public.maths_practice_progress(workspace_id, student_id);
create index if not exists idx_maths_attempts_workspace_student on public.maths_practice_attempts(workspace_id, student_id, completed_at desc);
alter table public.maths_practice_progress enable row level security;
alter table public.maths_practice_attempts enable row level security;
revoke all on public.maths_practice_progress from anon, authenticated;
revoke all on public.maths_practice_attempts from anon, authenticated;
grant all on public.maths_practice_progress to service_role;
grant all on public.maths_practice_attempts to service_role;
