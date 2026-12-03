-- Кэш чтений Buffer API (каналы, запланированные посты, метрики): общий для web и воркера, переживает перезапуск.
-- Buffer Free даёт 150 запросов за 15 минут и 600 за сутки на весь аккаунт, поэтому читаем не чаще TTL,
-- а когда Buffer отвечает ошибкой или 429 — показываем последние удачные данные.

create table buffer_cache (
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  key           text not null,                -- channels | posts | metrics:<канал>:<с>:<по>
  data          jsonb not null,
  fetched_at    timestamptz not null default now(),
  expired       boolean not null default false,   -- после записи в Buffer: перечитать, а старое держать запасным
  primary key (workspace_id, key)
);
