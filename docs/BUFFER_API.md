# Buffer: единая отправка в Threads, YouTube и TikTok

Instagram продолжает публиковаться напрямую через существующую очередь. Прямая интеграция TikTok
в проекте ограничена черновиками; для публикации в Threads, YouTube и TikTok этот маршрут использует
каналы Buffer и их расписание.

## Подготовить Buffer API

1. Подтвердить адрес электронной почты Buffer. Раздел **Settings → API** не выдаёт ключ, пока email не подтверждён.
2. Там же создать персональный API key. Buffer включает API в Free-план: один ключ и до 1 000 запросов
   на подключённый канал за 30 дней (не более 3 000 для трёх каналов).
3. В интерфейсе autopost-core открыть **Каналы** и вставить ключ в форму Buffer. Ключ проверится
   запросом списка каналов и сохранится в зашифрованном виде в настройках workspace. Для серверной
   установки можно вместо этого задать `BUFFER_API_KEY` в окружении:

   ```env
   BUFFER_API_KEY=...
   ```

   Не передавать ключ в запросах от генераторов и не добавлять его в Git.

## Проверить каналы

`GET /api/v1/buffer/channels` вернёт организации и подключённые каналы Buffer. Запрос требует обычный
API-ключ autopost-core в заголовке `Authorization: Bearer ak_…`.

## Поставить материал в Buffer

```json
{
  "caption": "Новый ролик о запчастях",
  "media": [{ "url": "https://post.example.com/media/clip.mp4", "kind": "video" }],
  "targets": ["threads", "youtube", "tiktok"],
  "schedule": "queue"
}
```

Отправлять в `POST /api/v1/buffer/posts` с API-ключом autopost-core. В `targets` можно передать
Buffer channel ID (предпочтительно) или имя сервиса для обратной совместимости. `schedule: "queue"`
использует ближайшие свободные слоты соответствующих каналов Buffer; ISO-время задаёт время
публикации явно. Один ответ содержит результат по каждому каналу, включая частичные ошибки.
HTTP `207` означает частичный успех, `201` — успех на всех каналах, `422` — все цели отклонены.
Повтор запроса создаёт новые посты в Buffer; этот маршрут пока не поддерживает идемпотентность.

Видео и изображения должны быть доступны Buffer по публичному HTTPS URL и оставаться там до выхода
поста. Текущие локальные медиа URL проекта годятся только когда `PUBLIC_BASE_URL` ведёт на доступный
из интернета HTTPS-сервер. Этот маршрут отправляет посты напрямую в Buffer, а не записывает их во
внутреннюю очередь и историю `autopost-core`.

## Единый API autopost-core

`POST /api/v1/posts` принимает прямые аккаунты `targets` и Buffer-каналы `buffer_channel_ids` в
одном запросе. Так можно отправить один материал одновременно в Instagram и выбранные каналы Threads,
YouTube или TikTok. Для Buffer используются те же `media_ids` / `media_urls` и текст `caption`:

```json
{
  "caption": "Новый ролик о запчастях",
  "media_urls": ["https://post.example.com/media/clip.mp4"],
  "targets": [{ "account_id": "ACCOUNT_UUID", "options": { "type": "reel" } }],
  "buffer_channel_ids": ["BUFFER_CHANNEL_ID_1", "BUFFER_CHANNEL_ID_2"],
  "schedule": "2026-12-05T18:00:00+09:00",
  "idempotency_key": "video-123"
}
```

`buffer_channel_ids` берутся из `GET /api/v1/buffer/channels`. Для общей даты укажите ISO-время.
`next_slot` использует ближайший слот первого прямого аккаунта, а Buffer ставит материал в собственную
очередь; эти времена могут различаться. `now` передаёт Buffer публикацию в режим немедленной отправки.
Ответ содержит внутренний пост и отдельные результаты Buffer-каналов; HTTP 207 означает частичный успех.
Внутренняя очередь и Buffer остаются разными системами: календарь проекта объединяет запланированные
публикации и позволяет переносить события, но Buffer-посты не входят в локальную историю постов.

`idempotency_key` в едином `/api/v1/posts` защищает от дубля Buffer-отправки, когда запрос содержит
хотя бы одну прямую цель (`targets`): повтор распознаётся по внутреннему посту, и Buffer повторно
не вызывается. У Buffer-only запросов (`buffer_channel_ids` без `targets`) такого хранилища ключей пока
нет, поэтому автоматический повтор может создать дубликат. Для Buffer-only интеграции отключите
автоматические повторы или проверяйте очередь Buffer перед ручным повтором.

