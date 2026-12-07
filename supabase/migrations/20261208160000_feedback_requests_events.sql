-- Dec 8: "How was your shift?", requests to the office, events with RSVP.
--  * After punching out, one tap from 1 to 5, optional reasons and comment; anonymous if the person wants.
--    A 1 alerts the clinic's managers; three low ratings in a row from the same person alert HR.
--  * Office requests: broken equipment, supplies, orthotic material, IT, building, HR… routed per category
--    (and clinic) to chosen people, else to the clinic's managers; status and comments, everyone told.
--  * Events: team meetings, training days, parties; invitations by clinic and position, RSVP, reminders
--    the day before, attendance.

-- ================================================================ shift feedback

alter table public.locations add column shift_feedback boolean not null default true;

create table public.shift_feedback (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  location_id uuid not null references public.locations on delete cascade,
  punch_id uuid unique references public.punches on delete set null,
  date date not null,
  mood smallint not null check (mood between 1 and 5),
  tags text[] not null default '{}' check (tags <@ array['busy', 'understaffed', 'late_patients', 'equipment', 'difficult_patient', 'great_team', 'learned', 'calm']::text[]),
  comment text check (length(comment) <= 1000),
  anonymous boolean not null default false,
  created_at timestamptz not null default now()
);
create index on public.shift_feedback (location_id, date);
create index on public.shift_feedback (person_id, created_at desc);
create trigger fill_account before insert or update of account_id on public.shift_feedback
  for each row execute function app.fill_account();
alter table public.shift_feedback enable row level security;
create policy "people read their own feedback" on public.shift_feedback for select to authenticated
  using (person_id = (select app.my_person_id()));

-- The last punch-out (within 12 h) not rated yet, if the clinic asks for feedback.
create function public.my_pending_feedback() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('punch_id', pu.id, 'location_id', pu.location_id, 'occurred_at', pu.occurred_at, 'location_name', l.name)
  from public.punches pu
  join public.locations l on l.id = pu.location_id and l.shift_feedback
  where pu.person_id = app.my_person_id() and pu.kind = 'out' and pu.occurred_at > now() - interval '12 hours'
    and not exists (select 1 from public.shift_feedback f where f.punch_id = pu.id)
    and pu.occurred_at = (select max(x.occurred_at) from public.punches x where x.person_id = pu.person_id and x.occurred_at <= now())
  order by pu.occurred_at desc limit 1
$$;

create function public.submit_shift_feedback(p_punch_id uuid, p_mood integer, p_tags text[] default '{}', p_comment text default null,
                                             p_anonymous boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_punch public.punches;
  v_loc public.locations;
  v_name text;
  v_recent smallint[];
begin
  select * into v_punch from public.punches where id = p_punch_id and person_id = app.my_person_id() and kind = 'out';
  if v_punch.id is null or v_punch.occurred_at < now() - interval '24 hours' then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if p_mood is null or p_mood not between 1 and 5 then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  select * into v_loc from public.locations where id = v_punch.location_id;
  begin
    insert into public.shift_feedback (account_id, person_id, location_id, punch_id, date, mood, tags, comment, anonymous)
    values (v_loc.account_id, v_punch.person_id, v_loc.id, v_punch.id, (v_punch.occurred_at at time zone v_loc.timezone)::date, p_mood,
            coalesce(p_tags, '{}'), nullif(btrim(coalesce(p_comment, '')), ''), coalesce(p_anonymous, false));
  exception
    when unique_violation then return jsonb_build_object('ok', false, 'reason', 'already');
    when check_violation then return jsonb_build_object('ok', false, 'reason', 'invalid');
  end;
  v_name := case when p_anonymous then null else app.person_name(v_punch.person_id) end;
  if p_mood = 1 then
    perform app.notify(app.schedulers_of(v_loc.id),
      'Quart difficile', coalesce(v_name, 'Quelqu''un') || ' a trouvé son quart difficile (' || v_loc.name || ')'
        || coalesce(' : « ' || nullif(btrim(coalesce(p_comment, '')), '') || ' »', '.'),
      'Hard shift', coalesce(v_name, 'Someone') || ' found their shift hard (' || v_loc.name || ')'
        || coalesce(': "' || nullif(btrim(coalesce(p_comment, '')), '') || '"', '.'),
      jsonb_build_object('type', 'feedback', 'location_id', v_loc.id));
  end if;
  -- Three low ratings in a row (2 or less) from the same person: HR is told, even when anonymous to managers
  select array_agg(mood) into v_recent from (
    select mood from public.shift_feedback where person_id = v_punch.person_id order by created_at desc limit 3) x;
  if cardinality(v_recent) = 3 and 2 >= all (v_recent)
     and app.remind_once('feedback-low-' || v_punch.person_id || '-' || to_char(now(), 'IYYY-IW')) then
    perform app.notify(app.hr_contacts(v_punch.person_id),
      'À surveiller', app.person_name(v_punch.person_id) || ' a noté ses 3 derniers quarts comme difficiles. Un suivi pourrait aider.',
      'Worth a check-in', app.person_name(v_punch.person_id) || ' rated their last 3 shifts as hard. A check-in could help.',
      jsonb_build_object('type', 'feedback', 'person_id', v_punch.person_id));
  end if;
  return jsonb_build_object('ok', true);
end
$$;

-- Managers: feedback at clinics where I schedule (names hidden when anonymous).
create function public.feedback_report(p_from date, p_to date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', f.id, 'location_id', f.location_id, 'date', f.date, 'mood', f.mood, 'tags', f.tags, 'comment', f.comment,
      'person_id', case when f.anonymous then null else f.person_id end,
      'name', case when f.anonymous then null else app.person_name(f.person_id) end
    ) order by f.date desc, f.created_at desc), '[]'::jsonb)
  from public.shift_feedback f
  where f.account_id = app.my_account_id() and f.date between p_from and p_to
    and (app.can(f.location_id, 'schedule') or app.can(f.location_id, 'reports'))
