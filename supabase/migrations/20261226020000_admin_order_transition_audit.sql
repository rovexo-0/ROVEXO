-- Enforce an explicit admin order state machine and write an immutable audit record
-- in the same transaction as every successful status transition.

create table if not exists public.admin_order_status_audit (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete restrict,
  actor_id uuid not null references public.profiles(id) on delete restrict,
  previous_status public.order_status not null,
  new_status public.order_status not null,
  created_at timestamptz not null default now()
);

create index if not exists admin_order_status_audit_order_idx
  on public.admin_order_status_audit(order_id, created_at desc);

alter table public.admin_order_status_audit enable row level security;
revoke all on public.admin_order_status_audit from anon, authenticated;
grant select, insert on public.admin_order_status_audit to service_role;

create or replace function public.admin_order_status_audit_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'admin_order_status_audit is immutable';
end;
$$;

drop trigger if exists admin_order_status_audit_no_update on public.admin_order_status_audit;
create trigger admin_order_status_audit_no_update
  before update on public.admin_order_status_audit
  for each row execute function public.admin_order_status_audit_immutable();

drop trigger if exists admin_order_status_audit_no_delete on public.admin_order_status_audit;
create trigger admin_order_status_audit_no_delete
  before delete on public.admin_order_status_audit
  for each row execute function public.admin_order_status_audit_immutable();

create or replace function public.admin_transition_order_status(
  p_order_id uuid,
  p_actor_id uuid,
  p_new_status public.order_status
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_previous_status public.order_status;
  v_allowed boolean := false;
begin
  if p_order_id is null or p_actor_id is null or p_new_status is null then
    raise exception 'Order, actor and target status are required';
  end if;

  select status into v_previous_status
    from public.orders
   where id = p_order_id
   for update;

  if not found then
    return false;
  end if;

  if v_previous_status = p_new_status then
    return false;
  end if;

  -- Payment and cancellation are controlled by their dedicated payment /
  -- cancellation workflows. Admin overrides cannot mark unpaid orders paid or
  -- cancel/refund an order without the corresponding inventory/refund actions.
  v_allowed := case v_previous_status
    when 'awaiting_shipment' then p_new_status in ('shipped', 'issue_open')
    when 'shipped' then p_new_status in ('delivered', 'issue_open')
    when 'delivered' then p_new_status in ('completed', 'issue_open')
    -- Disputes must be closed through the dedicated protection-case workflow.
    else false
  end;

  if not v_allowed then
    return false;
  end if;

  update public.orders
     set status = p_new_status,
         updated_at = now()
   where id = p_order_id;

  insert into public.admin_order_status_audit (
    order_id, actor_id, previous_status, new_status
  )
  values (
    p_order_id, p_actor_id, v_previous_status, p_new_status
  );

  return true;
end;
$$;

revoke all on function public.admin_transition_order_status(uuid, uuid, public.order_status) from public, anon, authenticated;
grant execute on function public.admin_transition_order_status(uuid, uuid, public.order_status) to service_role;
