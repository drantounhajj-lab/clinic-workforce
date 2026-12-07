-- Dec 8: smaller gaps.
--  * Chat: a photo or file can be attached to a message; new messages arrive instantly (Supabase Realtime).
--  * Push: Expo's answers are read back; phones that no longer exist are removed, failures are counted.
--  * Time off over several days can start and end at given times (e.g. Monday 13:00 to Wednesday 12:00).
--  * Ontario: in January, owners are told when a company has 25 or more employees in Ontario and no
--    electronic monitoring policy yet (required before March 1).

-- ================================================================ chat attachments

alter table public.chat_messages
  add column attachment_path text check (attachment_path is null or length(attachment_path) <= 500),
  add column attachment_name text check (attachment_name is null or length(attachment_name) between 1 and 200),
  add column attachment_mime text check (attachment_mime is null or length(attachment_mime) <= 120),
  add column attachment_size bigint check (attachment_size is null or attachment_size between 0 and 26214400);
-- A message with a file may have no text
alter table public.chat_messages drop constraint chat_messages_check;
alter table public.chat_messages add constraint chat_messages_body_check
  check (deleted_at is not null or length(btrim(body)) between 1 and 4000 or (attachment_path is not null and length(body) <= 4000));

-- Messages arrive as they're sent (members only, through the table's read policy).
do $$
begin
  alter publication supabase_realtime add table public.chat_messages;
exception when others then
  raise notice 'realtime publication not available (%): the apps keep checking every few seconds', sqlerrm;
end
$$;

create or replace function public.chat_messages_page(p_conversation_id uuid, p_before timestamptz default null, p_limit int default 60) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  if not app.chat_member(p_conversation_id, v_me) then return jsonb_build_object('ok', false, 'reason', 'not_member'); end if;
  return jsonb_build_object('ok', true, 'messages', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', m.id, 'sender_id', m.sender_id, 'sender', app.person_name(m.sender_id), 'mine', m.sender_id = v_me,
      'body', case when m.deleted_at is null then m.body end, 'deleted', m.deleted_at is not null, 'at', m.created_at,
      'attachment', case when m.deleted_at is null and m.attachment_path is not null then jsonb_build_object(
        'path', m.attachment_path, 'name', m.attachment_name, 'mime', m.attachment_mime, 'size', m.attachment_size) end)
      order by m.created_at desc)
    from (select * from public.chat_messages
          where conversation_id = p_conversation_id and (p_before is null or created_at < p_before)
          order by created_at desc limit least(greatest(coalesce(p_limit, 60), 1), 100)) m
  ), '[]'::jsonb));
end
$$;

