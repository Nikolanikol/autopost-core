-- Автоответчик на личные сообщения (Claude API): журнал решений.
-- Одна строка = одно обработанное «последнее входящее» диалога; unique защищает от двойного ответа
-- (два worker-а или повторный тик): кто первым вставил строку, тот и отвечает.

create table ig_autoreply_log (
  id               uuid primary key default gen_random_uuid(),
  conversation_id  uuid not null references ig_conversations(id) on delete cascade,
  incoming_at      timestamptz not null,          -- last_incoming_at диалога, на которое отвечаем
  decision         text not null default 'processing' check (decision in ('processing', 'reply', 'handoff', 'skip', 'error')),
  reply_text       text,
  reason           text,                          -- почему передали Коле / пропустили / что пошло не так
  sent             boolean not null default false, -- ушло ли сообщение клиенту
  model            text,
  input_tokens     integer,
  output_tokens    integer,
  created_at       timestamptz not null default now(),
  unique (conversation_id, incoming_at)
);
create index ig_autoreply_log_time on ig_autoreply_log (created_at desc);