$$;

-- ================================================================ office requests

create table public.help_requests (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  location_id uuid not null references public.locations on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  category text not null check (category in ('equipment', 'supplies', 'orthotics', 'it', 'facility', 'hr', 'other')),
  title text not null check (length(btrim(title)) between 1 and 160),
  body text check (length(body) <= 4000),
  urgency text not null default 'normal' check (urgency in ('low', 'normal', 'high')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'done', 'cancelled')),
  assigned_to uuid references public.persons on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz
);
create index on public.help_requests (location_id, status);
create index on public.help_requests (person_id, created_at desc);
create trigger fill_account before insert or update of account_id on public.help_requests
  for each row execute function app.fill_account();

create table public.help_comments (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  request_id uuid not null references public.help_requests on delete cascade,
  person_id uuid references public.persons on delete set null,
  body text not null check (length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index on public.help_comments (request_id, created_at);

-- Who handles a category: people chosen for it (at this clinic, or at every clinic); else the clinic's managers
-- (HR requests: the person's HR contacts).
create table public.help_routes (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  category text not null check (category in ('equipment', 'supplies', 'orthotics', 'it', 'facility', 'hr', 'other')),
  location_id uuid references public.locations on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  unique nulls not distinct (category, location_id, person_id)
);
create trigger fill_account before insert or update of account_id on public.help_routes
  for each row execute function app.fill_account();

create function app.help_handlers(p_category text, p_location_id uuid, p_person_id uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select array_agg(distinct r.person_id) from public.help_routes r
     join public.locations l on l.id = p_location_id and l.account_id = r.account_id
     where r.category = p_category and (r.location_id = p_location_id or r.location_id is null)),
    case when p_category = 'hr' then app.hr_contacts(p_person_id) else app.schedulers_of(p_location_id) end)
$$;

create function app.handles_request(p_request public.help_requests) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.my_person_id() = any (app.help_handlers(p_request.category, p_request.location_id, p_request.person_id))
      or (p_request.category <> 'hr' and app.can(p_request.location_id, 'schedule'))
$$;

alter table public.help_requests enable row level security;
alter table public.help_comments enable row level security;
alter table public.help_routes enable row level security;
create policy "requester and handlers read requests" on public.help_requests for select to authenticated
  using (person_id = (select app.my_person_id()) or app.handles_request(help_requests));
create policy "requester and handlers read comments" on public.help_comments for select to authenticated
  using (exists (select 1 from public.help_requests r where r.id = request_id
                 and (r.person_id = (select app.my_person_id()) or app.handles_request(r))));
create policy "members read routes" on public.help_routes for select to authenticated
  using (account_id = (select app.my_account_id()));
create policy "admins and managers set routes" on public.help_routes for all to authenticated
  using (account_id = (select app.my_account_id()) and (app.is_admin() or (location_id is not null and app.can(location_id, 'schedule'))))
  with check (account_id = (select app.my_account_id()) and (app.is_admin() or (location_id is not null and app.can(location_id, 'schedule'))));

create function public.create_help_request(p_location_id uuid, p_category text, p_title text, p_body text default null,
                                           p_urgency text default 'normal') returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_r public.help_requests;
  v_loc text;
begin
  if v_me is null or not (p_location_id in (select app.my_location_ids()) or app.can(p_location_id, 'schedule')) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  begin
    insert into public.help_requests (location_id, person_id, category, title, body, urgency)
    values (p_location_id, v_me, p_category, btrim(coalesce(p_title, '')), nullif(btrim(coalesce(p_body, '')), ''), coalesce(p_urgency, 'normal'))
    returning * into v_r;
  exception when check_violation then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end;
  select name into v_loc from public.locations where id = p_location_id;
  perform app.notify(array(select x from unnest(app.help_handlers(v_r.category, v_r.location_id, v_r.person_id)) x where x <> v_me),
    case when v_r.urgency = 'high' then 'Demande urgente : ' else 'Nouvelle demande : ' end || v_r.title,
    app.person_name(v_me) || ' · ' || v_loc,
    case when v_r.urgency = 'high' then 'Urgent request: ' else 'New request: ' end || v_r.title,
    app.person_name(v_me) || ' · ' || v_loc,
    jsonb_build_object('type', 'help', 'request_id', v_r.id));
  return jsonb_build_object('ok', true, 'id', v_r.id);
end
$$;

-- Handlers change the status or take it; the requester can cancel.
create function public.update_help_request(p_id uuid, p_status text, p_assign_to_me boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_r public.help_requests;
  v_me uuid := app.my_person_id();
  v_fr text;
  v_en text;
begin
  select * into v_r from public.help_requests where id = p_id for update;
  if v_r.id is null then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if not app.handles_request(v_r) and not (v_r.person_id = v_me and p_status = 'cancelled') then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if p_status not in ('open', 'in_progress', 'done', 'cancelled') then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  update public.help_requests
  set status = p_status, updated_at = now(),
      closed_at = case when p_status in ('done', 'cancelled') then now() else null end,
      assigned_to = case when p_assign_to_me then v_me else assigned_to end
  where id = p_id returning * into v_r;
  if v_r.person_id <> v_me then
    v_fr := case p_status when 'in_progress' then 'en cours' when 'done' then 'réglée' when 'cancelled' then 'annulée' else 'rouverte' end;
    v_en := case p_status when 'in_progress' then 'in progress' when 'done' then 'done' when 'cancelled' then 'cancelled' else 'reopened' end;
    perform app.notify(array[v_r.person_id], 'Votre demande : ' || v_fr, v_r.title || ' (' || app.person_name(v_me) || ')',
      'Your request: ' || v_en, v_r.title || ' (' || app.person_name(v_me) || ')', jsonb_build_object('type', 'help', 'request_id', v_r.id));
  end if;
  return jsonb_build_object('ok', true);
end
$$;

create function public.comment_help_request(p_id uuid, p_body text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_r public.help_requests;
  v_me uuid := app.my_person_id();
  v_to uuid[];
begin
  select * into v_r from public.help_requests where id = p_id;
  if v_r.id is null or not (v_r.person_id = v_me or app.handles_request(v_r)) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if length(btrim(coalesce(p_body, ''))) not between 1 and 2000 then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  insert into public.help_comments (account_id, request_id, person_id, body) values (v_r.account_id, p_id, v_me, btrim(p_body));
  update public.help_requests set updated_at = now() where id = p_id;
  v_to := case when v_r.person_id <> v_me then array[v_r.person_id]
               when v_r.assigned_to is not null then array[v_r.assigned_to]
               else app.help_handlers(v_r.category, v_r.location_id, v_r.person_id) end;
  perform app.notify(array(select x from unnest(v_to) x where x is not null and x <> v_me),
    'Demande : ' || v_r.title, app.person_name(v_me) || ' : ' || left(btrim(p_body), 200),
    'Request: ' || v_r.title, app.person_name(v_me) || ': ' || left(btrim(p_body), 200),
    jsonb_build_object('type', 'help', 'request_id', v_r.id));
  return jsonb_build_object('ok', true);
end
$$;

-- ================================================================ events

create table public.events (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  title text not null check (length(btrim(title)) between 1 and 160),
  description text check (length(description) <= 4000),
  place text check (length(place) <= 200),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  -- invited: people working at these clinics (empty = every clinic), with these positions (empty = all)
  location_ids uuid[] not null default '{}',
  job_role_ids uuid[] not null default '{}',
  rsvp boolean not null default true,
  created_by uuid references public.persons on delete set null,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  check (ends_at > starts_at and ends_at - starts_at <= interval '7 days')
);
create index on public.events (account_id, starts_at);
create trigger fill_account before insert or update of account_id on public.events
  for each row execute function app.fill_account();

create table public.event_responses (
  event_id uuid not null references public.events on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  response text check (response in ('yes', 'no', 'maybe')),
  responded_at timestamptz,
  attended boolean,
  primary key (event_id, person_id)
);

create function app.event_invitees(p_event public.events) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select distinct e.person_id
  from public.employments e
  join public.employment_locations el on el.employment_id = e.id
  join public.locations l on l.id = el.location_id and l.account_id = p_event.account_id
  join public.persons p on p.id = e.person_id and p.access_revoked_at is null
  where (cardinality(p_event.location_ids) = 0 or el.location_id = any (p_event.location_ids))
    and (cardinality(p_event.job_role_ids) = 0 or e.job_role_id = any (p_event.job_role_ids))
    and (e.end_date is null or e.end_date >= (p_event.starts_at at time zone 'America/Toronto')::date)
$$;

-- Organizers: schedulers of every clinic invited (the owner or an admin for "every clinic").
create function app.can_organize(p_account_id uuid, p_location_ids uuid[]) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_account_id = app.my_account_id() and case
    when cardinality(p_location_ids) = 0 then app.is_admin()
    else not exists (select 1 from unnest(p_location_ids) x where not app.can(x, 'schedule')) end
$$;

-- (helpers read the other table directly, so the two policies don't call each other)
create function app.invited_to_event(p_event_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.event_responses r where r.event_id = p_event_id and r.person_id = app.my_person_id())
$$;
create function app.organizes_event(p_event_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.events e where e.id = p_event_id and app.can_organize(e.account_id, e.location_ids))
$$;
alter table public.events enable row level security;
alter table public.event_responses enable row level security;
create policy "invitees and organizers read events" on public.events for select to authenticated
  using (account_id = (select app.my_account_id()) and (app.can_organize(account_id, location_ids) or app.invited_to_event(id)));
create policy "organizers and the person read responses" on public.event_responses for select to authenticated
  using (person_id = (select app.my_person_id()) or app.organizes_event(event_id));

-- Create or change an event (p_id null = new). Invitations go out on creation; a change of time tells everyone.
create function public.save_event(p_id uuid, p_title text, p_description text, p_place text, p_starts_at timestamptz, p_ends_at timestamptz,
                                  p_location_ids uuid[], p_job_role_ids uuid[], p_rsvp boolean default true) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.events;
  v_old public.events;
  v_people uuid[];
  v_when_fr text;
  v_when_en text;
begin
  if not app.can_organize(app.my_account_id(), coalesce(p_location_ids, '{}')) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if p_id is not null then
    select * into v_old from public.events where id = p_id and account_id = app.my_account_id() for update;
    if v_old.id is null or not app.can_organize(v_old.account_id, v_old.location_ids) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  end if;
  begin
    if p_id is null then
      insert into public.events (title, description, place, starts_at, ends_at, location_ids, job_role_ids, rsvp, created_by)
      values (btrim(p_title), nullif(btrim(coalesce(p_description, '')), ''), nullif(btrim(coalesce(p_place, '')), ''), p_starts_at, p_ends_at,
              coalesce(p_location_ids, '{}'), coalesce(p_job_role_ids, '{}'), coalesce(p_rsvp, true), app.my_person_id())
      returning * into v_ev;
    else
      update public.events set title = btrim(p_title), description = nullif(btrim(coalesce(p_description, '')), ''),
        place = nullif(btrim(coalesce(p_place, '')), ''), starts_at = p_starts_at, ends_at = p_ends_at,
        location_ids = coalesce(p_location_ids, '{}'), job_role_ids = coalesce(p_job_role_ids, '{}'), rsvp = coalesce(p_rsvp, true)
      where id = p_id returning * into v_ev;
    end if;
  exception when check_violation or not_null_violation then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end;
  -- Invitees: new ones are added; people no longer invited are removed if they hadn't answered
  insert into public.event_responses (event_id, person_id)
  select v_ev.id, x from app.event_invitees(v_ev) x on conflict do nothing;
  delete from public.event_responses r where r.event_id = v_ev.id and r.response is null
    and r.person_id not in (select x from app.event_invitees(v_ev) x);
  v_when_fr := to_char(v_ev.starts_at at time zone 'America/Toronto', 'DD/MM HH24:MI');
  v_when_en := to_char(v_ev.starts_at at time zone 'America/Toronto', 'Mon DD, HH24:MI');
  if p_id is null or v_old.starts_at <> v_ev.starts_at or v_old.ends_at <> v_ev.ends_at then
    select array_agg(r.person_id) into v_people from public.event_responses r where r.event_id = v_ev.id and coalesce(r.response, '') <> 'no';
    perform app.notify(coalesce(v_people, '{}'),
      case when p_id is null then 'Invitation : ' else 'Événement modifié : ' end || v_ev.title,
      v_when_fr || coalesce(' · ' || v_ev.place, '') || case when v_ev.rsvp then '. Répondez dans l''app.' else '.' end,
      case when p_id is null then 'Invitation: ' else 'Event changed: ' end || v_ev.title,
      v_when_en || coalesce(' · ' || v_ev.place, '') || case when v_ev.rsvp then '. Reply in the app.' else '.' end,
      jsonb_build_object('type', 'event', 'event_id', v_ev.id));
  end if;
  return jsonb_build_object('ok', true, 'id', v_ev.id);
end
$$;

create function public.cancel_event(p_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.events;
begin
  select * into v_ev from public.events where id = p_id and cancelled_at is null;
  if v_ev.id is null or not app.can_organize(v_ev.account_id, v_ev.location_ids) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  update public.events set cancelled_at = now() where id = p_id;
  perform app.notify(array(select person_id from public.event_responses where event_id = p_id and coalesce(response, '') <> 'no'),
    'Annulé : ' || v_ev.title, to_char(v_ev.starts_at at time zone 'America/Toronto', 'DD/MM HH24:MI'),
    'Cancelled: ' || v_ev.title, to_char(v_ev.starts_at at time zone 'America/Toronto', 'Mon DD, HH24:MI'),
    jsonb_build_object('type', 'event', 'event_id', p_id));
  return jsonb_build_object('ok', true);
end
$$;

create function public.respond_event(p_id uuid, p_response text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_response not in ('yes', 'no', 'maybe') then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  update public.event_responses r set response = p_response, responded_at = now()
  where r.event_id = p_id and r.person_id = app.my_person_id()
    and exists (select 1 from public.events e where e.id = p_id and e.cancelled_at is null and e.ends_at > now());
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end
$$;

create function public.my_events() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'title', e.title, 'description', e.description, 'place', e.place, 'starts_at', e.starts_at, 'ends_at', e.ends_at,
      'rsvp', e.rsvp, 'cancelled', e.cancelled_at is not null, 'response', r.response,
      'going', (select count(*) from public.event_responses x where x.event_id = e.id and x.response = 'yes')
    ) order by e.starts_at), '[]'::jsonb)
  from public.event_responses r
  join public.events e on e.id = r.event_id
  where r.person_id = app.my_person_id() and e.ends_at > now() - interval '1 day'
$$;

-- Organizers: events with each invitee's answer and attendance.
create function public.events_overview(p_from date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'title', e.title, 'description', e.description, 'place', e.place, 'starts_at', e.starts_at, 'ends_at', e.ends_at,
      'location_ids', e.location_ids, 'job_role_ids', e.job_role_ids, 'rsvp', e.rsvp, 'cancelled', e.cancelled_at is not null,
      'people', (select coalesce(jsonb_agg(jsonb_build_object('person_id', r.person_id, 'name', app.person_name(r.person_id),
                                                             'response', r.response, 'attended', r.attended) order by app.person_name(r.person_id)), '[]'::jsonb)
                 from public.event_responses r where r.event_id = e.id)
    ) order by e.starts_at), '[]'::jsonb)
  from public.events e
  where e.account_id = app.my_account_id() and e.ends_at >= p_from::timestamp at time zone 'America/Toronto'
    and app.can_organize(e.account_id, e.location_ids)
$$;

create function public.mark_attendance(p_event_id uuid, p_person_id uuid, p_attended boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.events;
begin
  select * into v_ev from public.events where id = p_event_id;
  if v_ev.id is null or not app.can_organize(v_ev.account_id, v_ev.location_ids) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  update public.event_responses set attended = p_attended where event_id = p_event_id and person_id = p_person_id;
  return jsonb_build_object('ok', found);
end
$$;

-- Hourly: reminder the day before (and 1 hour before) to people who said yes or maybe, or haven't answered.
create function app.event_reminders() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_n integer := 0;
  v_people uuid[];
begin
  for v in
    select e.*, case when e.starts_at <= now() + interval '75 minutes' then 'h' else 'd' end as which
    from public.events e
    where e.cancelled_at is null and e.starts_at > now()
      and (e.starts_at <= now() + interval '75 minutes' or e.starts_at between now() + interval '20 hours' and now() + interval '28 hours')
  loop
    continue when not app.remind_once('event-' || v.which || '-' || v.id);
    select array_agg(person_id) into v_people from public.event_responses where event_id = v.id and coalesce(response, 'maybe') <> 'no';
    perform app.notify(coalesce(v_people, '{}'),
      case v.which when 'h' then 'Dans 1 heure : ' else 'Demain : ' end || v.title,
      to_char(v.starts_at at time zone 'America/Toronto', 'HH24:MI') || coalesce(' · ' || v.place, ''),
      case v.which when 'h' then 'In 1 hour: ' else 'Tomorrow: ' end || v.title,
      to_char(v.starts_at at time zone 'America/Toronto', 'HH24:MI') || coalesce(' · ' || v.place, ''),
      jsonb_build_object('type', 'event', 'event_id', v.id));
    v_n := v_n + 1;
  end loop;
  return v_n;
end
$$;

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'events-hourly') then perform cron.unschedule('events-hourly'); end if;
  perform cron.schedule('events-hourly', '*/15 * * * *', 'select app.event_reminders()');
exception when others then
  raise notice 'pg_cron not available (%): run app.event_reminders() every 15 minutes another way', sqlerrm;
end
$$;

revoke execute on function app.help_handlers(text, uuid, uuid), app.event_invitees(public.events), app.event_reminders() from public, anon, authenticated;
grant execute on function app.handles_request(public.help_requests), app.can_organize(uuid, uuid[]),
  app.invited_to_event(uuid), app.organizes_event(uuid) to authenticated;
revoke execute on function public.my_pending_feedback(), public.submit_shift_feedback(uuid, integer, text[], text, boolean), public.feedback_report(date, date),
  public.create_help_request(uuid, text, text, text, text), public.update_help_request(uuid, text, boolean), public.comment_help_request(uuid, text),
  public.save_event(uuid, text, text, text, timestamptz, timestamptz, uuid[], uuid[], boolean), public.cancel_event(uuid), public.respond_event(uuid, text),
  public.my_events(), public.events_overview(date), public.mark_attendance(uuid, uuid, boolean) from public, anon;
grant execute on function public.my_pending_feedback(), public.submit_shift_feedback(uuid, integer, text[], text, boolean), public.feedback_report(date, date),
  public.create_help_request(uuid, text, text, text, text), public.update_help_request(uuid, text, boolean), public.comment_help_request(uuid, text),
  public.save_event(uuid, text, text, text, timestamptz, timestamptz, uuid[], uuid[], boolean), public.cancel_event(uuid), public.respond_event(uuid, text),
  public.my_events(), public.events_overview(date), public.mark_attendance(uuid, uuid, boolean) to authenticated;
