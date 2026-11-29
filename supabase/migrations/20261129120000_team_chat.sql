-- Phase 3: team chat (direct messages, group chats, channels by clinic or position) and
-- manager announcements with separate delivered / read / acknowledged statuses.
-- Clients read through security-definer functions; tables have row-level security as a second barrier.

-- ---------------------------------------------------------------- helpers

-- The person runs this clinic: account owner, admin of its company, or its clinic manager.
create function app.person_manages_location(p_person_id uuid, p_location_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.locations l
    join public.role_assignments ra on ra.account_id = l.account_id
    where l.id = p_location_id and ra.person_id = p_person_id
      and (ra.role = 'owner'
        or (ra.role = 'company_admin' and ra.company_id = l.company_id)
        or (ra.role = 'clinic_manager' and ra.location_id = l.id))
  )
$$;

-- Currently employed at the clinic (any clinic when null) in the position (any position when null).
create function app.works_at(p_person_id uuid, p_location_id uuid, p_job_role_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.employments e
    where e.person_id = p_person_id
      and (e.end_date is null or e.end_date >= current_date)
      and (p_job_role_id is null or e.job_role_id = p_job_role_id)
      and (p_location_id is null or exists (
        select 1 from public.employment_locations el where el.employment_id = e.id and el.location_id = p_location_id))
  )
$$;

create function app.person_name(p_person_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select btrim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')) from public.persons where id = p_person_id
$$;

-- ---------------------------------------------------------------- chat tables

create table public.chat_conversations (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  kind text not null check (kind in ('direct', 'group', 'channel')),
  title text check (title is null or length(btrim(title)) between 1 and 80),
  location_id uuid references public.locations on delete cascade,
  job_role_id uuid references public.job_roles on delete cascade,
  direct_key text unique,
  created_by uuid references public.persons on delete set null,
  created_at timestamptz not null default now(),
  last_message_at timestamptz,
  archived boolean not null default false,
  check (kind <> 'channel' or location_id is not null or job_role_id is not null),
  check (kind = 'channel' or (location_id is null and job_role_id is null)),
  check ((kind = 'direct') = (direct_key is not null)),
  check (kind = 'direct' or title is not null)
);
-- One live channel per clinic, per position, or per clinic + position
create unique index chat_one_channel on public.chat_conversations
  (account_id, coalesce(location_id, '00000000-0000-0000-0000-000000000000'), coalesce(job_role_id, '00000000-0000-0000-0000-000000000000'))
  where kind = 'channel' and not archived;

-- Members of direct and group conversations (channel members come from employment and roles)
create table public.chat_members (
  conversation_id uuid not null references public.chat_conversations on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  added_by uuid references public.persons on delete set null,
  added_at timestamptz not null default now(),
  primary key (conversation_id, person_id)
);
create index on public.chat_members (person_id);

create table public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.chat_conversations on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  sender_id uuid references public.persons on delete set null,
  body text not null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (deleted_at is not null or length(btrim(body)) between 1 and 4000)
);
create index on public.chat_messages (conversation_id, created_at desc);

-- Per person: last read time and mute, for any kind of conversation
create table public.chat_reads (
  conversation_id uuid not null references public.chat_conversations on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  last_read_at timestamptz,
  muted boolean not null default false,
  primary key (conversation_id, person_id)
);

