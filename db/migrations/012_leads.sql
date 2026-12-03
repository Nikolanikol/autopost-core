-- Лиды: одно обращение человека — одна строка. Заходят сами (кодовая фраза в комментарии, первое сообщение в директ,
-- заявка из бота или сайта через API) или вручную. Паспортные данные, телефоны и документы здесь не храним.

create table leads (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  account_id       uuid references social_accounts(id) on delete set null,
  -- Где общаемся и под каким ником (ник без @). По этой паре узнаём человека повторно.
  channel          text not null default 'instagram' check (channel in ('instagram', 'telegram', 'site', 'other')),
  username         text,
  display_name     text,                       -- если ника нет: имя или описание («покупатель отчёта»)
  -- Откуда пришёл: площадка, способ, метка ссылки, ролик, кодовая фраза.
  platform         text not null default 'instagram'
                   check (platform in ('instagram', 'tiktok', 'youtube', 'threads', 'telegram', 'site', 'other')),
  source           text not null default 'manual' check (source in ('comment', 'dm', 'bot', 'site', 'manual')),
  source_label     text,                       -- метка ссылки (ig, tt, tg_pamyatka…) или пояснение
  media_permalink  text,                       -- ролик, под которым пришёл
  code_phrase      text,                       -- название правила кодовой фразы
  segment          text check (segment in ('buyer', 'owner', 'report', 'law', 'other')),
  wants            text,                       -- что хочет, своими словами
  -- Воронка: контакт → диалог → расчёт → договор → оплата; закрытые: молчит, отказ, не клиент.
  stage            text not null default 'contact'
                   check (stage in ('contact', 'dialog', 'calc', 'contract', 'paid', 'silent', 'lost', 'not_lead')),
  next_step        text,
  due_on           date,
  product          text check (product in ('korea', 'japan', 'report', 'order', 'customs')),
  deal_amount      numeric(14, 2),             -- сумма сделки, ₽
  revenue          numeric(14, 2),             -- доход AXIS, ₽
  notes            text,
  comment_id       uuid references ig_comments(id) on delete set null,
  conversation_id  uuid references ig_conversations(id) on delete set null,
  external_ref     text,                       -- id заявки во внешней системе (бот, сайт): повтор не создаёт дубль
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create unique index leads_ws_channel_username on leads (workspace_id, channel, lower(username)) where username is not null;
create unique index leads_conversation on leads (conversation_id) where conversation_id is not null;
create unique index leads_external_ref on leads (workspace_id, source, external_ref) where external_ref is not null;
create index leads_ws_stage_due on leads (workspace_id, stage, due_on);

-- История лида: создан, сменился этап, пришло сообщение, привязали комментарий. Для воронки в аналитике.
create table lead_log (
  id      bigserial primary key,
  lead_id uuid not null references leads(id) on delete cascade,
  event   text not null,
  detail  jsonb not null default '{}',
  at      timestamptz not null default now()
);
create index lead_log_lead on lead_log (lead_id, at);
