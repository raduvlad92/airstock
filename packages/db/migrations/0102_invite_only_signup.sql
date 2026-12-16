-- Invite-only sign-up (ADR 0041). Anyone can sign in with Google, Microsoft, or an emailed code,
-- but only people Airstock already knows get an account: existing users, anyone a shop has
-- invited, and anyone invited from the access list. Everyone else is put on the access list and
-- told that an invitation will follow; no user row is created for them.

create table access_requests (
  id uuid primary key,
  email text not null check (length(email) between 3 and 320),
  -- Lower case and trimmed; compared with the verified email of whoever signs in.
  email_normalized text not null unique,
  display_name text check (length(display_name) <= 200),
  -- How the person signed in when they asked: google, microsoft, email_code. Null when an admin
  -- invited them before they asked.
  method text check (length(method) <= 50),
  status text not null default 'waiting' check (status in ('waiting', 'invited', 'joined')),
  request_count integer not null default 0,
  requested_at timestamptz,
  last_requested_at timestamptz,
  -- The "you are on the list" email, sent once.
  confirmation_sent_at timestamptz,
  invited_at timestamptz,
  invited_by uuid references users (id),
  invite_sent_at timestamptz,
  joined_at timestamptz,
  user_id uuid references users (id),
  created_at timestamptz not null default now()
);

create index access_requests_status_idx on access_requests (status, created_at desc);
create index users_email_lower_idx on users (lower(email));

-- No policies and no grants: the runtime reaches the list only through the functions below,
-- which run before any user or shop context exists (like upsert_user_by_workos_id).
alter table access_requests enable row level security;

-- Sign-in: creates or updates the user when the person may have an account, otherwise records
-- the request on the access list. Exactly one of user_id and request_id is returned.
create function sign_in_or_request_access(
  p_new_user_id uuid, p_workos_user_id text, p_email text, p_display_name text,
  p_request_id uuid, p_method text, p_open boolean)
returns table (user_id uuid, request_id uuid, first_request boolean, confirmation_sent boolean)
  language plpgsql security definer set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  norm text := lower(btrim(p_email));
  allowed boolean;
  uid uuid;
  req access_requests%rowtype;
begin
  allowed := p_open
    or exists (select 1 from users u where u.workos_user_id = p_workos_user_id)
    or exists (select 1 from users u where lower(u.email) = norm)
    or exists (select 1 from access_requests a
               where a.email_normalized = norm and a.status in ('invited', 'joined'))
    or exists (select 1 from member_invitations i
               where i.email_normalized = norm and i.status = 'pending' and i.expires_at > now());
  if allowed then
    uid := upsert_user_by_workos_id(p_new_user_id, p_workos_user_id, p_email, p_display_name);
    update access_requests a
      set status = 'joined', joined_at = now(), user_id = uid
      where a.email_normalized = norm and a.status <> 'joined';
    return query select uid, null::uuid, null::boolean, null::boolean;
    return;
  end if;
  insert into access_requests as a (
    id, email, email_normalized, display_name, method, status, request_count, requested_at,
    last_requested_at)
  values (p_request_id, btrim(p_email), norm, left(p_display_name, 200), left(p_method, 50),
    'waiting', 1, now(), now())
  on conflict (email_normalized) do update
    set request_count = a.request_count + 1,
        last_requested_at = now(),
        requested_at = coalesce(a.requested_at, now()),
        display_name = coalesce(excluded.display_name, a.display_name),
        method = coalesce(a.method, excluded.method)
  returning * into req;
  return query select null::uuid, req.id, req.request_count = 1, req.confirmation_sent_at is not null;
end
$$;

-- Records that an access-list email went out: `confirmation` (you are on the list) or `invite`.
create function mark_access_email_sent(p_id uuid, p_kind text) returns boolean
  language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if p_kind = 'confirmation' then
    update access_requests set confirmation_sent_at = now()
      where id = p_id and confirmation_sent_at is null;
  elsif p_kind = 'invite' then
    update access_requests set invite_sent_at = now() where id = p_id;
  else
    raise exception 'unknown access email kind %', p_kind;
  end if;
  return found;
end
$$;

-- The access list for the admin page: people waiting first, newest first.
create function access_list(p_limit integer)
returns table (
  id uuid, email text, display_name text, method text, status text, request_count integer,
  requested_at timestamptz, last_requested_at timestamptz, invited_at timestamptz,
  invited_by_email text, invite_sent_at timestamptz, joined_at timestamptz)
  language sql stable security definer set search_path = public, pg_temp
as $$
  select a.id, a.email, a.display_name, a.method, a.status, a.request_count, a.requested_at,
    a.last_requested_at, a.invited_at, u.email, a.invite_sent_at, a.joined_at
  from access_requests a
  left join users u on u.id = a.invited_by
  order by case a.status when 'waiting' then 0 when 'invited' then 1 else 2 end,
    coalesce(a.last_requested_at, a.invited_at, a.created_at) desc
  limit least(greatest(p_limit, 1), 1000)
$$;

-- An admin invites an address, from the list or typed in. outcome: `invited` (first time),
-- `reinvited` (already invited, not joined yet), or `has_access` (an account exists: no email).
create function invite_to_airstock(p_id uuid, p_email text, p_invited_by uuid)
returns table (id uuid, email text, outcome text)
  language plpgsql security definer set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  norm text := lower(btrim(p_email));
  req access_requests%rowtype;
  listed boolean;
begin
  select * into req from access_requests a where a.email_normalized = norm for update;
  listed := found;
  if (listed and req.status = 'joined')
     or exists (select 1 from users u where lower(u.email) = norm) then
    return query select req.id, coalesce(req.email, btrim(p_email)), 'has_access'::text;
    return;
  end if;
  if not listed then
    insert into access_requests (id, email, email_normalized, status, invited_at, invited_by)
    values (p_id, btrim(p_email), norm, 'invited', now(), p_invited_by)
    returning * into req;
    return query select req.id, req.email, 'invited'::text;
    return;
  end if;
  if req.status = 'invited' then
    return query select req.id, req.email, 'reinvited'::text;
    return;
  end if;
  update access_requests a set status = 'invited', invited_at = now(), invited_by = p_invited_by
    where a.id = req.id;
  return query select req.id, req.email, 'invited'::text;
end
$$;

revoke execute on function sign_in_or_request_access(uuid, text, text, text, uuid, text, boolean),
  mark_access_email_sent(uuid, text), access_list(integer), invite_to_airstock(uuid, text, uuid)
  from public;
grant execute on function sign_in_or_request_access(uuid, text, text, text, uuid, text, boolean),
  mark_access_email_sent(uuid, text), access_list(integer), invite_to_airstock(uuid, text, uuid)
  to airstock_app;
