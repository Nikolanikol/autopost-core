-- Продукт лида «Привоз из Китая» (china): из Китая, как и из Японии, AXIS возит через партнёров.
-- Раньше такие лиды записывали как «Под заказ: мото, трактор», и это портило аналитику по продуктам.
-- Ограничение из 012 названо Postgres по умолчанию: leads_product_check. Без «if exists», чтобы при другом имени
-- миграция упала, а не тихо оставила старое ограничение рядом с новым.

alter table leads drop constraint leads_product_check;
alter table leads add constraint leads_product_check
  check (product in ('korea', 'japan', 'china', 'report', 'order', 'customs'));
