-- Bring the deployed conversation/message schema in line with the fields
-- already consumed by the messaging store before installing the atomic RPC.
alter table public.conversations
  add column if not exists buyer_blocked boolean not null default false,
  add column if not exists seller_blocked boolean not null default false;

alter table public.messages
  add column if not exists delivered_at timestamptz,
  add column if not exists edited_at timestamptz,
  add column if not exists deleted_at timestamptz,
  add column if not exists reactions jsonb not null default '{}'::jsonb,
  add column if not exists reply_to_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'messages_reply_to_id_fkey'
       and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_reply_to_id_fkey
      foreign key (reply_to_id) references public.messages(id) on delete set null;
  end if;
end;
$$;

create index if not exists messages_reply_to_id_idx
  on public.messages(reply_to_id) where reply_to_id is not null;

-- Serialize message insertion and conversation unread counters in one transaction.
create or replace function public.append_message_atomic(
  p_conversation_id uuid,
  p_sender_id uuid,
  p_content text,
  p_kind public.message_kind,
  p_reply_to_id uuid,
  p_moderation_decision public.moderation_decision,
  p_moderation_warning text
)
returns public.messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_conversation public.conversations%rowtype;
  v_message public.messages%rowtype;
  v_sender_role public.sender_role;
begin
  if p_conversation_id is null or p_sender_id is null
     or nullif(trim(p_content), '') is null then
    raise exception 'Conversation, sender and message content are required';
  end if;

  select * into v_conversation
    from public.conversations
   where id = p_conversation_id
   for update;

  if not found then
    raise exception 'Conversation not found';
  end if;

  if v_conversation.buyer_id = p_sender_id then
    v_sender_role := 'buyer';
    if v_conversation.seller_blocked then
      raise exception 'Recipient has blocked this conversation';
    end if;
  elsif v_conversation.seller_id = p_sender_id then
    v_sender_role := 'seller';
    if v_conversation.buyer_blocked then
      raise exception 'Recipient has blocked this conversation';
    end if;
  else
    raise exception 'Sender is not a conversation participant';
  end if;

  if p_reply_to_id is not null and not exists (
    select 1 from public.messages
     where id = p_reply_to_id
       and conversation_id = p_conversation_id
  ) then
    raise exception 'Reply target does not belong to this conversation';
  end if;

  insert into public.messages (
    conversation_id, sender_id, sender_role, content, kind, status,
    reply_to_id, moderation_decision, moderation_warning, delivered_at
  )
  values (
    p_conversation_id, p_sender_id, v_sender_role, p_content,
    coalesce(p_kind, 'text'), 'sent', p_reply_to_id,
    p_moderation_decision, p_moderation_warning, now()
  )
  returning * into v_message;

  update public.conversations
     set last_message = p_content,
         last_message_at = now(),
         buyer_unread_count = case
           when v_sender_role = 'buyer' then buyer_unread_count
           else buyer_unread_count + 1
         end,
         seller_unread_count = case
           when v_sender_role = 'seller' then seller_unread_count
           else seller_unread_count + 1
         end
   where id = p_conversation_id;

  return v_message;
end;
$$;

revoke all on function public.append_message_atomic(
  uuid, uuid, text, public.message_kind, uuid, public.moderation_decision, text
) from public, anon, authenticated;
grant execute on function public.append_message_atomic(
  uuid, uuid, text, public.message_kind, uuid, public.moderation_decision, text
) to service_role;
