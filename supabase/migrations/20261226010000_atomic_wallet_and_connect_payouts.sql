-- Atomic wallet ledger operations and seller Connect payout claims.
-- All money mutations run inside PostgreSQL transactions; Stripe calls remain outside
-- the transaction and use a stable Stripe idempotency key per sale ledger row.

-- Ensure fields consumed by the Connect payout service exist in the SQL schema.
alter table public.wallet_transactions
  add column if not exists stripe_transfer_id text,
  add column if not exists stripe_payout_id text,
  add column if not exists payout_transfer_id text,
  add column if not exists payout_attempt_key text;

alter table public.seller_profiles
  add column if not exists stripe_connect_account_id text;

-- Fail before installing uniqueness constraints if legacy data needs reconciliation.
-- Do not silently delete or merge financial ledger rows in a migration.
do $$
begin
  if exists (
    select stripe_connect_account_id
      from public.seller_profiles
     where stripe_connect_account_id is not null
     group by stripe_connect_account_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate Stripe Connect account IDs exist; reconcile seller_profiles before applying atomic wallet migration';
  end if;

  if exists (
    select stripe_transfer_id
      from public.wallet_transactions
     where stripe_transfer_id is not null
     group by stripe_transfer_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate Stripe transfer IDs exist; reconcile wallet_transactions before applying atomic wallet migration';
  end if;

  if exists (
    select payout_transfer_id
      from public.wallet_transactions
     where payout_transfer_id is not null
     group by payout_transfer_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate in-flight payout transfer IDs exist; reconcile wallet_transactions before applying atomic wallet migration';
  end if;

  if exists (
    select payout_attempt_key
      from public.wallet_transactions
     where payout_attempt_key is not null
     group by payout_attempt_key
    having count(*) > 1
  ) then
    raise exception 'Duplicate seller payout attempt keys exist; reconcile wallet_transactions before applying atomic wallet migration';
  end if;

  if exists (
    select user_id, order_number
      from public.wallet_transactions
     where type = 'sale' and order_number is not null
     group by user_id, order_number
    having count(*) > 1
  ) then
    raise exception 'Duplicate seller sale ledger rows exist; reconcile wallet_transactions before applying atomic wallet migration';
  end if;
end;
$$;

create unique index if not exists seller_profiles_stripe_connect_account_unique
  on public.seller_profiles (stripe_connect_account_id)
  where stripe_connect_account_id is not null;

create unique index if not exists wallet_transactions_stripe_transfer_unique
  on public.wallet_transactions (stripe_transfer_id)
  where stripe_transfer_id is not null;

create unique index if not exists wallet_transactions_payout_transfer_unique
  on public.wallet_transactions (payout_transfer_id)
  where payout_transfer_id is not null;

create unique index if not exists wallet_transactions_payout_attempt_key_unique
  on public.wallet_transactions (payout_attempt_key)
  where payout_attempt_key is not null;

create unique index if not exists wallet_transactions_sale_order_unique
  on public.wallet_transactions (user_id, order_number)
  where type = 'sale' and order_number is not null;

alter table public.wallet_transactions
  add column if not exists payout_claim_token uuid,
  add column if not exists payout_claimed_at timestamptz,
  add column if not exists payout_hold boolean not null default false,
  add column if not exists stripe_transfer_reversed_amount numeric(12,2) not null default 0;

-- Preserve existing active dispute holds before the force-release path is enabled.
with latest_escrow_state as (
  select distinct on (ee.order_id)
         ee.order_id,
         ee.to_state
    from public.escrow_events ee
   order by ee.order_id, ee.created_at desc, ee.id desc
)
update public.wallet_transactions wt
   set payout_hold = true,
       payout_available_at = null
  from public.orders o
  left join latest_escrow_state les on les.order_id = o.id
 where wt.order_number = o.order_number
   and wt.user_id = o.seller_id
   and wt.type = 'sale'
   and wt.status = 'pending'
   and (
     les.to_state = 'on_hold'
     or exists (
       select 1 from public.refund_events re
        where re.order_id = o.id
          and re.refund_type in ('partial', 'full')
          and re.status = 'completed'
     )
   );

create index if not exists wallet_transactions_due_payout_idx
  on public.wallet_transactions (payout_available_at, created_at)
  where type = 'sale' and status = 'pending' and stripe_transfer_id is null;

create or replace function public.credit_seller_sale_atomic(
  p_seller_id uuid,
  p_order_number text,
  p_product_title text,
  p_product_image_url text,
  p_amount numeric,
  p_payout_available_at timestamptz,
  p_description text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wallet_id uuid;
  v_transaction_id uuid;
  v_payout_hold boolean := false;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'Sale amount must be positive';
  end if;
  if p_seller_id is null or nullif(trim(p_order_number), '') is null then
    raise exception 'Seller and order number are required';
  end if;

  -- Serialize wallet creation/crediting per seller, then serialize this
  -- order's idempotent sale insert. Different first orders cannot race the
  -- unique wallets.user_id constraint.
  perform pg_advisory_xact_lock(hashtextextended(p_seller_id::text || ':wallet', 0));
  perform pg_advisory_xact_lock(hashtextextended(p_seller_id::text || ':' || p_order_number, 0));

  select id into v_wallet_id
    from public.wallets
   where user_id = p_seller_id
   for update;

  if v_wallet_id is null then
    insert into public.wallets (user_id) values (p_seller_id)
    returning id into v_wallet_id;
  end if;

  select id into v_transaction_id
    from public.wallet_transactions
   where user_id = p_seller_id
     and order_number = p_order_number
     and type = 'sale'
   limit 1;

  if v_transaction_id is not null then
    -- The existing sale ledger is authoritative for webhook retries, including
    -- legacy rows created under the previous seller-fee calculation. Never
    -- issue a second credit to "correct" an already-recorded sale automatically.
    return v_transaction_id;
  end if;

  select exists (
    select 1
      from public.orders o
     where o.order_number = p_order_number
       and o.seller_id = p_seller_id
       and (
         coalesce(o.refunded_amount, 0) > 0
         or (
           o.refund_status is not null
           and o.refund_status not in ('none', 'failed')
         )
         or exists (
           select 1 from public.refund_events re
            where re.order_id = o.id
              and re.refund_type in ('partial', 'full')
              and re.status in ('pending', 'processing', 'completed')
         )
         or (
           select ee.to_state
             from public.escrow_events ee
            where ee.order_id = o.id
            order by ee.created_at desc, ee.id desc
            limit 1
         ) = 'on_hold'
       )
  ) into v_payout_hold;

  insert into public.wallet_transactions (
    wallet_id, user_id, order_number, product_title, product_image_url,
    amount, fee_amount, status, type, payout_available_at, payout_hold, description
  )
  values (
    v_wallet_id, p_seller_id, p_order_number, p_product_title, p_product_image_url,
    round(p_amount, 2), 0, 'pending', 'sale',
    case when v_payout_hold then null else p_payout_available_at end,
    v_payout_hold,
    p_description
  )
  returning id into v_transaction_id;

  update public.wallets
     set pending_balance = pending_balance + round(p_amount, 2),
         updated_at = now()
   where id = v_wallet_id;

  return v_transaction_id;
end;
$$;

drop function if exists public.claim_seller_payout(uuid);

create function public.claim_seller_payout(
  p_sale_transaction_id uuid,
  p_force boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token uuid := gen_random_uuid();
begin
  update public.wallet_transactions wt
     set payout_claim_token = v_token,
         payout_claimed_at = now(),
         payout_attempt_key = coalesce(
           wt.payout_attempt_key,
           'rovexo-sale-payout-' || p_sale_transaction_id::text || '-' || gen_random_uuid()::text
         )
   where wt.id = p_sale_transaction_id
     and wt.type = 'sale'
     and wt.status = 'pending'
     and wt.stripe_transfer_id is null
     and wt.payout_hold = false
     and (p_force or (wt.payout_available_at is not null and wt.payout_available_at <= now()))
     and (
       wt.payout_claim_token is null
       or wt.payout_claimed_at < now() - interval '10 minutes'
     )
     and exists (
       select 1
         from public.orders o
        where o.order_number = wt.order_number
          and o.seller_id = wt.user_id
          and o.status not in ('cancelled', 'issue_open')
          and coalesce(o.refunded_amount, 0) = 0
          and (o.refund_status is null or o.refund_status in ('none', 'failed'))
          and (o.stripe_refund_id is null or o.refund_status = 'failed')
          and not exists (
            select 1 from public.protection_cases pc
             where pc.order_id = o.id
               and pc.status in ('open', 'awaiting_seller', 'awaiting_buyer', 'under_review', 'appealed')
          )
          and not exists (
            select 1 from public.refund_events re
             where re.order_id = o.id
               and re.status in ('pending', 'processing', 'completed')
          )
          and not exists (
            select 1 from public.stripe_refund_state srs
             where srs.order_id = o.id
               and srs.status in ('pending', 'processing', 'completed')
          )
     );

  if not found then
    return null;
  end if;
  return v_token;
end;
$$;

drop function if exists public.complete_seller_payout(uuid, uuid, text);

create or replace function public.record_seller_payout_transfer_attempt(
  p_sale_transaction_id uuid,
  p_attempt_key text,
  p_transfer_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_sale_transaction_id is null or nullif(trim(p_attempt_key), '') is null
     or nullif(trim(p_transfer_id), '') is null then
    raise exception 'Payout sale, attempt key and transfer ID are required';
  end if;

  update public.wallet_transactions
     set payout_transfer_id = p_transfer_id
   where id = p_sale_transaction_id
     and type = 'sale'
     and status = 'pending'
     and stripe_transfer_id is null
     and payout_attempt_key = p_attempt_key
     and (payout_transfer_id is null or payout_transfer_id = p_transfer_id);

  return found;
end;
$$;

create function public.complete_seller_payout(
  p_sale_transaction_id uuid,
  p_claim_token uuid,
  p_stripe_transfer_id text,
  p_order_id uuid,
  p_release_reason text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale public.wallet_transactions%rowtype;
  v_pending numeric(12,2);
  v_order public.orders%rowtype;
begin
  if nullif(trim(p_stripe_transfer_id), '') is null
     or p_order_id is null
     or p_release_reason is null
     or p_release_reason not in ('delivered_plus_24h', 'buyer_confirmed') then
    raise exception 'Stripe transfer, order and valid release reason are required';
  end if;

  -- Lock the order first. Refund-state reconciliation takes the same
  -- order → seller-sale lock order before persisting payout_hold.
  select * into v_order
    from public.orders
   where id = p_order_id
   for update;

  if not found then
    raise exception 'Payout order does not exist';
  end if;

  select * into v_sale
    from public.wallet_transactions
   where id = p_sale_transaction_id
   for update;

  if not found or v_sale.type <> 'sale'
     or v_order.order_number <> v_sale.order_number
     or v_order.seller_id <> v_sale.user_id then
    raise exception 'Payout order does not match seller sale ledger';
  end if;

  if v_order.status in ('cancelled', 'issue_open')
     or coalesce(v_order.refunded_amount, 0) > 0
     or (v_order.refund_status is not null and v_order.refund_status not in ('none', 'failed'))
     or (v_order.stripe_refund_id is not null and v_order.refund_status is null)
     or exists (
       select 1 from public.protection_cases pc
        where pc.order_id = v_order.id
          and pc.status in ('open', 'awaiting_seller', 'awaiting_buyer', 'under_review', 'appealed')
     )
     or exists (
       select 1 from public.refund_events re
        where re.order_id = v_order.id
          and re.status in ('pending', 'processing', 'completed')
     )
     or exists (
       select 1 from public.stripe_refund_state srs
        where srs.order_id = v_order.id
          and srs.status in ('pending', 'processing', 'completed')
     ) then
    return false;
  end if;

  if v_sale.status = 'completed' and v_sale.stripe_transfer_id = p_stripe_transfer_id then
    -- Repair the escrow lifecycle in the same transaction for safe retries
    -- after a transfer was committed by an earlier application version.
    insert into public.escrow_events (
      order_id, seller_id, event_type, from_state, to_state, amount,
      reason, correlation_id, metadata
    )
    select p_order_id, v_sale.user_id, 'moved_to_available', 'pending', 'available',
           v_sale.amount, p_release_reason, v_sale.id::text,
           jsonb_build_object('transferId', p_stripe_transfer_id)
     where not exists (
       select 1 from public.escrow_events
        where order_id = p_order_id
          and event_type = 'moved_to_available'
          and correlation_id = v_sale.id::text
     );

    insert into public.escrow_events (
      order_id, seller_id, event_type, from_state, to_state, amount,
      reason, correlation_id, metadata
    )
    select p_order_id, v_sale.user_id, 'hold_released', 'available', 'released',
           v_sale.amount, 'connect_transfer', v_sale.id::text,
           jsonb_build_object('transferId', p_stripe_transfer_id)
     where not exists (
       select 1 from public.escrow_events
        where order_id = p_order_id
          and event_type = 'hold_released'
          and correlation_id = v_sale.id::text
     );

    return true;
  end if;

  if v_sale.status <> 'pending'
     or v_sale.stripe_transfer_id is not null
     or v_sale.payout_transfer_id is distinct from p_stripe_transfer_id
     or v_sale.payout_hold
     or v_sale.payout_claim_token is distinct from p_claim_token then
    return false;
  end if;

  select pending_balance into v_pending
    from public.wallets
   where id = v_sale.wallet_id
   for update;

  if not found or v_pending < v_sale.amount then
    raise exception 'Pending wallet balance is insufficient for payout';
  end if;

  update public.wallets
     set pending_balance = pending_balance - v_sale.amount,
         updated_at = now()
   where id = v_sale.wallet_id;

  update public.wallet_transactions
     set status = 'completed',
         stripe_transfer_id = p_stripe_transfer_id,
         payout_transfer_id = null,
         payout_attempt_key = null,
         description = coalesce(description, '') || '|transfer:' || p_stripe_transfer_id,
         payout_claim_token = null,
         payout_claimed_at = null
   where id = p_sale_transaction_id;

  -- Wallet debit, transfer ledger state and escrow lifecycle commit atomically.
  insert into public.escrow_events (
    order_id, seller_id, event_type, from_state, to_state, amount,
    reason, correlation_id, metadata
  )
  values (
    p_order_id, v_sale.user_id, 'moved_to_available', 'pending', 'available',
    v_sale.amount, p_release_reason, v_sale.id::text,
    jsonb_build_object('transferId', p_stripe_transfer_id)
  )
  on conflict (order_id, event_type, correlation_id) do nothing;

  insert into public.escrow_events (
    order_id, seller_id, event_type, from_state, to_state, amount,
    reason, correlation_id, metadata
  )
  values (
    p_order_id, v_sale.user_id, 'hold_released', 'available', 'released',
    v_sale.amount, 'connect_transfer', v_sale.id::text,
    jsonb_build_object('transferId', p_stripe_transfer_id)
  )
  on conflict (order_id, event_type, correlation_id) do nothing;

  return true;
end;
$$;

create or replace function public.release_seller_payout_claim(
  p_sale_transaction_id uuid,
  p_claim_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.wallet_transactions
     set payout_claim_token = null,
         payout_claimed_at = null
   where id = p_sale_transaction_id
     and status = 'pending'
     and payout_claim_token = p_claim_token;
  return found;
end;
$$;

create or replace function public.replace_wallet_bank_account_atomic(
  p_user_id uuid,
  p_account_holder_name text,
  p_last_digits text,
  p_sort_code text,
  p_account_number text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_method_id uuid;
begin
  if p_user_id is null or nullif(trim(p_account_holder_name), '') is null
     or length(coalesce(p_last_digits, '')) <> 4
     or nullif(p_sort_code, '') is null
     or nullif(p_account_number, '') is null then
    raise exception 'Invalid bank account details';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':bank_account', 0));

  delete from public.withdraw_methods
   where user_id = p_user_id and provider = 'bank_account';

  insert into public.withdraw_methods (
    user_id, provider, label, last_digits, connected, is_default,
    account_holder_name, sort_code, account_number
  )
  values (
    p_user_id, 'bank_account', 'Bank account', p_last_digits, true, true,
    p_account_holder_name, p_sort_code, p_account_number
  )
  returning id into v_method_id;

  return v_method_id;
end;
$$;

revoke all on function public.credit_seller_sale_atomic(uuid, text, text, text, numeric, timestamptz, text) from public, anon, authenticated;
revoke all on function public.claim_seller_payout(uuid, boolean) from public, anon, authenticated;
revoke all on function public.complete_seller_payout(uuid, uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.record_seller_payout_transfer_attempt(uuid, text, text) from public, anon, authenticated;
revoke all on function public.release_seller_payout_claim(uuid, uuid) from public, anon, authenticated;
revoke all on function public.replace_wallet_bank_account_atomic(uuid, text, text, text, text) from public, anon, authenticated;

grant execute on function public.credit_seller_sale_atomic(uuid, text, text, text, numeric, timestamptz, text) to service_role;
grant execute on function public.claim_seller_payout(uuid, boolean) to service_role;
grant execute on function public.complete_seller_payout(uuid, uuid, text, uuid, text) to service_role;
grant execute on function public.record_seller_payout_transfer_attempt(uuid, text, text) to service_role;
grant execute on function public.release_seller_payout_claim(uuid, uuid) to service_role;
grant execute on function public.replace_wallet_bank_account_atomic(uuid, text, text, text, text) to service_role;

drop function if exists public.refund_seller_sale_atomic(uuid, uuid, text, text, numeric);

create function public.refund_seller_sale_atomic(
  p_order_id uuid,
  p_seller_id uuid,
  p_order_number text,
  p_product_title text,
  p_amount numeric,
  p_stripe_amount_reversed numeric
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale public.wallet_transactions%rowtype;
  v_wallet public.wallets%rowtype;
  v_amount numeric(12,2);
begin
  v_amount := round(p_amount, 2);
  if p_order_id is null or p_seller_id is null or nullif(trim(p_order_number), '') is null
     or v_amount is null or v_amount <= 0 then
    raise exception 'Invalid seller refund input';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_seller_id::text || ':' || p_order_number, 0));

  select * into v_sale
    from public.wallet_transactions
   where user_id = p_seller_id
     and order_number = p_order_number
     and type = 'sale'
   for update;

  if not found then
    return false;
  end if;

  if v_sale.status = 'refunded' then
    return true;
  end if;

  if abs(round(p_amount, 2) - v_sale.amount) > 0.01 then
    raise exception 'Seller refund amount does not match the sale ledger amount';
  end if;

  -- Never refund a sale while an external Stripe transfer may be in flight.
  -- This intentionally fails closed; a stale claim must be reconciled before
  -- the refund is retried, otherwise a late Stripe success could pay a refunded sale.
  if v_sale.payout_claim_token is not null then
    raise exception 'Seller payout is currently claimed; reconcile payout before refund';
  end if;

  select * into v_wallet
    from public.wallets
   where id = v_sale.wallet_id
   for update;

  if not found then
    raise exception 'Seller wallet not found';
  end if;

  if v_sale.status = 'pending' and v_sale.stripe_transfer_id is null
     and v_sale.payout_transfer_id is null then
    if v_wallet.pending_balance < v_sale.amount then
      raise exception 'Pending balance is insufficient for refund';
    end if;
    update public.wallets
       set pending_balance = pending_balance - v_sale.amount,
           updated_at = now()
     where id = v_wallet.id;
  elsif v_sale.status = 'pending' and v_sale.payout_transfer_id is not null then
    -- Stripe transfer was created but the wallet completion transaction did
    -- not commit. The sale remains in Pending, so reverse the external attempt
    -- and debit the still-pending seller proceeds exactly once.
    if p_stripe_amount_reversed is null
       or round(p_stripe_amount_reversed, 2) < v_sale.amount then
      raise exception 'In-flight Stripe payout must be fully reversed before seller refund';
    end if;
    if v_wallet.pending_balance < v_sale.amount then
      raise exception 'Pending balance is insufficient for in-flight payout refund';
    end if;
    update public.wallets
       set pending_balance = pending_balance - v_sale.amount,
           updated_at = now()
     where id = v_wallet.id;
    update public.wallet_transactions
       set stripe_transfer_reversed_amount = greatest(
             coalesce(stripe_transfer_reversed_amount, 0),
             least(round(p_stripe_amount_reversed, 2), v_sale.amount)
           )
     where id = v_sale.id;
  elsif v_sale.status in ('pending', 'failed') and v_sale.payout_transfer_id is not null then
    -- A transfer attempt was sent to Stripe, but the seller wallet payout
    -- commit never completed. Full reversal is required; the sale amount is
    -- still in pending_balance and must be consumed exactly once.
    if p_stripe_amount_reversed is null
       or round(p_stripe_amount_reversed, 2) < v_sale.amount then
      raise exception 'In-flight Stripe payout must be fully reversed before seller refund';
    end if;
    if v_wallet.pending_balance < v_sale.amount then
      raise exception 'Pending balance is insufficient for in-flight payout refund';
    end if;
    update public.wallets
       set pending_balance = pending_balance - v_sale.amount,
           updated_at = now()
     where id = v_wallet.id;
    update public.wallet_transactions
       set stripe_transfer_reversed_amount = greatest(
         coalesce(stripe_transfer_reversed_amount, 0),
         least(round(p_stripe_amount_reversed, 2), v_sale.amount)
       )
     where id = v_sale.id;
  elsif v_sale.status = 'completed' and v_sale.stripe_transfer_id is null then
    if v_wallet.available_balance < v_sale.amount then
      raise exception 'Available balance is insufficient for refund';
    end if;
    update public.wallets
       set available_balance = available_balance - v_sale.amount,
           updated_at = now()
     where id = v_wallet.id;
  elsif v_sale.status in ('completed', 'failed') and v_sale.stripe_transfer_id is not null then
    -- The caller must first reverse the outstanding Stripe transfer. Reconcile
    -- any webhook-credited amount and consume the full seller liability in this
    -- transaction so webhook ordering cannot double-credit the wallet.
    if p_stripe_amount_reversed is null
       or round(p_stripe_amount_reversed, 2) < v_sale.amount then
      raise exception 'Stripe transfer must be fully reversed before seller refund';
    end if;

    v_amount := least(round(p_stripe_amount_reversed, 2), v_sale.amount);
    if v_wallet.pending_balance + greatest(
      0, v_amount - coalesce(v_sale.stripe_transfer_reversed_amount, 0)
    ) < v_sale.amount then
      raise exception 'Pending balance is insufficient to reconcile reversed transfer';
    end if;

    update public.wallets
       set pending_balance = pending_balance
         + greatest(0, v_amount - coalesce(v_sale.stripe_transfer_reversed_amount, 0))
         - v_sale.amount,
           updated_at = now()
     where id = v_wallet.id;

    update public.wallet_transactions
       set stripe_transfer_reversed_amount = greatest(
         coalesce(stripe_transfer_reversed_amount, 0),
         v_amount
       )
     where id = v_sale.id;
  else
    raise exception 'Sale cannot be refunded from current state';
  end if;

  update public.wallet_transactions
     set status = 'refunded',
         payout_attempt_key = null,
         payout_claim_token = null,
         payout_claimed_at = null
   where id = v_sale.id;

  insert into public.wallet_transactions (
    wallet_id, user_id, order_number, product_title, amount, status, type, description
  )
  values (
    v_wallet.id, p_seller_id, p_order_number,
    'Refund — ' || p_order_number, -v_amount, 'completed', 'refund',
    'order:' || p_order_id::text
  );

  return true;
end;
$$;

revoke all on function public.refund_seller_sale_atomic(uuid, uuid, text, text, numeric, numeric) from public, anon, authenticated;
grant execute on function public.refund_seller_sale_atomic(uuid, uuid, text, text, numeric, numeric) to service_role;

drop function if exists public.restore_reversed_seller_transfer_atomic(text);

create function public.restore_reversed_seller_transfer_atomic(
  p_stripe_transfer_id text,
  p_amount_reversed numeric
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale public.wallet_transactions%rowtype;
  v_cumulative_reversed numeric(12,2);
  v_delta numeric(12,2);
begin
  if nullif(trim(p_stripe_transfer_id), '') is null
     or p_amount_reversed is null or p_amount_reversed <= 0 then
    raise exception 'Stripe transfer id and positive reversed amount are required';
  end if;

  select * into v_sale
    from public.wallet_transactions
   where (stripe_transfer_id = p_stripe_transfer_id or payout_transfer_id = p_stripe_transfer_id)
     and type = 'sale'
   for update;

  if not found then
    return false;
  end if;

  -- A refund has already consumed the seller liability; never re-credit it.
  if v_sale.status = 'refunded' then
    return true;
  end if;
  if v_sale.status = 'pending' and v_sale.payout_transfer_id = p_stripe_transfer_id then
    -- This transfer was created externally but the seller wallet transaction
    -- never completed. The proceeds remain in pending_balance; do not credit
    -- them a second time. Mark the attempt failed and held for refund/manual
    -- reconciliation rather than ever reusing a reversed Stripe transfer.
    update public.wallet_transactions
       set status = 'failed',
           payout_hold = true,
           payout_available_at = null,
           stripe_transfer_reversed_amount = greatest(
             coalesce(stripe_transfer_reversed_amount, 0),
             least(round(p_amount_reversed, 2), amount)
           ),
           payout_claim_token = null,
           payout_claimed_at = null
     where id = v_sale.id;
    return true;
  end if;

  if v_sale.status not in ('completed', 'failed') then
    return false;
  end if;

  v_cumulative_reversed := least(round(p_amount_reversed, 2), v_sale.amount);
  v_delta := greatest(0, v_cumulative_reversed - coalesce(v_sale.stripe_transfer_reversed_amount, 0));

  if v_delta > 0 then
    update public.wallets
       set pending_balance = pending_balance + v_delta,
           updated_at = now()
     where id = v_sale.wallet_id;
  end if;

  update public.wallet_transactions
     set status = 'failed',
         stripe_transfer_reversed_amount = greatest(
           coalesce(stripe_transfer_reversed_amount, 0),
           v_cumulative_reversed
         ),
         payout_claim_token = null,
         payout_claimed_at = null,
         description = case
           when description like '%|transfer_reversed:%' then description
           else coalesce(description, '') || '|transfer_reversed:' || p_stripe_transfer_id
         end
   where id = v_sale.id;

  return true;
end;
$$;

revoke all on function public.restore_reversed_seller_transfer_atomic(text, numeric) from public, anon, authenticated;
grant execute on function public.restore_reversed_seller_transfer_atomic(text, numeric) to service_role;

create or replace function public.hold_seller_sale_for_refund(
  p_seller_id uuid,
  p_order_number text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sale public.wallet_transactions%rowtype;
begin
  if p_seller_id is null or nullif(trim(p_order_number), '') is null then
    raise exception 'Seller and order number are required';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_seller_id::text || ':' || p_order_number, 0));

  select * into v_sale
    from public.wallet_transactions
   where user_id = p_seller_id
     and order_number = p_order_number
     and type = 'sale'
   for update;

  if not found then
    return false;
  end if;

  if v_sale.status = 'pending' and v_sale.stripe_transfer_id is null then
    -- Persist the hold even if a payout claim or uncommitted Stripe transfer
    -- attempt exists. The refund path can reverse the durable attempt ID.
    update public.wallet_transactions
       set payout_available_at = null,
           payout_hold = true
     where id = v_sale.id;
    return true;
  end if;

  -- Completed/failed/refunded entries are not eligible for the automatic
  -- pending-payout worker; any transferred funds require the refund workflow.
  return v_sale.status in ('completed', 'failed', 'refunded');
end;
$$;

revoke all on function public.hold_seller_sale_for_refund(uuid, text) from public, anon, authenticated;
grant execute on function public.hold_seller_sale_for_refund(uuid, text) to service_role;