## Бесплатные ограничения

- Free: до 3 одновременно подключённых каналов и до 10 запланированных постов в очереди каждого
  канала (до 30 суммарно для Threads, YouTube и TikTok).
- Buffer API включён в Free-план; API имеет отдельные лимиты запросов.
- Buffer API публикует только каналы, подключённые к текущей организации Buffer. Список целей можно
  проверить через `GET /api/v1/buffer/channels`.

## MCP

MCP-сервер autopost-core ставит посты в Instagram (напрямую) и в каналы Buffer одним вызовом.

- `list_buffer_channels` — каналы Buffer бренда: id, service (threads / youtube / tiktok), name, paused, disconnected.
- `list_buffer_queue` — запланированные посты Buffer (канал, время в поясе бренда, начало текста, статус) и число
  запланированных на каждый канал; в Free лимит 10 постов в очереди канала.
- `create_post` — `accounts` (Instagram) необязателен, добавлен `buffer_channels`: id канала, имя канала или
  сервис (`"threads"`, `"youtube"`, `"tiktok"`). При неоднозначности (например, два канала TikTok) вернётся
  ошибка со списком. Нужен хотя бы один из `accounts` / `buffer_channels`.

Параметры площадок (применяются только к своим каналам Buffer):

| Параметр | Куда | Что делает |
| --- | --- | --- |
| `threads_text` | Threads | отдельный текст; иначе `caption`. Лимит 500 байт UTF-8 (кириллица — 2 байта на букву), при превышении ошибка в `dry_run` и отказ для этого канала |
| `youtube_title` | YouTube | заголовок до 100 знаков; иначе первая строка `caption` (в `dry_run` предупреждение) |
| `youtube_privacy` | YouTube | `public` (по умолчанию) / `unlisted` / `private` |
| `youtube_made_for_kids` | YouTube | по умолчанию `false` |
| `tiktok_title` | TikTok | необязательный заголовок |
| `cover_time_sec` | TikTok (и Instagram) | кадр обложки, `thumbnailOffset` в мс; YouTube не поддерживается |
| `ai_generated` | YouTube, TikTok | `isAiGenerated`; если не задан, не передаётся |

В Buffer-метаданные YouTube также уходит `categoryId` (по умолчанию `"22"`; Buffer требует его при создании).
`schedule`: ISO → `customScheduled` + `dueAt`, `now` → `shareNow`, `next_slot` → `addToQueue` (собственная
очередь Buffer, время может отличаться от слота Instagram). `dry_run: true` ничего не создаёт в Buffer, но
читает список каналов и показывает проверки и время по каждой цели. Результат реального вызова содержит
отдельный блок `buffer` по каждому каналу (`ok`, id поста Buffer, `due_at` в поясе бренда); частичный успех
не роняет вызов. Идемпотентность `idempotency_key` работает только при наличии Instagram-цели; Buffer-only
повтор создаст дубль.

Пример: Instagram + Threads + YouTube + TikTok одним вызовом.

```json
{
  "brand": "AXIS",
  "caption": "K5 из Кореи под ключ: считаем две цены\n\nПодробности в профиле. #axis",
  "media_urls": ["https://post.example.com/media/k5.mp4"],
  "accounts": ["@axiskoreancar"],
  "buffer_channels": ["threads", "youtube", "tiktok"],
  "threads_text": "K5 из Кореи под ключ: считаем две цены. Видео ниже.",
  "youtube_title": "K5 из Кореи: две цены",
  "youtube_privacy": "public",
  "tiktok_title": "K5: две цены",
  "cover_time_sec": 4.5,
  "schedule": "2026-12-05T18:00:00+09:00",
  "idempotency_key": "k5-two-prices",
  "dry_run": true
}
```

Сначала вызовите с `dry_run: true`, затем без него. Комментарии и сообщения Threads, YouTube и TikTok через
API не доступны — только Instagram.

Не проверено на живом Buffer: значения enum `YoutubePrivacy` (кроме `public`, значения по умолчанию) и
`PostType` в справочнике не перечислены, поэтому `unlisted` / `private` передаются по аналогии с YouTube;
`type` для YouTube (short / regularVideo) не передаётся.