create table public.notification_settings (
  person_id uuid primary key references public.persons on delete cascade,
  chat_push boolean not null default true,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- membership

create function app.chat_member(p_conversation_id uuid, p_person_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.chat_conversations c
    join public.persons p on p.id = p_person_id and p.account_id = c.account_id
    where c.id = p_conversation_id and not c.archived
      and case c.kind
        when 'channel' then
          app.works_at(p_person_id, c.location_id, c.job_role_id)
          or (c.location_id is not null and app.person_manages_location(p_person_id, c.location_id))
          or (c.location_id is null and (c.created_by = p_person_id or exists (
                select 1 from public.role_assignments ra where ra.person_id = p_person_id and ra.role = 'owner')))
        else exists (select 1 from public.chat_members m where m.conversation_id = c.id and m.person_id = p_person_id)
      end
  )
$$;

-- People in a conversation (for notifications and the members list)
create function app.chat_people(p_conversation_id uuid) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select m.person_id from public.chat_members m
  join public.chat_conversations c on c.id = m.conversation_id
  where m.conversation_id = p_conversation_id and c.kind <> 'channel' and not c.archived
  union
  select p.id from public.chat_conversations c
  join public.persons p on p.account_id = c.account_id
  where c.id = p_conversation_id and c.kind = 'channel' and app.chat_member(c.id, p.id)
$$;

alter table public.chat_conversations enable row level security;
alter table public.chat_members enable row level security;
alter table public.chat_messages enable row level security;
alter table public.chat_reads enable row level security;
alter table public.notification_settings enable row level security;

create policy "members read conversations" on public.chat_conversations for select to authenticated
  using (app.chat_member(id, app.my_person_id()));
create policy "members read members" on public.chat_members for select to authenticated
  using (app.chat_member(conversation_id, app.my_person_id()));
create policy "members read messages" on public.chat_messages for select to authenticated
  using (app.chat_member(conversation_id, app.my_person_id()));
create policy "own read state" on public.chat_reads for select to authenticated
  using (person_id = app.my_person_id());
create policy "own notification settings" on public.notification_settings for select to authenticated
  using (person_id = app.my_person_id());

-- ---------------------------------------------------------------- clinic channels, created automatically

create function app.create_clinic_channel() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    insert into public.chat_conversations (account_id, kind, title, location_id)
    values (new.account_id, 'channel', left(new.name, 80), new.id)
    on conflict do nothing;
  elsif new.name is distinct from old.name then
    update public.chat_conversations set title = left(new.name, 80)
    where kind = 'channel' and location_id = new.id and job_role_id is null;
  end if;
  return new;
end
$$;
create trigger clinic_channel after insert or update of name on public.locations
  for each row execute function app.create_clinic_channel();

insert into public.chat_conversations (account_id, kind, title, location_id)
select l.account_id, 'channel', left(l.name, 80), l.id from public.locations l
on conflict do nothing;

-- ---------------------------------------------------------------- chat functions

-- Conversations I'm in, newest first, with the last message and my unread count.
create function public.my_conversations() returns jsonb
language sql stable security definer set search_path = '' as $$
  with me as (select app.my_person_id() as id, app.my_account_id() as account)
  select coalesce(jsonb_agg(to_jsonb(x) - 'sort_at' order by x.sort_at desc), '[]'::jsonb)
  from (
    select c.id, c.kind, c.location_id, c.job_role_id,
      case when c.kind = 'direct'
        then (select app.person_name(m.person_id) from public.chat_members m where m.conversation_id = c.id and m.person_id <> me.id limit 1)
        else c.title end as title,
      case when c.kind = 'direct'
        then (select m.person_id from public.chat_members m where m.conversation_id = c.id and m.person_id <> me.id limit 1) end as other_person_id,
      case when c.kind = 'group' then (select count(*)::int from public.chat_members m where m.conversation_id = c.id) end as member_count,
      (select jsonb_build_object('body', case when lm.deleted_at is null then left(lm.body, 140) end,
                                 'sender', (select first_name from public.persons where id = lm.sender_id),
                                 'mine', lm.sender_id = me.id, 'at', lm.created_at)
         from public.chat_messages lm where lm.conversation_id = c.id order by lm.created_at desc limit 1) as last,
      (select count(*)::int from public.chat_messages m
         where m.conversation_id = c.id and m.sender_id is distinct from me.id and m.deleted_at is null
           and m.created_at > coalesce(r.last_read_at, greatest(c.created_at, now() - interval '7 days'))) as unread,
      coalesce(r.muted, false) as muted,
      c.created_by = me.id as created_by_me,
      coalesce(c.last_message_at, c.created_at) as sort_at
    from public.chat_conversations c
    cross join me
    left join public.chat_reads r on r.conversation_id = c.id and r.person_id = me.id
    where c.account_id = me.account and not c.archived and app.chat_member(c.id, me.id)
  ) x
$$;

-- People I can write to: everyone currently working in the account (names and clinics only).
create function public.chat_directory() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', app.person_name(p.id),
      'clinics', (select string_agg(distinct l.name, ', ' order by l.name)
                  from public.employments e
                  join public.employment_locations el on el.employment_id = e.id
                  join public.locations l on l.id = el.location_id
                  where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date)))
    order by p.first_name, p.last_name), '[]'::jsonb)
  from public.persons p
  where p.account_id = app.my_account_id() and p.id <> app.my_person_id()
    and (app.works_at(p.id, null, null) or exists (select 1 from public.role_assignments ra where ra.person_id = p.id))