drop function public.send_chat_message(uuid, text);
-- p_attachment: {path, name, mime, size} of a file already uploaded under <account>/chat/<conversation>/.
create function public.send_chat_message(p_conversation_id uuid, p_body text, p_attachment jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_c public.chat_conversations;
  v_body text := btrim(coalesce(p_body, ''));
  v_msg public.chat_messages;
  v_to uuid[];
  v_name text;
  v_preview text;
  v_path text := nullif(p_attachment ->> 'path', '');
begin
  if v_me is null or not app.chat_member(p_conversation_id, v_me) then
    return jsonb_build_object('ok', false, 'reason', 'not_member');
  end if;
  if length(v_body) > 4000 or (length(v_body) = 0 and v_path is null) then return jsonb_build_object('ok', false, 'reason', 'empty'); end if;
  select * into v_c from public.chat_conversations where id = p_conversation_id;
  if v_path is not null and v_path not like v_c.account_id || '/chat/' || p_conversation_id || '/%' then
    return jsonb_build_object('ok', false, 'reason', 'bad_attachment');
  end if;
  insert into public.chat_messages (conversation_id, account_id, sender_id, body, attachment_path, attachment_name, attachment_mime, attachment_size)
  values (p_conversation_id, v_c.account_id, v_me, v_body, v_path,
          case when v_path is not null then left(coalesce(nullif(p_attachment ->> 'name', ''), 'file'), 200) end,
          case when v_path is not null then left(p_attachment ->> 'mime', 120) end,
          case when v_path is not null then least(greatest((p_attachment ->> 'size')::bigint, 0), 26214400) end)
  returning * into v_msg;
  update public.chat_conversations set last_message_at = v_msg.created_at where id = p_conversation_id;
  insert into public.chat_reads (conversation_id, person_id, last_read_at) values (p_conversation_id, v_me, v_msg.created_at)
  on conflict (conversation_id, person_id) do update set last_read_at = excluded.last_read_at;

  select coalesce(array_agg(x), '{}') into v_to from app.chat_people(p_conversation_id) x
  where x <> v_me
    and not exists (select 1 from public.chat_reads r where r.conversation_id = p_conversation_id and r.person_id = x and r.muted)
    and coalesce((select s.chat_push from public.notification_settings s where s.person_id = x), true);
  if cardinality(v_to) > 0 then
    v_name := app.person_name(v_me);
    v_preview := case when v_body = '' then '📎 ' || v_msg.attachment_name
                      else left(v_body, 140) || case when length(v_body) > 140 then '…' else '' end end;
    if v_c.kind = 'direct' then
      perform app.notify(v_to, v_name, v_preview, v_name, v_preview,
        jsonb_build_object('type', 'chat', 'conversation_id', p_conversation_id));
    else
      perform app.notify(v_to, v_c.title, v_name || ' : ' || v_preview, v_c.title, v_name || ': ' || v_preview,
        jsonb_build_object('type', 'chat', 'conversation_id', p_conversation_id));
    end if;
  end if;
  return jsonb_build_object('ok', true, 'id', v_msg.id, 'at', v_msg.created_at);
end
$$;
revoke execute on function public.send_chat_message(uuid, text, jsonb) from public, anon;
grant execute on function public.send_chat_message(uuid, text, jsonb) to authenticated;

-- Files: chat attachments are read and written by the conversation's members.
create or replace function app.can_read_file(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(p_name, '/', 1) = app.my_account_id()::text and case split_part(p_name, '/', 2)
    when 'documents' then app.is_hr() or exists (
      select 1 from public.document_versions v
      join public.document_views w on w.version_id = v.id
      where v.storage_path = p_name and w.person_id = app.my_person_id() and w.opened_at > now() - interval '15 minutes')
    when 'forms' then split_part(p_name, '/', 3) = app.my_person_id()::text or exists (
      select 1 from public.form_submissions s
      where s.person_id::text = split_part(p_name, '/', 3) and s.answers::text like '%' || p_name || '%'
        and (app.can_manage_person(s.person_id) or (s.location_id is not null and app.can(s.location_id, 'employees'))))
    when 'courses' then app.is_hr() or (split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.can_take_course(split_part(p_name, '/', 3)::uuid))
    when 'people' then
      (split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.can_hr(split_part(p_name, '/', 3)::uuid))
      or (split_part(p_name, '/', 3) = app.my_person_id()::text and exists (
            select 1 from public.person_records r
            where r.storage_path = p_name and r.person_id = app.my_person_id() and r.visible_to_employee))
    when 'chat' then split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.chat_member(split_part(p_name, '/', 3)::uuid, app.my_person_id())
    else false
  end
$$;

create or replace function app.can_write_file(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(p_name, '/', 1) = app.my_account_id()::text and case split_part(p_name, '/', 2)
    when 'documents' then app.is_hr()
    when 'courses' then app.is_hr()
    when 'forms' then split_part(p_name, '/', 3) = app.my_person_id()::text
    when 'people' then split_part(p_name, '/', 3) = app.my_person_id()::text
      or (split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.can_hr(split_part(p_name, '/', 3)::uuid))
    when 'chat' then split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.chat_member(split_part(p_name, '/', 3)::uuid, app.my_person_id())
    else false
  end
$$;

-- ================================================================ push receipts

-- Each call to Expo: which tokens, in order (Expo answers one ticket per message, in the same order).
create table app.push_requests (
  request_id bigint primary key,
  tokens text[] not null,
  created_at timestamptz not null default now(),
  handled_at timestamptz
);
create table app.push_tickets (
  ticket_id text primary key,
  token text not null,
  created_at timestamptz not null default now(),
  receipt_status text,
  receipt_error text,
  checked_at timestamptz
);
create table app.push_receipt_requests (
  request_id bigint primary key,
  created_at timestamptz not null default now(),
  handled_at timestamptz
);
-- What happened to pushes, per day (for support).
create table app.push_stats (
  day date primary key default current_date,
  sent integer not null default 0,
  delivered integer not null default 0,
  failed integer not null default 0,
  tokens_removed integer not null default 0
);

create or replace function app.send_expo_push(p_messages jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_id bigint;
begin
  if p_messages is null or jsonb_array_length(p_messages) = 0 then return; end if;
  if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then return; end if;
  execute 'select net.http_post($1, $2, $3, $4, $5)'
    using 'https://exp.host/--/api/v2/push/send', p_messages, '{}'::jsonb,
          '{"Content-Type": "application/json", "Accept": "application/json"}'::jsonb, 10000
    into v_id;
  insert into app.push_requests (request_id, tokens)
  values (v_id, array(select m ->> 'to' from jsonb_array_elements(p_messages) m))
  on conflict do nothing;
  insert into app.push_stats (day, sent) values (current_date, jsonb_array_length(p_messages))
  on conflict (day) do update set sent = app.push_stats.sent + excluded.sent;
exception when others then
  raise warning 'send_expo_push: %', sqlerrm;
end
$$;

-- Expo's answer to a send: a ticket per message. A phone that's gone is removed right away.
create function app.apply_push_tickets(p_tokens text[], p_content jsonb) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ticket jsonb;
  v_i integer := 0;
  v_removed integer := 0;
  v_failed integer := 0;
begin
  for v_ticket in select * from jsonb_array_elements(coalesce(p_content -> 'data', '[]'::jsonb)) loop
    v_i := v_i + 1;
    continue when v_i > cardinality(p_tokens);
    if v_ticket ->> 'status' = 'ok' and v_ticket ->> 'id' is not null then
      insert into app.push_tickets (ticket_id, token) values (v_ticket ->> 'id', p_tokens[v_i]) on conflict do nothing;
    else
      v_failed := v_failed + 1;
      if v_ticket -> 'details' ->> 'error' = 'DeviceNotRegistered' then
        delete from app.push_tokens where token = p_tokens[v_i];
        if found then v_removed := v_removed + 1; end if;
      end if;
    end if;
  end loop;
  if v_failed > 0 or v_removed > 0 then
    insert into app.push_stats (day, failed, tokens_removed) values (current_date, v_failed, v_removed)
    on conflict (day) do update set failed = app.push_stats.failed + excluded.failed, tokens_removed = app.push_stats.tokens_removed + excluded.tokens_removed;
  end if;
  return v_failed;
end
$$;

-- Expo's receipts (15 minutes later): delivered to Apple/Google, or why not.
create function app.apply_push_receipts(p_content jsonb) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_ok integer := 0;
  v_failed integer := 0;
  v_removed integer := 0;
begin
  for v in select key, value from jsonb_each(coalesce(p_content -> 'data', '{}'::jsonb)) loop
    update app.push_tickets set receipt_status = v.value ->> 'status', receipt_error = v.value -> 'details' ->> 'error', checked_at = now()
    where ticket_id = v.key;
    if v.value ->> 'status' = 'ok' then
      v_ok := v_ok + 1;
    else
      v_failed := v_failed + 1;
      if v.value -> 'details' ->> 'error' = 'DeviceNotRegistered' then
        delete from app.push_tokens where token = (select token from app.push_tickets where ticket_id = v.key);
        if found then v_removed := v_removed + 1; end if;
      end if;
    end if;
  end loop;
  insert into app.push_stats (day, delivered, failed, tokens_removed) values (current_date, v_ok, v_failed, v_removed)
  on conflict (day) do update set delivered = app.push_stats.delivered + excluded.delivered, failed = app.push_stats.failed + excluded.failed,
                                  tokens_removed = app.push_stats.tokens_removed + excluded.tokens_removed;
  return v_ok;
end
$$;

-- Every 5 minutes: read Expo's answers that came back, ask for receipts of tickets 15+ minutes old.
create function app.check_push_receipts() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_ids jsonb;
  v_req bigint;
  v_n integer := 0;
begin
  if to_regclass('net._http_response') is null then return 0; end if;
  for v in execute 'select r.request_id, r.tokens, h.content, h.status_code from app.push_requests r
                    join net._http_response h on h.id = r.request_id where r.handled_at is null' loop
    begin
      if v.status_code = 200 then perform app.apply_push_tickets(v.tokens, v.content::jsonb); end if;
    exception when others then raise warning 'push tickets: %', sqlerrm;
    end;
    update app.push_requests set handled_at = now() where request_id = v.request_id;
    v_n := v_n + 1;
  end loop;
  for v in execute 'select r.request_id, h.content, h.status_code from app.push_receipt_requests r
                    join net._http_response h on h.id = r.request_id where r.handled_at is null' loop
    begin
      if v.status_code = 200 then perform app.apply_push_receipts(v.content::jsonb); end if;
    exception when others then raise warning 'push receipts: %', sqlerrm;
    end;
    update app.push_receipt_requests set handled_at = now() where request_id = v.request_id;
  end loop;
  -- Expo keeps receipts for a day; ask in batches of up to 1000
  select jsonb_agg(ticket_id) into v_ids from (
    select ticket_id from app.push_tickets
    where checked_at is null and created_at < now() - interval '15 minutes' and created_at > now() - interval '20 hours'
    order by created_at limit 1000) x;
  if v_ids is not null and to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is not null then
    execute 'select net.http_post($1, $2, $3, $4, $5)'
      using 'https://exp.host/--/api/v2/push/getReceipts', jsonb_build_object('ids', v_ids), '{}'::jsonb,
            '{"Content-Type": "application/json", "Accept": "application/json"}'::jsonb, 10000
      into v_req;
    insert into app.push_receipt_requests (request_id) values (v_req) on conflict do nothing;
    update app.push_tickets set checked_at = now() where ticket_id in (select jsonb_array_elements_text(v_ids));
  end if;
  -- Keep a week
  delete from app.push_requests where created_at < now() - interval '7 days';
  delete from app.push_receipt_requests where created_at < now() - interval '7 days';
  delete from app.push_tickets where created_at < now() - interval '7 days';
  return v_n;
end
$$;

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'push-receipts') then perform cron.unschedule('push-receipts'); end if;
  perform cron.schedule('push-receipts', '*/5 * * * *', 'select app.check_push_receipts()');
exception when others then
  raise notice 'pg_cron not available (%): run app.check_push_receipts() every 5 minutes another way', sqlerrm;
end
$$;

-- ================================================================ time off over several days, with times

do $$
declare c text;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.time_off_requests'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%start_time%'
  loop
    execute format('alter table public.time_off_requests drop constraint %I', c);
  end loop;
end
$$;
alter table public.time_off_requests add constraint time_off_requests_times_check check (
  (start_time is null and end_time is null)
  or (start_time is not null and end_time is not null and (start_date < end_date or start_time < end_time)));

create or replace function public.request_leave(p_leave_type_id uuid, p_start date, p_end date,
                                                p_start_time time default null, p_end_time time default null,
                                                p_reason text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_person uuid := app.my_person_id();
  v_type public.leave_types;
  v_id uuid;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_range tstzrange;
begin
  if v_person is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  select * into v_type from public.leave_types where id = p_leave_type_id and account_id = app.my_account_id() and active;
  if v_type.id is null then return jsonb_build_object('ok', false, 'reason', 'bad_type'); end if;
  if p_end < p_start or p_end - p_start > 366 then return jsonb_build_object('ok', false, 'reason', 'invalid_dates'); end if;
  -- Times: from the start time on the first day to the end time on the last day
  if (p_start_time is null) <> (p_end_time is null)
     or (p_start_time is not null and p_start = p_end and p_start_time >= p_end_time) then
    return jsonb_build_object('ok', false, 'reason', 'invalid_times');
  end if;
  if p_end < current_date - 31 then return jsonb_build_object('ok', false, 'reason', 'too_old'); end if;
  if length(v_reason) > 500 then return jsonb_build_object('ok', false, 'reason', 'too_long'); end if;
  v_range := tstzrange((p_start + coalesce(p_start_time, time '00:00')) at time zone 'America/Toronto',
                       case when p_end_time is not null then (p_end + p_end_time) at time zone 'America/Toronto'
                            else (p_end + 1) at time zone 'America/Toronto' end, '[)');
  if exists (
    select 1 from public.time_off_requests t
    where t.person_id = v_person and t.status in ('pending', 'approved')
      and app.leave_range(t, 'America/Toronto') && v_range
  ) then
    return jsonb_build_object('ok', false, 'reason', 'overlaps');
  end if;
  insert into public.time_off_requests (person_id, type, leave_type_id, start_date, end_date, start_time, end_time)
  values (v_person, v_type.category, v_type.id, p_start, p_end, p_start_time, p_end_time)
  returning id into v_id;
  if v_reason is not null then
    insert into public.time_off_reasons (request_id, person_id, reason) values (v_id, v_person, v_reason);
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

-- ================================================================ Ontario electronic monitoring policy

create function app.monitoring_policy_check(p_today date default null) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_today date := coalesce(p_today, (now() at time zone 'America/Toronto')::date);
  v_jan1 date := make_date(extract(year from v_today)::int, 1, 1);
  v_n integer := 0;
begin
  if v_today >= make_date(extract(year from v_today)::int, 3, 1) then return 0; end if;
  for v in
    select c.id, c.legal_name, c.account_id, count(distinct e.person_id) as people
    from public.companies c
    join public.employments e on e.company_id = c.id and e.start_date <= v_jan1 and (e.end_date is null or e.end_date >= v_jan1)
    join public.employment_locations el on el.employment_id = e.id
    join public.locations l on l.id = el.location_id and l.province = 'ON'
    group by c.id, c.legal_name, c.account_id
    having count(distinct e.person_id) >= 25
  loop
    continue when exists (
      select 1 from public.documents d
      where d.account_id = v.account_id and not d.archived
        and (d.company_ids is null or cardinality(d.company_ids) = 0 or v.id = any (d.company_ids))
        and (d.title ilike '%surveillance électronique%' or d.title ilike '%surveillance electronique%' or d.title ilike '%electronic monitoring%'));
    continue when not app.remind_once('monitoring-policy-' || v.id || '-' || extract(year from v_today));
    perform app.notify(array(select ra.person_id from public.role_assignments ra
                             where ra.account_id = v.account_id and (ra.role = 'owner' or (ra.role = 'company_admin' and ra.company_id = v.id))),
      'Politique de surveillance électronique requise',
      v.legal_name || ' comptait ' || v.people || ' employés en Ontario au 1er janvier : une politique écrite de surveillance électronique est requise avant le 1er mars. Un modèle est dans Équipe → Politiques.',
      'Electronic monitoring policy required',
      v.legal_name || ' had ' || v.people || ' employees in Ontario on January 1: a written electronic monitoring policy is required before March 1. A template is in Team → Policies.',
      jsonb_build_object('type', 'compliance', 'company_id', v.id));
    v_n := v_n + 1;
  end loop;
  return v_n;
end
$$;

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'compliance-daily') then perform cron.unschedule('compliance-daily'); end if;
  perform cron.schedule('compliance-daily', '33 13 * * *', 'select app.monitoring_policy_check()');
exception when others then
  raise notice 'pg_cron not available (%): run app.monitoring_policy_check() daily another way', sqlerrm;
end
$$;

revoke execute on function app.apply_push_tickets(text[], jsonb), app.apply_push_receipts(jsonb), app.check_push_receipts(),
  app.monitoring_policy_check(date) from public, anon, authenticated;
