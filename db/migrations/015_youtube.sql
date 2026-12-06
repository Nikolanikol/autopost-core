-- YouTube: канал подключается через Google только ради комментариев (чтение, ответ, скрытие на проверку).
-- Ролики на YouTube по-прежнему публикуются через Buffer.
alter table social_accounts drop constraint if exists social_accounts_platform_check;
alter table social_accounts add constraint social_accounts_platform_check
  check (platform in ('instagram', 'tiktok', 'youtube'));