$$;

create function public.start_direct_chat(p_person_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_key text;
  v_id uuid;
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  if p_person_id = v_me or not exists (select 1 from public.persons where id = p_person_id and account_id = app.my_account_id()) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  v_key := least(v_me::text, p_person_id::text) || ':' || greatest(v_me::text, p_person_id::text);
  insert into public.chat_conversations (account_id, kind, direct_key, created_by)
  values (app.my_account_id(), 'direct', v_key, v_me)
  on conflict (direct_key) do nothing;
  select id into v_id from public.chat_conversations where direct_key = v_key;
  insert into public.chat_members (conversation_id, person_id, added_by)
  values (v_id, v_me, v_me), (v_id, p_person_id, v_me)
  on conflict do nothing;
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

create function public.create_group_chat(p_title text, p_person_ids uuid[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_id uuid;
  v_people uuid[];
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  if length(btrim(coalesce(p_title, ''))) not between 1 and 80 then return jsonb_build_object('ok', false, 'reason', 'title'); end if;
  select coalesce(array_agg(distinct id), '{}') into v_people from public.persons
  where id = any (p_person_ids) and id <> v_me and account_id = app.my_account_id();
  if cardinality(v_people) = 0 then return jsonb_build_object('ok', false, 'reason', 'no_people'); end if;
  insert into public.chat_conversations (account_id, kind, title, created_by)
  values (app.my_account_id(), 'group', btrim(p_title), v_me) returning id into v_id;
  insert into public.chat_members (conversation_id, person_id, added_by)
  select v_id, x, v_me from unnest(v_people || v_me) x;
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

create function public.add_to_group_chat(p_conversation_id uuid, p_person_ids uuid[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_added int;
begin
  if not exists (select 1 from public.chat_conversations where id = p_conversation_id and kind = 'group' and not archived)
     or not app.chat_member(p_conversation_id, v_me) then
    return jsonb_build_object('ok', false, 'reason', 'not_member');
  end if;
  insert into public.chat_members (conversation_id, person_id, added_by)
  select p_conversation_id, p.id, v_me from public.persons p
  where p.id = any (p_person_ids) and p.account_id = app.my_account_id()
  on conflict do nothing;
  get diagnostics v_added = row_count;
  return jsonb_build_object('ok', true, 'added', v_added);
end
$$;

create function public.leave_group_chat(p_conversation_id uuid) returns jsonb
language sql volatile security definer set search_path = '' as $$
  with d as (
    delete from public.chat_members m using public.chat_conversations c
    where m.conversation_id = p_conversation_id and m.person_id = app.my_person_id() and c.id = m.conversation_id and c.kind = 'group'
    returning 1)
  select jsonb_build_object('ok', exists (select 1 from d))
$$;

-- Channels: for a clinic (and optionally one position there), or for a position across the clinics.
create function public.create_channel(p_title text, p_location_id uuid, p_job_role_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if p_location_id is null and p_job_role_id is null then return jsonb_build_object('ok', false, 'reason', 'audience'); end if;
  if length(btrim(coalesce(p_title, ''))) not between 1 and 80 then return jsonb_build_object('ok', false, 'reason', 'title'); end if;
  if (p_location_id is not null and not (app.can(p_location_id, 'employees') or app.can(p_location_id, 'schedule')))
     or (p_location_id is null and not app.can_anywhere('employees')) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if p_job_role_id is not null and not exists (select 1 from public.job_roles where id = p_job_role_id and account_id = app.my_account_id()) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select id into v_id from public.chat_conversations
  where account_id = app.my_account_id() and kind = 'channel' and not archived
    and location_id is not distinct from p_location_id and job_role_id is not distinct from p_job_role_id;
  if v_id is not null then return jsonb_build_object('ok', false, 'reason', 'exists', 'id', v_id); end if;
  insert into public.chat_conversations (account_id, kind, title, location_id, job_role_id, created_by)
  values (app.my_account_id(), 'channel', btrim(p_title), p_location_id, p_job_role_id, app.my_person_id())
  returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

create function public.archive_channel(p_conversation_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_c public.chat_conversations;
begin
  select * into v_c from public.chat_conversations where id = p_conversation_id and kind = 'channel' and account_id = app.my_account_id();
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if v_c.job_role_id is null then return jsonb_build_object('ok', false, 'reason', 'clinic_channel'); end if;  -- clinic channels stay
  if (v_c.location_id is not null and not (app.can(v_c.location_id, 'employees') or app.can(v_c.location_id, 'schedule')))
     or (v_c.location_id is null and not app.can_anywhere('employees')) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  update public.chat_conversations set archived = true where id = p_conversation_id;
  return jsonb_build_object('ok', true);
end
$$;

-- Messages, newest first (pages of up to 100 before a given time).
create function public.chat_messages_page(p_conversation_id uuid, p_before timestamptz default null, p_limit int default 60) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  if not app.chat_member(p_conversation_id, v_me) then return jsonb_build_object('ok', false, 'reason', 'not_member'); end if;
  return jsonb_build_object('ok', true, 'messages', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', m.id, 'sender_id', m.sender_id, 'sender', app.person_name(m.sender_id), 'mine', m.sender_id = v_me,
      'body', case when m.deleted_at is null then m.body end, 'deleted', m.deleted_at is not null, 'at', m.created_at)
      order by m.created_at desc)
    from (select * from public.chat_messages
          where conversation_id = p_conversation_id and (p_before is null or created_at < p_before)
          order by created_at desc limit least(greatest(coalesce(p_limit, 60), 1), 100)) m
  ), '[]'::jsonb));
end
$$;

create function public.send_chat_message(p_conversation_id uuid, p_body text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_c public.chat_conversations;
  v_body text := btrim(coalesce(p_body, ''));
  v_msg public.chat_messages;
  v_to uuid[];
  v_name text;
  v_preview text;
begin
  if v_me is null or not app.chat_member(p_conversation_id, v_me) then
    return jsonb_build_object('ok', false, 'reason', 'not_member');
  end if;
  if length(v_body) not between 1 and 4000 then return jsonb_build_object('ok', false, 'reason', 'empty'); end if;
  select * into v_c from public.chat_conversations where id = p_conversation_id;
  insert into public.chat_messages (conversation_id, account_id, sender_id, body)
  values (p_conversation_id, v_c.account_id, v_me, v_body) returning * into v_msg;
  update public.chat_conversations set last_message_at = v_msg.created_at where id = p_conversation_id;
  insert into public.chat_reads (conversation_id, person_id, last_read_at) values (p_conversation_id, v_me, v_msg.created_at)
  on conflict (conversation_id, person_id) do update set last_read_at = excluded.last_read_at;

  -- Push to the others, unless they muted this conversation or turned chat notifications off
  select coalesce(array_agg(x), '{}') into v_to from app.chat_people(p_conversation_id) x
  where x <> v_me
    and not exists (select 1 from public.chat_reads r where r.conversation_id = p_conversation_id and r.person_id = x and r.muted)
    and coalesce((select s.chat_push from public.notification_settings s where s.person_id = x), true);
  if cardinality(v_to) > 0 then
    v_name := app.person_name(v_me);
    v_preview := left(v_body, 140) || case when length(v_body) > 140 then '…' else '' end;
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

-- Own messages can be deleted; managers of the clinic can remove messages in its channels.
create function public.delete_chat_message(p_message_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_m public.chat_messages;
  v_c public.chat_conversations;
begin
  select * into v_m from public.chat_messages where id = p_message_id and account_id = app.my_account_id();
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  select * into v_c from public.chat_conversations where id = v_m.conversation_id;
  if v_m.sender_id is distinct from app.my_person_id()
     and not (v_c.kind = 'channel' and v_c.location_id is not null and app.can(v_c.location_id, 'employees')) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  update public.chat_messages set deleted_at = now(), body = '' where id = p_message_id;
  return jsonb_build_object('ok', true);
end
$$;

create function public.mark_chat_read(p_conversation_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  if not app.chat_member(p_conversation_id, v_me) then return jsonb_build_object('ok', false, 'reason', 'not_member'); end if;
  insert into public.chat_reads (conversation_id, person_id, last_read_at) values (p_conversation_id, v_me, now())
  on conflict (conversation_id, person_id) do update set last_read_at = excluded.last_read_at;
  return jsonb_build_object('ok', true);
end
$$;

create function public.set_chat_muted(p_conversation_id uuid, p_muted boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  if not app.chat_member(p_conversation_id, v_me) then return jsonb_build_object('ok', false, 'reason', 'not_member'); end if;
  insert into public.chat_reads (conversation_id, person_id, muted) values (p_conversation_id, v_me, coalesce(p_muted, false))
  on conflict (conversation_id, person_id) do update set muted = excluded.muted;
  return jsonb_build_object('ok', true, 'muted', coalesce(p_muted, false));
end
$$;

create function public.chat_members_list(p_conversation_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not app.chat_member(p_conversation_id, app.my_person_id()) then return jsonb_build_object('ok', false, 'reason', 'not_member'); end if;
  return jsonb_build_object('ok', true, 'people', coalesce((
    select jsonb_agg(jsonb_build_object('id', x, 'name', app.person_name(x)) order by app.person_name(x))
    from app.chat_people(p_conversation_id) x), '[]'::jsonb));
end
$$;

create function public.my_notification_settings() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('chat_push', coalesce((select chat_push from public.notification_settings where person_id = app.my_person_id()), true))
$$;

create function public.set_notification_settings(p_chat_push boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  insert into public.notification_settings (person_id, chat_push, updated_at) values (v_me, coalesce(p_chat_push, true), now())
  on conflict (person_id) do update set chat_push = excluded.chat_push, updated_at = now();
  return jsonb_build_object('ok', true);
end
$$;

-- ---------------------------------------------------------------- announcements

create table public.announcements (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  title text not null check (length(btrim(title)) between 1 and 150),
  body text not null check (length(btrim(body)) between 1 and 4000),
  require_ack boolean not null default false,
  audience jsonb not null default '{}',
  created_by uuid references public.persons on delete set null,
  created_at timestamptz not null default now()
);

-- One row per recipient, fixed when sent. Each status is recorded by a separate event:
-- push_sent_at: a push was handed to Apple/Google for a registered phone;
-- delivered_at: the person's app downloaded it; read_at: they opened it; acknowledged_at: they tapped "I acknowledge".
create table public.announcement_recipients (
  announcement_id uuid not null references public.announcements on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  push_sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  acknowledged_at timestamptz,
  primary key (announcement_id, person_id)
);
create index on public.announcement_recipients (person_id);

alter table public.announcements enable row level security;
alter table public.announcement_recipients enable row level security;
-- Helpers (security definer) so the two policies don't read each other's table
create function app.announcement_recipient(p_announcement_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.announcement_recipients r where r.announcement_id = p_announcement_id and r.person_id = app.my_person_id())
$$;
create function app.announcement_author_or_owner(p_announcement_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.announcements a where a.id = p_announcement_id and a.account_id = app.my_account_id()
                 and (a.created_by = app.my_person_id() or app.is_owner()))
$$;
create policy "author, owner and recipients read announcements" on public.announcements for select to authenticated
  using (app.announcement_author_or_owner(id) or app.announcement_recipient(id));
create policy "own receipts, author and owner" on public.announcement_recipients for select to authenticated
  using (person_id = app.my_person_id() or app.announcement_author_or_owner(announcement_id));

-- Who a manager may write to: people they manage, or who work where they schedule.
create function app.can_reach(p_person_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.can_manage_person(p_person_id) or app.can_for_person(p_person_id, 'schedule') or app.can_for_person(p_person_id, 'employees')
$$;

create function public.send_announcement(p_title text, p_body text, p_company_ids uuid[], p_location_ids uuid[],
                                         p_job_role_ids uuid[], p_person_ids uuid[], p_require_ack boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_everyone boolean := coalesce(cardinality(p_company_ids), 0) + coalesce(cardinality(p_location_ids), 0)
                        + coalesce(cardinality(p_job_role_ids), 0) + coalesce(cardinality(p_person_ids), 0) = 0;
  v_id uuid;
  v_to uuid[];
  v_preview text := left(btrim(coalesce(p_body, '')), 140);
begin
  if v_me is null or not (app.can_anywhere('employees') or app.can_anywhere('schedule')) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if length(btrim(coalesce(p_title, ''))) not between 1 and 150 or length(btrim(coalesce(p_body, ''))) not between 1 and 4000 then
    return jsonb_build_object('ok', false, 'reason', 'empty');
  end if;
  -- Everyone matching the audience (or picked by name) that this manager can reach
  select coalesce(array_agg(p.id), '{}') into v_to from public.persons p
  where p.account_id = app.my_account_id() and p.id <> v_me
    and (p.id = any (coalesce(p_person_ids, '{}'))
      or (app.works_at(p.id, null, null) and (v_everyone or (
            coalesce(cardinality(p_company_ids), 0) + coalesce(cardinality(p_location_ids), 0) + coalesce(cardinality(p_job_role_ids), 0) > 0
            and app.in_audience(p.id, p_company_ids, p_location_ids, p_job_role_ids)))))
    and app.can_reach(p.id);
  if cardinality(v_to) = 0 then return jsonb_build_object('ok', false, 'reason', 'no_recipients'); end if;

  insert into public.announcements (account_id, title, body, require_ack, audience, created_by)
  values (app.my_account_id(), btrim(p_title), btrim(p_body), coalesce(p_require_ack, false),
          jsonb_build_object('company_ids', coalesce(p_company_ids, '{}'), 'location_ids', coalesce(p_location_ids, '{}'),
                             'job_role_ids', coalesce(p_job_role_ids, '{}'), 'person_ids', coalesce(p_person_ids, '{}')),
          v_me)
  returning id into v_id;
  insert into public.announcement_recipients (announcement_id, person_id, push_sent_at)
  select v_id, x, case when exists (select 1 from app.push_tokens t where t.person_id = x) then now() end from unnest(v_to) x;
  perform app.notify(v_to, 'Annonce : ' || btrim(p_title), v_preview, 'Announcement: ' || btrim(p_title), v_preview,
    jsonb_build_object('type', 'announcement', 'announcement_id', v_id));
  return jsonb_build_object('ok', true, 'id', v_id, 'recipients', cardinality(v_to));
end
$$;

-- My announcements (last 90 days, or still waiting for my acknowledgement). Fetching them records delivery.
create function public.my_announcements() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  update public.announcement_recipients set delivered_at = now() where person_id = v_me and delivered_at is null;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', a.id, 'title', a.title, 'body', a.body, 'require_ack', a.require_ack, 'created_at', a.created_at,
      'author', app.person_name(a.created_by), 'read_at', r.read_at, 'acknowledged_at', r.acknowledged_at)
      order by a.created_at desc)
    from public.announcement_recipients r
    join public.announcements a on a.id = r.announcement_id
    where r.person_id = v_me
      and (a.created_at > now() - interval '90 days' or (a.require_ack and r.acknowledged_at is null))
  ), '[]'::jsonb);
end
$$;

create function public.read_announcement(p_announcement_id uuid) returns jsonb
language sql volatile security definer set search_path = '' as $$
  with u as (
    update public.announcement_recipients
    set read_at = coalesce(read_at, now()), delivered_at = coalesce(delivered_at, now())
    where announcement_id = p_announcement_id and person_id = app.my_person_id()
    returning 1)
  select jsonb_build_object('ok', exists (select 1 from u))
$$;

create function public.acknowledge_announcement(p_announcement_id uuid) returns jsonb
language sql volatile security definer set search_path = '' as $$
  with u as (
    update public.announcement_recipients r
    set acknowledged_at = coalesce(r.acknowledged_at, now()), read_at = coalesce(r.read_at, now()),
        delivered_at = coalesce(r.delivered_at, now())
    from public.announcements a
    where a.id = r.announcement_id and a.require_ack
      and r.announcement_id = p_announcement_id and r.person_id = app.my_person_id()
    returning 1)
  select jsonb_build_object('ok', exists (select 1 from u))
$$;

-- Announcements I sent (the owner sees all), with counts per status.
create function public.sent_announcements() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'title', a.title, 'body', a.body, 'require_ack', a.require_ack, 'audience', a.audience,
    'created_at', a.created_at, 'author', app.person_name(a.created_by),
    'recipients', (select count(*) from public.announcement_recipients r where r.announcement_id = a.id),
    'delivered', (select count(*) from public.announcement_recipients r where r.announcement_id = a.id and r.delivered_at is not null),
    'read', (select count(*) from public.announcement_recipients r where r.announcement_id = a.id and r.read_at is not null),
    'acknowledged', (select count(*) from public.announcement_recipients r where r.announcement_id = a.id and r.acknowledged_at is not null))
    order by a.created_at desc), '[]'::jsonb)
  from public.announcements a
  where a.account_id = app.my_account_id() and (a.created_by = app.my_person_id() or app.is_owner())
$$;

create function public.announcement_report(p_announcement_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.announcements a where a.id = p_announcement_id and a.account_id = app.my_account_id()
                 and (a.created_by = app.my_person_id() or app.is_owner())) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  return jsonb_build_object('ok', true, 'people', coalesce((
    select jsonb_agg(jsonb_build_object('person_id', r.person_id, 'name', app.person_name(r.person_id),
      'push_sent_at', r.push_sent_at, 'delivered_at', r.delivered_at, 'read_at', r.read_at, 'acknowledged_at', r.acknowledged_at)
      order by (r.acknowledged_at is not null), (r.read_at is not null), app.person_name(r.person_id))
    from public.announcement_recipients r where r.announcement_id = p_announcement_id), '[]'::jsonb));
end
$$;

-- Tab badge: unread messages (not muted) and announcements still to open or acknowledge. Records delivery.
create function public.chat_badge() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  update public.announcement_recipients set delivered_at = now() where person_id = v_me and delivered_at is null;
  return jsonb_build_object(
    'messages', coalesce((select sum((x->>'unread')::int) from jsonb_array_elements(public.my_conversations()) x
                          where not (x->>'muted')::boolean), 0),
    'announcements', (select count(*) from public.announcement_recipients r join public.announcements a on a.id = r.announcement_id
                      where r.person_id = v_me and (r.read_at is null or (a.require_ack and r.acknowledged_at is null))));
end
$$;

-- ---------------------------------------------------------------- grants

do $$
declare f text;
begin
  foreach f in array array[
    'public.my_conversations()', 'public.chat_directory()', 'public.start_direct_chat(uuid)',
    'public.create_group_chat(text, uuid[])', 'public.add_to_group_chat(uuid, uuid[])', 'public.leave_group_chat(uuid)',
    'public.create_channel(text, uuid, uuid)', 'public.archive_channel(uuid)',
    'public.chat_messages_page(uuid, timestamptz, integer)', 'public.send_chat_message(uuid, text)',
    'public.delete_chat_message(uuid)', 'public.mark_chat_read(uuid)', 'public.set_chat_muted(uuid, boolean)',
    'public.chat_members_list(uuid)', 'public.my_notification_settings()', 'public.set_notification_settings(boolean)',
    'public.send_announcement(text, text, uuid[], uuid[], uuid[], uuid[], boolean)', 'public.my_announcements()',
    'public.read_announcement(uuid)', 'public.acknowledge_announcement(uuid)', 'public.sent_announcements()',
    'public.announcement_report(uuid)', 'public.chat_badge()'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end
$$;
grant execute on function app.person_manages_location(uuid, uuid), app.works_at(uuid, uuid, uuid), app.person_name(uuid),
  app.chat_member(uuid, uuid), app.chat_people(uuid), app.can_reach(uuid), app.announcement_recipient(uuid),
  app.announcement_author_or_owner(uuid) to authenticated;
