-- Директ Instagram в Telegram: тема на каждого человека в закрытой форум-группе менеджеров,
-- ответ из темы уходит в директ. Код — src/lib/tgInbox.ts, описание — docs/TELEGRAM_INBOX.md.

create table tg_inbox_topics (
  conversation_id   uuid primary key references ig_conversations(id) on delete cascade,
  chat_id           text not null,               -- id группы (-100…)
  thread_id         bigint not null,             -- id темы (message_thread_id)
  header_message_id bigint,                      -- шапка темы: кто, этап, окно ответа, кнопки этапов
  created_at        timestamptz not null default now(),
  unique (chat_id, thread_id)
);

-- Когда сообщение скопировано в тему. Ответ, написанный в самой теме, помечается сразу — назад не копируется.
alter table ig_messages add column tg_relayed_at timestamptz;
-- Всё, что пришло до этой миграции, в темы не копируем: тема появится с первым новым сообщением,
-- а прежняя переписка покажется в ней коротким блоком «Раньше в переписке».
update ig_messages set tg_relayed_at = now();

-- Напоминания «ждёт ответа»: к какому сообщению человека они относятся и сколько уже отправлено.
alter table ig_conversations add column tg_remind_for timestamptz;
alter table ig_conversations add column tg_remind_count smallint not null default 0;
