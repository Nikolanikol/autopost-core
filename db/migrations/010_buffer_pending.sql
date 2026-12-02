-- Отложенная очередь Buffer: посты для каналов Threads / YouTube / TikTok.
-- Если в очереди канала Buffer нет места (Free: 10), пост хранится здесь со status='pending',
-- а воркер досылает его, когда место освободится. Отправленные тоже записываются (status='sent'),
-- чтобы работала идемпотентность и связь с исходным постом Instagram.

create table buffer_posts (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  channel_id       text not null,                 -- id канала Buffer
  service          text not null,                 -- threads / youtube / tiktok
  text             text not null default '',
  assets           jsonb not null default '[]',   -- [{url, kind, thumbnailOffsetMs?}]
  metadata         jsonb,                         -- параметры площадки (YouTube, TikTok)
  due_at           timestamptz not null,
  status           text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'canceled')),
  buffer_post_id   text,
  error            text,
  attempts         int not null default 0,
  source_post_id   uuid references posts(id) on delete set null,
  idempotency_key  text,
  created_at       timestamptz not null default now(),
  sent_at          timestamptz
);
create index buffer_posts_ws_status_due on buffer_posts (workspace_id, status, due_at);
create unique index buffer_posts_idem on buffer_posts (workspace_id, channel_id, idempotency_key) where idempotency_key is not null;
create index buffer_posts_source on buffer_posts (source_post_id) where source_post_id is not null;
