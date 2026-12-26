-- Supabase / Postgres schema for the cricket companion app.
-- Run once in the Supabase SQL editor (or `psql "$DATABASE_URL" -f db/schema.sql`).

create table if not exists matches (
    match_key     text primary key,              -- Cricsheet id, e.g. "1384421"
    match_type    text not null,                 -- 'T20' or 'ODI'
    gender        text,
    match_date    date,
    venue         text,
    city          text,
    competition   text,
    chasing_team  text,
    target        integer not null,
    total_balls   integer not null,
    chase_won     boolean not null,              -- did the side batting second win
    source        text not null default 'cricsheet',
    created_at    timestamptz not null default now()
);

-- One row per delivery of the chase, holding the state *before* that ball.
create table if not exists deliveries (
    match_key       text not null references matches(match_key) on delete cascade,
    seq             integer not null,            -- delivery ordinal in the innings, 0-based
    ball            integer not null,            -- legal balls bowled before this delivery
    score           integer not null,
    wickets         integer not null,
    runs_required   integer not null,
    balls_remaining integer not null,
    primary key (match_key, seq)
);

create index if not exists deliveries_match_ball_idx on deliveries (match_key, ball);
create index if not exists matches_type_date_idx on matches (match_type, match_date desc);
create index if not exists matches_date_idx on matches (match_date desc);
create index if not exists matches_team_idx on matches (chasing_team);

-- Convenience view: the state a live app asks for, with the chase outcome.
create or replace view chase_states as
select d.match_key, m.match_type, m.match_date, m.chasing_team, m.target,
       d.seq, d.ball, d.score, d.wickets, d.runs_required, d.balls_remaining,
       m.chase_won
from deliveries d
join matches m using (match_key);

-- Row level security: the API uses the direct/service role (bypasses RLS).
-- Public anon clients get read-only access and cannot mutate any rows.
alter table matches enable row level security;
alter table deliveries enable row level security;
drop policy if exists "public read" on matches;
create policy "public read" on matches for select using (true);
drop policy if exists "public read" on deliveries;
create policy "public read" on deliveries for select using (true);
