// MCP-инструменты: через них Claude управляет сервисом (бренды, очередь, посты, аналитика, комментарии).
// Каждый инструмент — тонкая обёртка над функциями ядра, те же правила и проверки, что в интерфейсе.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, ZodError } from "zod";
import type { ApiKeyContext } from "@/lib/apiAuth";
import { listAccounts } from "@/lib/accounts";
import { syncAccountAnalytics } from "@/lib/analytics";
import { accountSummary, audience, dailySeries, onlineHours, topMedia } from "@/lib/analyticsQueries";
import { ignoreComment, listComments, perform, syncComments } from "@/lib/comments";
import { BufferApiError, bufferReadIssue, listBufferChannels, listBufferScheduledPosts, type BufferChannel, type BufferPostSchedule } from "@/lib/bufferApi";
import { prepareBufferAssets } from "@/lib/bufferMedia";
import { scheduleBufferPost } from "@/lib/bufferQueue";
import { bufferRowKey, PENDING_NOTE, queueLimit } from "@/lib/bufferQueueRules";
import { matchBufferChannels, planBufferChannel, type ChannelPlan } from "@/lib/bufferRules";
import { one, q } from "@/lib/db";
import {
  CHANNELS, countLeads, FILTERS, findPersonal, getLead, listLeads, PLATFORMS, PRODUCTS, SEGMENTS, SOURCES, STAGES, updateLead, upsertLead,
  type Channel, type LeadFilter, type Platform, type Product, type Segment, type Source, type Stage,
} from "@/lib/leads";
import { ignoreConversation, replyToConversation, replyWindow, syncMessages } from "@/lib/messages";
import { probeUrl, registerMediaUrl } from "@/lib/media";
import { cancelPost, createPost, getPost, reschedulePost, retryTarget, ValidationError } from "@/lib/posts";
import { listSlots, nextFreeSlot, WEEKDAYS } from "@/lib/slots";
import { fmtIn, tzLabel } from "@/lib/tz";
import { publisherFor, type MediaItem } from "@/publishers";

class ToolError extends Error {}

type Brand = { id: string; name: string; timezone: string };
type Acc = { id: string; username: string | null; platform: string; status: string; external_id: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ───────── Разрешение бренда и аккаунта ───────── */

async function pickBrand(ctx: ApiKeyContext, arg?: string): Promise<Brand> {
  const brands = await q<Brand>("select id, name, timezone from workspaces order by created_at");
  const norm = (s: string) => s.trim().toLowerCase();
  if (ctx.scope === "brand") {
    const own = brands.find((b) => b.id === ctx.workspaceId);
    if (!own) throw new ToolError("Бренд ключа не найден");
    if (arg && norm(arg) !== norm(own.name) && arg !== own.id)
      throw new ToolError(`Этот ключ работает только с брендом «${own.name}». Для других брендов нужен ключ «все бренды».`);
    return own;
  }
  if (arg) {
    const hit =
      brands.find((b) => b.id === arg) ??
      brands.find((b) => norm(b.name) === norm(arg)) ??
      (brands.filter((b) => norm(b.name).includes(norm(arg))).length === 1 ? brands.find((b) => norm(b.name).includes(norm(arg))) : undefined);
    if (!hit) throw new ToolError(`Бренд «${arg}» не найден. Доступны: ${brands.map((b) => b.name).join(", ")}`);
    return hit;
  }
  if (brands.length === 1) return brands[0];
  throw new ToolError(`Укажите параметр brand. Доступные бренды: ${brands.map((b) => b.name).join(", ")}`);
}

async function pickAccount(brand: Brand, arg?: string): Promise<Acc> {
  const accs = await q<Acc>(
    "select id, username, platform, status, external_id from social_accounts where workspace_id=$1 order by username",
    [brand.id]
  );
  if (arg) {
    const a = arg.replace(/^@/, "").toLowerCase();
    const hit = accs.find((x) => x.id === arg || x.username?.toLowerCase() === a);
    if (!hit) throw new ToolError(`Аккаунт «${arg}» не найден в бренде «${brand.name}». Есть: ${accs.map((x) => "@" + x.username).join(", ") || "нет аккаунтов"}`);
    return hit;
  }
  if (accs.length === 1) return accs[0];
  // Без account — основной аккаунт: единственный Instagram бренда (YouTube и TikTok подключены как дополнительные).
  const ig = accs.filter((x) => x.platform === "instagram");
  if (ig.length === 1) return ig[0];
  const list = accs.map((x) => `@${x.username}${x.platform === "instagram" ? "" : ` (${x.platform})`}`).join(", ");
  throw new ToolError(`Укажите account (@username или id). В бренде «${brand.name}»: ${list || "нет аккаунтов"}`);
}

async function bufferChannelsOf(brand: Brand): Promise<BufferChannel[]> {
  try {
    return (await listBufferChannels(brand.id)).channels;
  } catch (e) {
    if (e instanceof BufferApiError) throw new ToolError(`Buffer недоступен для бренда «${brand.name}»: ${e.message}`);
    throw e;
  }
}

const when = (d: Date | string | null, tz: string) =>
  d ? { utc: new Date(d).toISOString(), local: fmtIn(new Date(d), tz) } : null;

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] });
const fail = (message: string, details?: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: details ? `${message}\n${JSON.stringify(details, null, 1)}` : message }],
});

/* ───────── Сервер ───────── */

const INSTRUCTIONS = `Сервис автопостинга и аналитики Instagram с несколькими брендами (у каждого свои аккаунты, очередь, комментарии).
Правила работы:
1. Начни с overview — он покажет бренды, аккаунты, очередь и новые комментарии. Параметр brand нужен почти везде; не угадывай бренд — если не уверен, спроси пользователя.
2. Публикации и ответы видны публично. Перед create_post, reply_comment и reply_message покажи пользователю итоговый текст и время и дождись согласия, если он не сказал «публикуй сам». Личные сообщения: сначала get_conversation (прочитай всю переписку), и учти reply_window — после 24 часов ответить нельзя. Для нового сценария сначала вызови create_post с dry_run=true.
3. Время: schedule принимает 'next_slot' (ближайший свободный слот аккаунта — предпочтительно), 'now' или ISO-время со смещением (например 2026-12-01T10:00:00+03:00). Часовой пояс бренда указан в ответах; показывай пользователю локальное время.
4. Перед планированием посмотри list_queue, чтобы не ставить два поста на одно время и видеть порядок публикаций.
5. Аналитика берётся из базы (обновляется раз в 3 часа); analytics_refresh запрашивай только если нужны свежие цифры.
6. Не делай выводов по нулям: у новых аккаунтов (<100 подписчиков) Instagram не отдаёт часть метрик.
7. Ошибки инструментов возвращаются текстом — прочти причину и исправь запрос, а не повторяй его вслепую.
8. Площадки: Instagram публикуется напрямую (accounts), Threads, YouTube и TikTok — через каналы Buffer (buffer_channels; список — list_buffer_channels). У Threads отдельный короткий текст threads_text (лимит 500 байт UTF-8, кириллица занимает 2 байта на букву), у YouTube свой заголовок youtube_title (до 100 знаков), YouTube и TikTok требуют видео. В Buffer Free до 10 запланированных постов в очереди канала — смотри list_buffer_queue. Если места нет, create_post с ISO-временем не падает: пост получает статус pending и хранится в ядре, воркер досылает его в Buffer по мере освобождения места (просроченные становятся ошибкой); отменить — cancel_buffer_pending. Для дубля поста Instagram передай source_post_id. Комментарии: Instagram и YouTube. Канал YouTube подключён как аккаунт с platform=youtube только ради комментариев (публикация на YouTube — по-прежнему через Buffer); у YouTube нет личных сообщений (dm в reply_comment не работает), hide_comment отправляет комментарий на проверку (вернуть можно), лиды из комментариев YouTube не заводятся, общие правила бренда на YouTube не действуют — только правила, созданные для YouTube-аккаунта; ответ или скрытие стоят 50 единиц из дневной квоты YouTube 10 000. Комментарии и сообщения Threads и TikTok через API недоступны. idempotency_key защищает и Buffer-only вызовы (повтор вернёт уже созданные записи).
9. Лиды (list_leads, create_lead, update_lead) — кто обратился и на каком он этапе. Кодовая фраза в комментарии и новое сообщение в директ заводят лида сами; ответ человека в директе сам переводит «контакт» в «диалог». Остальные этапы, следующий шаг, срок и суммы ставь через update_lead. Паспорт, телефон, адрес и данные документов в лида не записывай.`;

export function buildServer(ctx: ApiKeyContext) {
  const server = new McpServer({ name: "autopost-core", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const brandArg = z.string().optional().describe("Название или id бренда. Обязателен, если брендов несколько.");
  const accountArg = z
    .string()
    .optional()
    .describe("@username или id аккаунта. Без него берётся единственный Instagram-аккаунт бренда; для YouTube укажите его аккаунт.");

  type Hints = { readOnly?: boolean; destructive?: boolean; idempotent?: boolean; external?: boolean };
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    hints: Hints,
    fn: (a: z.infer<z.ZodObject<S>>) => Promise<unknown>
  ) {
    server.registerTool(
      name,
      {
        description,
        inputSchema: shape,
        annotations: {
          readOnlyHint: Boolean(hints.readOnly),
          destructiveHint: hints.readOnly ? false : Boolean(hints.destructive),
          idempotentHint: Boolean(hints.idempotent ?? hints.readOnly),
          openWorldHint: Boolean(hints.external),
        },
      },
      (async (args: any) => {
        try {
          return ok(await fn(args));
        } catch (e) {
          if (e instanceof ToolError) return fail(e.message);
          if (e instanceof ValidationError) return fail("Пост не прошёл проверку", e.issues);
          if (e instanceof ZodError) return fail("Неверные параметры", e.issues);
          console.error(`[mcp] ${name}:`, e);
          return fail(`Ошибка: ${(e as Error).message}`);
        }
      }) as any
    );
  }

  /* ── Обзор и бренды ── */

  tool("list_brands", "Список брендов и число аккаунтов в каждом.", {}, { readOnly: true }, async () => {
    const rows = await q<any>(
      `select w.id, w.name, w.timezone, (select count(*) from social_accounts a where a.workspace_id=w.id)::int as accounts
         from workspaces w order by w.created_at`
    );
    return ctx.scope === "brand" ? rows.filter((r) => r.id === ctx.workspaceId) : rows;
  });

  tool(
    "overview",
    "Сводка по бренду: аккаунты и их лимиты, очередь на ближайшие дни, ошибки публикаций, новые комментарии. Начинай с этого инструмента.",
    { brand: brandArg },
    { readOnly: true },
    async ({ brand: b }) => {
      const brand = await pickBrand(ctx, b);
      const accounts = await q<any>(
        `select a.id, a.username, a.platform, a.status,
                (select count(*) from ig_comments c where c.account_id=a.id and c.status in ('new','failed'))::int as new_comments,
                (select count(*) from ig_comments c where c.account_id=a.id and c.status in ('new','failed') and c.parent_id is not null)::int as new_thread_replies,
                (select count(*) from ig_conversations v where v.account_id=a.id and v.status='new')::int as new_messages
           from social_accounts a where a.workspace_id=$1 order by a.username`,
        [brand.id]
      );
      const counts = await q<any>(
        `select status, count(*)::int as n from posts where workspace_id=$1 and (scheduled_at >= now() - interval '1 day' or status in ('scheduled','publishing','failed','partial'))
          group by status`,
        [brand.id]
      );
      const upcoming = await q<any>(
        `select p.id, p.scheduled_at, p.status, left(p.base_caption, 80) as caption,
                (select string_agg('@' || a.username, ', ') from post_targets t join social_accounts a on a.id=t.account_id where t.post_id=p.id) as accounts
           from posts p where p.workspace_id=$1 and p.status in ('scheduled','publishing') order by p.scheduled_at limit 8`,
        [brand.id]
      );
      const failed = await q<any>(
        `select p.id, p.scheduled_at, t.last_error, a.username
           from posts p join post_targets t on t.post_id=p.id join social_accounts a on a.id=t.account_id
          where p.workspace_id=$1 and t.status='failed' and p.scheduled_at > now() - interval '7 days' order by p.scheduled_at desc limit 5`,
        [brand.id]
      );
      const leads = await countLeads(brand.id);
      return {
        brand: { name: brand.name, id: brand.id, timezone: `${brand.timezone} (${tzLabel(brand.timezone)})` },
        now_local: fmtIn(new Date(), brand.timezone),
        leads: { active: leads.tabs.active, overdue: leads.tabs.overdue, by_stage: leads.stages },
        accounts: accounts.map((a) => ({ ...a, username: "@" + a.username })),
        posts_by_status: Object.fromEntries(counts.map((c) => [c.status, c.n])),
        upcoming: upcoming.map((p) => ({ ...p, scheduled_at: when(p.scheduled_at, brand.timezone) })),
        failed_recent: failed.map((f) => ({ ...f, scheduled_at: when(f.scheduled_at, brand.timezone) })),
      };
    }
  );

  tool(
    "create_brand",
    "Создать новый бренд (пространство со своими аккаунтами и очередью). Только для ключа «все бренды».",
    { name: z.string().min(1).max(60) },
    {},
    async ({ name }) => {
      if (ctx.scope !== "all") throw new ToolError("Создавать бренды может только ключ «все бренды».");
      const cur = await one<{ timezone: string }>("select timezone from workspaces where id=$1", [ctx.workspaceId]);
      const row = await one<any>("insert into workspaces (name, timezone) values ($1,$2) returning id, name, timezone", [name.trim(), cur?.timezone ?? "Europe/Moscow"]);
      return { created: row, next: "Подключите аккаунт Instagram в интерфейсе: «Аккаунты» при выбранном бренде." };
    }
  );

  /* ── Аккаунты, слоты, медиа ── */

  tool("list_accounts", "Аккаунты бренда: id, ник, платформа, статус (active / needs_reauth / disabled).", { brand: brandArg }, { readOnly: true }, async ({ brand: b }) => {
    const brand = await pickBrand(ctx, b);
    return (await listAccounts(brand.id)).map((a: any) => ({ id: a.id, username: "@" + a.username, platform: a.platform, status: a.status }));
  });

  tool(
    "get_slots",
    "Слоты расписания аккаунта (день недели + время в поясе бренда) и ближайшие свободные слоты.",
    { brand: brandArg, account: accountArg, upcoming: z.number().int().min(1).max(14).default(5).describe("Сколько ближайших свободных слотов показать") },
    { readOnly: true },
    async ({ brand: b, account, upcoming }) => {
      const brand = await pickBrand(ctx, b);
      const acc = await pickAccount(brand, account);
      const slots = await listSlots(acc.id);
      const free: unknown[] = [];
      let after = new Date();
      for (let i = 0; i < upcoming; i++) {
        const s = await nextFreeSlot(brand.id, acc.id, after);
        if (!s) break;
        free.push(when(s, brand.timezone));
        after = new Date(s.getTime() + 60_000);
      }
      return {
        account: "@" + acc.username,
        timezone: brand.timezone,
        slots: slots.map((s) => `${WEEKDAYS[s.weekday]} ${s.at_time}`),
        next_free_slots: free,
        note: slots.length === 0 ? "Слотов нет — schedule='next_slot' не сработает. Добавьте через set_slots." : undefined,
      };
    }
  );

  tool(
    "set_slots",
    "Добавить слоты расписания аккаунта (по умолчанию дополняет существующие). replace=true удаляет все прежние слоты перед добавлением.",
    {
      brand: brandArg,
      account: accountArg,
      slots: z.array(z.object({
        weekdays: z.array(z.number().int().min(1).max(7)).min(1).describe("1=Пн … 7=Вс"),
        time: z.string().regex(/^\d{2}:\d{2}$/).describe("HH:MM в поясе бренда"),
      })).min(1),
      replace: z.boolean().default(false),
    },
    { destructive: true, idempotent: true },
    async ({ brand: b, account, slots, replace }) => {
      const brand = await pickBrand(ctx, b);
      const acc = await pickAccount(brand, account);
      if (replace) await q("delete from posting_slots where account_id=$1", [acc.id]);
      for (const s of slots)
        for (const wd of s.weekdays)
          await q("insert into posting_slots (account_id, weekday, at_time) values ($1,$2,$3) on conflict do nothing", [acc.id, wd, s.time]);
      return { account: "@" + acc.username, slots: (await listSlots(acc.id)).map((s) => `${WEEKDAYS[s.weekday]} ${s.at_time}`) };
    }
  );

  tool(
    "add_media",
    "Зарегистрировать медиа по публичному https-URL (проверка размеров, длительности, кодеков). Возвращает media_id для create_post. Для create_post можно передавать media_urls напрямую.",
    { brand: brandArg, url: z.string().url() },
    { external: true, idempotent: true },
    async ({ brand: b, url }) => {
      const brand = await pickBrand(ctx, b);
      try {
        const m: any = await registerMediaUrl(brand.id, url);
        return { media_id: m.id, kind: m.kind, width: m.width, height: m.height, duration_sec: m.duration_sec, warnings: m.validation?.warnings ?? [] };
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
    }
  );

  /* ── Очередь и посты ── */

  tool(
    "list_queue",
    "Очередь публикаций бренда в порядке выхода. view=upcoming — запланированные (ближайшие первыми), history — уже вышедшие/ошибки/отменённые, all — всё.",
    {
      brand: brandArg,
      account: accountArg,
      view: z.enum(["upcoming", "history", "all"]).default("upcoming"),
      limit: z.number().int().min(1).max(100).default(30),
    },
    { readOnly: true },
    async ({ brand: b, account, view, limit }) => {
      const brand = await pickBrand(ctx, b);
      const acc = account ? await pickAccount(brand, account) : null;
      const st = view === "upcoming" ? "p.status in ('scheduled','publishing')" : view === "history" ? "p.status in ('published','partial','failed','canceled')" : "true";
      const order = view === "upcoming" ? "p.scheduled_at asc" : "p.scheduled_at desc nulls last";
      const rows = await q<any>(
        `select p.id, p.status, p.scheduled_at, left(p.base_caption, 120) as caption, p.source,
                (select json_agg(json_build_object('account', '@' || a.username, 'status', t.status, 'type', t.options->>'type',
                                                   'permalink', t.permalink, 'error', t.last_error) order by a.username)
                   from post_targets t join social_accounts a on a.id=t.account_id where t.post_id=p.id) as targets
           from posts p
          where p.workspace_id=$1 and ${st}
            and ($2::uuid is null or exists (select 1 from post_targets t where t.post_id=p.id and t.account_id=$2))
          order by ${order} limit $3`,
        [brand.id, acc?.id ?? null, limit]
      );
      return { brand: brand.name, timezone: brand.timezone, count: rows.length, posts: rows.map((r) => ({ ...r, scheduled_at: when(r.scheduled_at, brand.timezone) })) };
    }
  );

  tool("get_post", "Подробности поста: статус каждой цели, ссылки, ошибки.", { brand: brandArg, post_id: z.string().uuid() }, { readOnly: true }, async ({ brand: b, post_id }) => {
    const brand = await pickBrand(ctx, b);
    const p: any = await getPost(post_id);
    if (!p || p.workspace_id !== brand.id) throw new ToolError("Пост не найден в этом бренде");
    return { ...p, scheduled_at: when(p.scheduled_at, brand.timezone) };
  });

  tool(
    "list_buffer_channels",
    "Каналы Buffer бренда (Threads, YouTube, TikTok): id, сервис, имя, пауза очереди, отключение. Только чтение. id, имя или сервис канала передаются в create_post.buffer_channels.",
    { brand: brandArg },
    { readOnly: true, external: true },
    async ({ brand: b }) => {
      const brand = await pickBrand(ctx, b);
      const channels = await bufferChannelsOf(brand);
      return {
        brand: brand.name,
        count: channels.length,
        channels: channels.map((c) => ({ id: c.id, service: c.service, name: c.name, paused: c.isQueuePaused, disconnected: c.isDisconnected })),
      };
    }
  );

  tool(
    "list_buffer_queue",
    "Запланированные посты Buffer: канал, время (в поясе бренда), начало текста, статус и число запланированных на каждый канал. В Free-плане Buffer до 10 постов в очереди канала. Только чтение.",
    { brand: brandArg, channel: z.string().optional().describe("id, имя или сервис канала; по умолчанию все каналы") },
    { readOnly: true, external: true },
    async ({ brand: b, channel }) => {
      const brand = await pickBrand(ctx, b);
      const all = (await bufferChannelsOf(brand)).filter((c) => !c.isDisconnected);
      let selected = all;
      if (channel) {
        const m = matchBufferChannels([channel], all);
        if (m.errors.length) throw new ToolError(m.errors.join("\n"));
        selected = m.channels;
      }
      let posts;
      try {
        posts = await listBufferScheduledPosts(brand.id, selected.map((c) => c.id));
      } catch (e) {
        if (e instanceof BufferApiError) throw new ToolError(`Buffer: ${e.message}`);
        throw e;
      }
      const FREE_LIMIT = queueLimit();
      const pending = await q<{ id: string; channel_id: string; service: string; text: string; due_at: Date; source_post_id: string | null }>(
        "select id, channel_id, service, text, due_at, source_post_id from buffer_posts where workspace_id=$1 and status='pending' and channel_id = any($2) order by due_at",
        [brand.id, selected.map((c) => c.id)]
      );
      return {
        pending_total: pending.length,
        pending_note: pending.length ? "pending — ждут места в очереди Buffer, воркер отправит автоматически; отмена — cancel_buffer_pending" : undefined,
        brand: brand.name,
        timezone: brand.timezone,
        free_plan_limit_per_channel: FREE_LIMIT,
        per_channel: selected.map((c) => {
          const n = posts.filter((p) => p.channelId === c.id).length;
          return { id: c.id, service: c.service, name: c.name, paused: c.isQueuePaused, scheduled: n, free_slots_left: Math.max(0, FREE_LIMIT - n), pending: pending.filter((x) => x.channel_id === c.id).length };
        }),
        note: posts.length >= 100 ? "Показаны первые 100 постов организации; счётчики могут быть занижены" : undefined,
        data_note: (() => {
          const issue = bufferReadIssue(brand.id);
          return issue ? `Buffer сейчас не отвечает (${issue.message}); очередь показана по данным на ${fmtIn(issue.dataAt, brand.timezone)}` : undefined;
        })(),
        posts: posts.map((p) => ({
          id: p.id,
          channel: p.channel?.name,
          service: p.channel?.service,
          status: p.status,
          due_at: when(p.dueAt, brand.timezone),
          text: (p.text ?? "").slice(0, 80),
        })),
        pending: pending.map((x) => ({
          id: x.id,
          channel: selected.find((c) => c.id === x.channel_id)?.name ?? x.channel_id,
          service: x.service,
          status: "pending",
          due_at: when(x.due_at, brand.timezone),
          text: (x.text ?? "").slice(0, 80),
          source_post_id: x.source_post_id,
        })),
      };
    }
  );

  tool(
    "cancel_buffer_pending",
    "Отменить отложенные (pending) посты Buffer, которые ещё не отправлены: по id записи (из list_buffer_queue) или по source_post_id (все отложенные дубли поста Instagram). Уже отправленные в Buffer не трогает.",
    {
      brand: brandArg,
      id: z.string().uuid().optional().describe("id отложенной записи из list_buffer_queue.pending"),
      source_post_id: z.string().uuid().optional().describe("id поста Instagram: отменяются все его pending-дубли"),
    },
    { destructive: true, idempotent: true },
    async ({ brand: b, id, source_post_id }) => {
      const brand = await pickBrand(ctx, b);
      if (!id && !source_post_id) throw new ToolError("Укажите id или source_post_id");
      const rows = await q<{ id: string; channel_id: string; service: string }>(
        `update buffer_posts set status='canceled' where workspace_id=$1 and status='pending' and ($2::uuid is null or id=$2) and ($3::uuid is null or source_post_id=$3)
         returning id, channel_id, service`,
        [brand.id, id ?? null, source_post_id ?? null]
      );
      return { canceled: rows.length, ids: rows.map((r) => r.id), note: rows.length ? undefined : "Отложенных (pending) записей не найдено: они уже отправлены, отменены или id неверен" };
    }
  );

  tool(
    "create_post",
    "Создать пост в аккаунты Instagram бренда (accounts) и/или каналы Buffer — Threads, YouTube, TikTok (buffer_channels). ПУБЛИЧНОЕ действие: покажи пользователю текст и время до отправки. dry_run=true только проверяет каналы, медиа, длины и показывает время выхода, ничего не создавая.",
    {
      brand: brandArg,
      caption: z.string().max(2200).default("").describe("Подпись"),
      media_urls: z.array(z.string().url()).default([]).describe("Публичные https-URL (jpeg / mp4)"),
      media_ids: z.array(z.string().uuid()).default([]).describe("id из add_media"),
      accounts: z.array(z.string()).default([]).describe("@username или id аккаунтов Instagram бренда"),
      buffer_channels: z.array(z.string()).default([]).describe("Каналы Buffer: id, имя канала или сервис ('threads' / 'youtube' / 'tiktok'); список — list_buffer_channels. Нужен хотя бы один из accounts / buffer_channels"),
      threads_text: z.string().optional().describe("Отдельный короткий текст для Threads (лимит 500 байт UTF-8); иначе уйдёт caption"),
      youtube_title: z.string().max(100).optional().describe("Заголовок YouTube (до 100 знаков); иначе первая строка подписи"),
      youtube_privacy: z.enum(["public", "unlisted", "private"]).optional().describe("YouTube: по умолчанию public"),
      youtube_made_for_kids: z.boolean().optional().describe("YouTube: видео для детей (по умолчанию false)"),
      youtube_category_id: z.string().regex(/^\d{1,3}$/).optional().describe("YouTube: id категории (например '2' — Autos & Vehicles); по умолчанию '22' — People & Blogs"),
      tiktok_title: z.string().optional().describe("TikTok: заголовок (необязательно)"),
      type: z.enum(["reel", "feed", "story"]).optional().describe("Instagram: по умолчанию видео → reel, фото → feed"),
      share_to_feed: z.boolean().optional().describe("Reels: показывать ещё и в ленте (по умолчанию да)"),
      cover_url: z.string().url().optional().describe("Reels: обложка картинкой (приоритетнее кадра)"),
      cover_time_sec: z.number().min(0).optional().describe("Обложка из кадра видео на этой секунде (например 4.5): Instagram, а в Buffer — TikTok"),
      first_comment: z.string().max(2200).optional().describe("Instagram: первый комментарий, аккаунт оставит его сразу после публикации"),
      ai_generated: z.boolean().optional().describe("Метка «создано ИИ»: Instagram AI info, в Buffer — isAiGenerated для YouTube/TikTok. Если не задан, не передаётся"),
      schedule: z.string().describe("'next_slot' (рекомендуется; в Buffer — собственная очередь канала), 'now' или ISO-время со смещением, напр. 2026-12-01T10:00:00+03:00"),
      idempotency_key: z.string().max(200).optional().describe("Повтор с тем же ключом не создаст дубль (и для Instagram, и для Buffer-only; для Buffer ключ строки = ключ:id канала)"),
      source_post_id: z.string().uuid().optional().describe("id поста Instagram, дублем которого является Buffer-пост (связь для отмены и календаря). Если в том же вызове есть accounts, связь ставится автоматически"),
      dry_run: z.boolean().default(false),
    },
    { external: true },
    async (a) => {
      const brand = await pickBrand(ctx, a.brand);
      if (a.accounts.length === 0 && a.buffer_channels.length === 0) throw new ToolError("Укажите accounts (Instagram) и/или buffer_channels (Threads, YouTube, TikTok)");
      const accs: Acc[] = [];
      for (const x of a.accounts) accs.push(await pickAccount(brand, x));
      const options: Record<string, unknown> = {};
      if (a.type) options.type = a.type;
      if (a.share_to_feed === false) options.share_to_feed = false;
      if (a.cover_url) options.cover_url = a.cover_url;
      if (a.cover_time_sec != null) options.cover_offset_ms = Math.round(a.cover_time_sec * 1000);
      if (a.first_comment?.trim()) options.first_comment = a.first_comment.trim();
      if (a.ai_generated) options.ai_generated = true;
      if (!/^(now|next_slot)$/.test(a.schedule) && Number.isNaN(Date.parse(a.schedule)))
        throw new ToolError("schedule: 'now', 'next_slot' или ISO-время со смещением, напр. 2026-12-01T10:00:00+03:00");

      // Каналы Buffer сопоставляются до любых действий: ошибка выбора канала не должна оставить полусозданный пост.
      let bufferChannels: BufferChannel[] = [];
      if (a.buffer_channels.length) {
        const m = matchBufferChannels(a.buffer_channels, await bufferChannelsOf(brand));
        if (m.errors.length) throw new ToolError(m.errors.join("\n"));
        bufferChannels = m.channels;
      }
      const planFor = (assets: { url: string; kind: "image" | "video" }[]): ChannelPlan[] =>
        bufferChannels.map((c) =>
          planBufferChannel(c, {
            caption: a.caption,
            threadsText: a.threads_text,
            youtubeTitle: a.youtube_title,
            youtubePrivacy: a.youtube_privacy,
            youtubeMadeForKids: a.youtube_made_for_kids,
            youtubeCategoryId: a.youtube_category_id,
            tiktokTitle: a.tiktok_title,
            coverTimeSec: a.cover_time_sec,
            aiGenerated: a.ai_generated,
            assets,
          })
        );
      const bufferSchedule: BufferPostSchedule =
        a.schedule === "next_slot" ? "queue" : a.schedule === "now" ? "now" : { at: new Date(a.schedule).toISOString() };
      const scheduleWarnings: string[] = [];
      if (bufferChannels.length && a.schedule === "next_slot")
        scheduleWarnings.push("next_slot для Buffer = addToQueue: пост встанет в собственную очередь канала Buffer, его время может отличаться от слота Instagram");
      if (bufferChannels.length && accs.length === 0 && !a.idempotency_key)
        scheduleWarnings.push("Только Buffer без idempotency_key: повторный вызов создаст новые посты в Buffer");
      if (bufferChannels.length && typeof bufferSchedule === "object")
        scheduleWarnings.push(`Если в очереди канала Buffer нет места (лимит ${queueLimit()}), пост получит статус pending и будет отправлен воркером позже`);
      const bufferTime = () =>
        a.schedule === "next_slot" ? "очередь Buffer (время назначит Buffer)" : when(a.schedule === "now" ? new Date() : new Date(a.schedule), brand.timezone);

      if (a.dry_run) {
        const media: MediaItem[] = [];
        for (const url of a.media_urls) {
          try {
            const p = await probeUrl(url);
            media.push({ id: "-", kind: p.kind, public_url: url, width: p.width, height: p.height, duration_sec: p.duration ?? null });
          } catch (e) {
            throw new ToolError(`Медиа ${url}: ${(e as Error).message}`);
          }
        }
        if (a.media_ids.length) {
          const rows = await q<MediaItem>("select * from media where workspace_id=$1 and id = any($2)", [brand.id, a.media_ids]);
          if (rows.length !== a.media_ids.length) throw new ToolError("Часть media_ids не найдена в этом бренде");
          media.push(...rows);
        }
        if (media.length === 0 && accs.length) throw new ToolError("Нужно хотя бы одно медиа (media_urls или media_ids)");
        const issues = accs.flatMap((acc) =>
          [...(acc.status !== "active" ? [{ level: "error", message: "аккаунт требует переподключения" }] : []), ...publisherFor(acc.platform).validate(media, options)].map((i) => ({ ...i, account: "@" + acc.username }))
        );
        let at: Date | null = null;
        if (accs.length) {
          if (a.schedule === "now") at = new Date();
          else if (a.schedule === "next_slot") at = await nextFreeSlot(brand.id, accs[0].id);
          else at = new Date(a.schedule);
          if (a.schedule === "next_slot" && !at) issues.push({ level: "error", message: "нет слотов расписания", account: "@" + accs[0].username });
        }
        const plans = planFor(media.map((m) => ({ url: m.public_url, kind: m.kind as "image" | "video" })));
        const buffer = plans.map((p) => ({
          channel_id: p.channel.id,
          service: p.channel.service,
          channel: p.channel.name,
          would_succeed: p.errors.length === 0,
          publish_at: bufferTime(),
          text: p.text,
          metadata: p.metadata,
          errors: p.errors,
          warnings: p.warnings,
        }));
        return {
          dry_run: true,
          would_succeed: !issues.some((i) => i.level === "error") && buffer.every((x) => x.would_succeed),
          publish_at: when(at, brand.timezone),
          accounts: accs.map((x) => "@" + x.username),
          issues,
          buffer,
          warnings: scheduleWarnings,
        };
      }

      let assets: { url: string; kind: "image" | "video" }[] = [];
      if (bufferChannels.length && (a.media_ids.length || a.media_urls.length)) assets = await prepareBufferAssets(brand.id, a.media_ids, a.media_urls);
      const plans = planFor(assets);
      // Ошибка в любом канале Buffer — ничего не создаём, чтобы не получить пост в Instagram без пары в Buffer (сначала dry_run).
      const blocked = plans.filter((p) => p.errors.length);
      if (blocked.length)
        throw new ToolError(`Пост не создан: ${blocked.map((p) => `${p.channel.service} «${p.channel.name}»: ${p.errors.join("; ")}`).join(" | ")}`);

      if (a.source_post_id) {
        const src: any = await getPost(a.source_post_id);
        if (!src || src.workspace_id !== brand.id) throw new ToolError("source_post_id: пост не найден в этом бренде");
      }
      let direct: Awaited<ReturnType<typeof createPost>> | null = null;
      if (accs.length) {
        direct = await createPost(
          brand.id,
          {
            caption: a.caption,
            media_urls: a.media_urls,
            media_ids: a.media_ids,
            targets: accs.map((acc) => ({ account_id: acc.id, options })),
            schedule: a.schedule as any,
            idempotency_key: a.idempotency_key,
          },
          "api"
        );
      }

      const buffer: unknown[] = [];
      if (direct && !direct.created) {
        for (const p of plans) buffer.push({ channel_id: p.channel.id, service: p.channel.service, channel: p.channel.name, ok: false, error: "Buffer не повторён: idempotency_key уже использован, чтобы не создать дубль" });
      } else {
        const results = await Promise.all(plans.map(async (p) => {
          const base = { channel_id: p.channel.id, service: p.channel.service, channel: p.channel.name, warnings: p.warnings };
          if (p.errors.length) return { ...base, ok: false, error: p.errors.join("; ") };
          try {
            const r = await scheduleBufferPost(brand.id, {
              channel: p.channel, text: p.text, assets: p.assets, schedule: bufferSchedule, metadata: p.metadata,
              sourcePostId: a.source_post_id ?? (direct?.post as any)?.id ?? null,
              idempotencyKey: bufferRowKey(a.idempotency_key, p.channel.id),
            });
            const due = r.status === "sent" && typeof bufferSchedule !== "object" ? bufferTime() : when(r.row.due_at, brand.timezone);
            return {
              ...base, ok: r.status !== "failed" && r.status !== "canceled", status: r.status, row_id: r.row.id, buffer_post_id: r.row.buffer_post_id, due_at: due,
              ...(r.status === "pending" ? { note: PENDING_NOTE } : {}),
              ...(r.reused ? { reused: true, note: "Запись с этим idempotency_key уже есть, повторно не создавалась" } : {}),
            };
          } catch (e) {
            return { ...base, ok: false, error: (e as Error).message };
          }
        }));
        buffer.push(...results);
      }
      const bufferOk = (buffer as { ok: boolean }[]).filter((x) => x.ok).length;
      const p: any = direct?.post;
      return {
        created: Boolean(direct?.created) || bufferOk > 0,
        partial: buffer.length > 0 && bufferOk < buffer.length,
        ...(p
          ? {
              post_id: p.id,
              status: p.status,
              publish_at: when(p.scheduled_at, brand.timezone),
              targets: p.targets.map((t: any) => ({ account: "@" + t.username, status: t.status })),
            }
          : {}),
        buffer,
        warnings: [...(direct?.warnings ?? []), ...scheduleWarnings],
      };
    }
  );

  tool(
    "reschedule_post",
    "Перенести запланированный пост на другое время (только статус scheduled, только в будущее).",
    { brand: brandArg, post_id: z.string().uuid(), scheduled_at: z.string().describe("ISO со смещением, напр. 2026-12-01T10:00:00+03:00") },
    { destructive: true, idempotent: true },
    async ({ brand: b, post_id, scheduled_at }) => {
      const brand = await pickBrand(ctx, b);
      const p: any = await getPost(post_id);
      if (!p || p.workspace_id !== brand.id) throw new ToolError("Пост не найден в этом бренде");
      const at = new Date(scheduled_at);
      if (Number.isNaN(at.getTime())) throw new ToolError("scheduled_at: нужен ISO-формат со смещением");
      if (at.getTime() < Date.now()) throw new ToolError("Нельзя перенести в прошлое");
      if (!(await reschedulePost(post_id, at))) throw new ToolError(`Переносить можно только запланированные посты (сейчас: ${p.status})`);
      return { post_id, publish_at: when(at, brand.timezone) };
    }
  );

  tool("cancel_post", "Отменить ещё не опубликованные цели поста. Уже вышедшее не удаляется.", { brand: brandArg, post_id: z.string().uuid() }, { destructive: true, idempotent: true }, async ({ brand: b, post_id }) => {
    const brand = await pickBrand(ctx, b);
    const p: any = await getPost(post_id);
    if (!p || p.workspace_id !== brand.id) throw new ToolError("Пост не найден в этом бренде");
    return { post_id, status: await cancelPost(post_id) };
  });

  tool("retry_post", "Повторить публикацию целей поста, которые завершились ошибкой.", { brand: brandArg, post_id: z.string().uuid() }, { external: true }, async ({ brand: b, post_id }) => {
    const brand = await pickBrand(ctx, b);
    const p: any = await getPost(post_id);
    if (!p || p.workspace_id !== brand.id) throw new ToolError("Пост не найден в этом бренде");
    const failed = p.targets.filter((t: any) => t.status === "failed");
    if (failed.length === 0) throw new ToolError("У поста нет целей с ошибкой");
    const res = [];
    for (const t of failed) res.push({ account: "@" + t.username, retried: await retryTarget(t.id) });
    return res;
  });

  /* ── Аналитика ── */

  const daysArg = z.number().int().min(1).max(30).default(7);
  tool(
    "analytics_summary",
    "Итоги аккаунта за период: подписчики, просмотры, охват, лайки, комментарии, репосты, сохранения, визиты в профиль, подписки/отписки, клики по кнопкам. series=true добавляет цифры по дням.",
    { brand: brandArg, account: accountArg, days: daysArg, series: z.boolean().default(false) },
    { readOnly: true },
    async ({ brand: b, account, days, series }) => {
      const brand = await pickBrand(ctx, b);
      const acc = await pickAccount(brand, account);
      return { account: "@" + acc.username, ...(await accountSummary(acc.id, days)), by_day: series ? await dailySeries(acc.id, days) : undefined };
    }
  );

  tool(
    "analytics_top_posts",
    "Публикации аккаунта с метриками (просмотры, охват, лайки, комментарии, репосты, сохранения, ER, среднее время просмотра Reels). Сортировка по любой метрике.",
    {
      brand: brandArg,
      account: accountArg,
      sort: z.enum(["date", "views", "reach", "likes", "comments", "shares", "saves", "er"]).default("views"),
      type: z.enum(["all", "reels", "feed"]).default("all"),
      since_days: z.number().int().min(1).max(365).optional().describe("Только публикации за последние N дней"),
      limit: z.number().int().min(1).max(50).default(10),
    },
    { readOnly: true },
    async ({ brand: b, account, sort, type, since_days, limit }) => {
      const brand = await pickBrand(ctx, b);
      const acc = await pickAccount(brand, account);
      return { account: "@" + acc.username, posts: await topMedia(acc.id, { sort, type, limit, since_days }) };
    }
  );

  tool("analytics_audience", "Аудитория аккаунта: страны, города, возраст, пол (доли в %).", { brand: brandArg, account: accountArg }, { readOnly: true }, async ({ brand: b, account }) => {
    const brand = await pickBrand(ctx, b);
    const acc = await pickAccount(brand, account);
    return { account: "@" + acc.username, ...(await audience(acc.id)) };
  });

  tool("analytics_online_hours", "Когда подписчики онлайн: лучшие часы для публикаций и среднее по каждому часу.", { brand: brandArg, account: accountArg }, { readOnly: true }, async ({ brand: b, account }) => {
    const brand = await pickBrand(ctx, b);
    const acc = await pickAccount(brand, account);
    return { account: "@" + acc.username, ...(await onlineHours(acc.id)) };
  });

  tool(
    "analytics_refresh",
    "Обновить статистику аккаунта из Instagram прямо сейчас (обычно она обновляется сама раз в 3 часа). Может занять до минуты.",
    { brand: brandArg, account: accountArg },
    { external: true, idempotent: true },
    async ({ brand: b, account }) => {
      const brand = await pickBrand(ctx, b);
      const acc = await pickAccount(brand, account);
      const r = await syncAccountAnalytics(acc.id);
      return { account: "@" + acc.username, refreshed: { media: r.media, post_insights: r.insights, days: r.days }, notes: r.notes.slice(0, 5) };
    }
  );

  /* ── Комментарии ── */

  async function ownComment(brand: Brand, id: string) {
    const c = await one<any>(
      "select c.*, a.username as account_username, a.platform as account_platform from ig_comments c join social_accounts a on a.id=c.account_id where c.id=$1 and a.workspace_id=$2",
      [id, brand.id]
    );
    if (!c) throw new ToolError("Комментарий не найден в этом бренде (нужен id из list_comments)");
    return c;
  }

  tool(
    "list_comments",
    "Комментарии под публикациями аккаунта (Instagram или YouTube — по account). status: new — ждут ответа, done — обработанные, all — все, кроме пропущенных, ignored — пропущенные (вручную или чужие ответы в ветках без нас; на них тоже можно ответить reply_comment по id). " +
      "В ответе есть id (для ответа/скрытия), текст, автор, подобранное правило и заготовка ответа. " +
      "Сюда же попадают ответы в ветках, где человек продолжает разговор после нашего ответа: у них есть поле thread — на чей комментарий это ответ и наш последний ответ в ветке перед ним.",
    {
      brand: brandArg,
      account: accountArg,
      status: z.enum(["new", "done", "all", "ignored"]).default("new"),
      limit: z.number().int().min(1).max(50).default(20),
    },
    { readOnly: true },
    async ({ brand: b, account, status, limit }) => {
      const brand = await pickBrand(ctx, b);
      const acc = await pickAccount(brand, account);
      const rows = await listComments(acc.id, status, limit);
      return {
        account: "@" + acc.username,
        platform: acc.platform,
        count: rows.length,
        comments: rows.map((r) => ({
          id: r.id,
          username: "@" + r.username,
          text: r.text,
          commented_at: when(r.commented_at, brand.timezone),
          status: r.status,
          hidden: r.hidden,
          media_permalink: r.media_permalink,
          suggested_reply: r.suggested_reply,
          suggested_dm: r.suggested_dm,
          reply_text: r.reply_text,
          last_error: r.last_error,
          rule: r.rule_name,
          ...(r.parent_id
            ? {
                thread: {
                  reply_to: { username: r.parent_username ? "@" + r.parent_username : null, text: r.parent_text },
                  our_last_reply: r.our_reply_text ? { text: r.our_reply_text, at: when(r.our_reply_at, brand.timezone) } : null,
                  how_to_reply: `reply_comment с этим id: ответ уйдёт в ту же ветку, @${r.username} в начале подставится сам`,
                },
              }
            : {}),
        })),
      };
    }
  );

  tool(
    "reply_comment",
    "Ответить на комментарий (ПУБЛИЧНО, необратимо) и/или отправить автору одно личное сообщение (до 7 дней после комментария; только Instagram — на YouTube личных сообщений нет). " +
      "Если это ответ в ветке (у него есть thread в list_comments), ответ уйдёт в ту же ветку с упоминанием @автора в начале. Покажи пользователю текст до отправки.",
    {
      brand: brandArg,
      comment_id: z.string().uuid().describe("id из list_comments"),
      reply: z.string().max(2200).optional().describe("Публичный ответ в комментариях"),
      dm: z.string().max(1000).optional().describe("Личное сообщение автору"),
    },
    { external: true, destructive: true },
    async ({ brand: b, comment_id, reply, dm }) => {
      const brand = await pickBrand(ctx, b);
      const c = await ownComment(brand, comment_id);
      if (!reply?.trim() && !dm?.trim()) throw new ToolError("Нужен reply и/или dm");
      if (dm?.trim() && c.account_platform === "youtube")
        throw new ToolError("На YouTube нет личных сообщений: ответьте публично (reply)");
      if (c.username && c.account_username && c.username.toLowerCase() === c.account_username.toLowerCase())
        throw new ToolError("Это наш собственный комментарий");
      // Защита от двойного ответа — по самому комментарию: у ответа в ветке свой статус, родитель не мешает.
      if (c.status === "replied" && reply) throw new ToolError(c.parent_id ? "На этот ответ в ветке уже отвечено" : "На этот комментарий уже отвечено");
      const r = await perform(comment_id, { reply: reply?.trim() || undefined, dm: dm?.trim() || undefined });
      return {
        ok: r.ok,
        errors: r.errors,
        comment: `@${c.username}: ${String(c.text).slice(0, 80)}`,
        ...(r.reply_text ? { sent_reply: r.reply_text } : {}),
        ...(c.parent_id ? { thread: true } : {}),
      };
    }
  );

  tool("hide_comment", "Скрыть комментарий или вернуть (hide=false). Instagram: другие его не видят. YouTube: комментарий уходит на проверку (зрители не видят), hide=false публикует его — так же публикуются комментарии, которые YouTube придержал сам (hidden=true в list_comments).", { brand: brandArg, comment_id: z.string().uuid(), hide: z.boolean().default(true) }, { external: true, idempotent: true }, async ({ brand: b, comment_id, hide }) => {
    const brand = await pickBrand(ctx, b);
    await ownComment(brand, comment_id);
    const r = await perform(comment_id, hide ? { hide: true } : { unhide: true });
    return { ok: r.ok, errors: r.errors };
  });

  tool("ignore_comment", "Пометить комментарий как не требующий ответа (на площадку ничего не отправляется).", { brand: brandArg, comment_id: z.string().uuid() }, { idempotent: true }, async ({ brand: b, comment_id }) => {
    const brand = await pickBrand(ctx, b);
    await ownComment(brand, comment_id);
    await ignoreComment(comment_id);
    return { ok: true };
  });

  tool("sync_comments", "Подтянуть свежие комментарии из Instagram (не дошедшие вебхуком) или YouTube (у него только опрос). Обычно не нужно: опрос идёт раз в 15 минут.", { brand: brandArg, account: accountArg }, { external: true, idempotent: true }, async ({ brand: b, account }) => {
    const brand = await pickBrand(ctx, b);
    const acc = await pickAccount(brand, account);
    return { account: "@" + acc.username, ...(await syncComments(acc.id)) };
  });

  /* ── Личные сообщения ── */

  async function ownConversation(brand: Brand, id: string) {
    const c = await one<any>(
      "select c.*, a.username as account_username from ig_conversations c join social_accounts a on a.id=c.account_id where c.id=$1 and a.workspace_id=$2",
      [id, brand.id]
    );
    if (!c) throw new ToolError("Диалог не найден в этом бренде (нужен id из list_conversations)");
    return c;
  }

  tool(
    "list_conversations",
    "Личные сообщения аккаунта (диалоги). status: new — человек написал последним, ждёт ответа; done — мы ответили; all. В ответе id диалога, ник, последнее сообщение и reply_window: пока open=true, можно ответить; после 24 часов от его сообщения Instagram ответ не примет.",
    {
      brand: brandArg,
      account: accountArg,
      status: z.enum(["new", "done", "all"]).default("new"),
      limit: z.number().int().min(1).max(50).default(20),
    },
    { readOnly: true },
    async ({ brand: b, account, status, limit }) => {
      const brand = await pickBrand(ctx, b);
      const acc = await pickAccount(brand, account);
      const st = status === "new" ? "status='new'" : status === "done" ? "status='replied'" : "status<>'ignored'";
      const rows = await q<any>(
        `select id, participant_username, last_text, status, last_message_at, last_incoming_at, last_error
           from ig_conversations where account_id=$1 and ${st} order by last_message_at desc nulls last limit $2`,
        [acc.id, limit]
      );
      return {
        account: "@" + acc.username,
        count: rows.length,
        conversations: rows.map((r) => ({
          id: r.id,
          from: r.participant_username ? "@" + r.participant_username : "?",
          status: r.status,
          last_message: r.last_text,
          last_message_at: when(r.last_message_at, brand.timezone),
          reply_window: replyWindow(r.last_incoming_at),
          last_error: r.last_error,
        })),
      };
    }
  );

  tool(
    "get_conversation",
    "Вся переписка с одним человеком (последние сообщения по времени). Прочитай её перед ответом: вопрос может быть в предыдущих сообщениях.",
    { brand: brandArg, conversation_id: z.string().uuid().describe("id из list_conversations"), limit: z.number().int().min(1).max(100).default(30) },
    { readOnly: true },
    async ({ brand: b, conversation_id, limit }) => {
      const brand = await pickBrand(ctx, b);
      const c = await ownConversation(brand, conversation_id);
      const msgs = await q<any>(
        "select direction, text, attachments, sent_at from (select * from ig_messages where conversation_id=$1 order by sent_at desc limit $2) m order by sent_at",
        [conversation_id, limit]
      );
      return {
        account: "@" + c.account_username,
        from: c.participant_username ? "@" + c.participant_username : "?",
        status: c.status,
        reply_window: replyWindow(c.last_incoming_at),
        messages: msgs.map((m) => ({
          who: m.direction === "in" ? "человек" : "мы",
          text: m.text,
          attachments: m.attachments?.length ? m.attachments : undefined,
          at: when(m.sent_at, brand.timezone),
        })),
      };
    }
  );

  tool(
    "reply_message",
    "Ответить человеку в личные сообщения (уходит сразу, необратимо). Работает только в течение 24 часов после его последнего сообщения (см. reply_window). Покажи пользователю текст до отправки.",
    { brand: brandArg, conversation_id: z.string().uuid().describe("id из list_conversations"), text: z.string().min(1).max(1000) },
    { external: true, destructive: true },
    async ({ brand: b, conversation_id, text }) => {
      const brand = await pickBrand(ctx, b);
      const c = await ownConversation(brand, conversation_id);
      const r = await replyToConversation(conversation_id, text);
      return { ok: r.ok, error: r.error, to: c.participant_username ? "@" + c.participant_username : c.participant_id };
    }
  );

  tool("ignore_conversation", "Пометить диалог как не требующий ответа (в Instagram ничего не отправляется). Новое сообщение от человека вернёт его в «новые».", { brand: brandArg, conversation_id: z.string().uuid() }, { idempotent: true }, async ({ brand: b, conversation_id }) => {
    const brand = await pickBrand(ctx, b);
    await ownConversation(brand, conversation_id);
    await ignoreConversation(conversation_id);
    return { ok: true };
  });

  tool("sync_messages", "Подтянуть из Instagram личные сообщения, которые не дошли вебхуком (обычно не нужно: опрос идёт раз в 15 минут).", { brand: brandArg, account: accountArg }, { external: true, idempotent: true }, async ({ brand: b, account }) => {
    const brand = await pickBrand(ctx, b);
    const acc = await pickAccount(brand, account);
    return { account: "@" + acc.username, ...(await syncMessages(acc.id)) };
  });

  tool("list_comment_rules", "Правила автоответа бренда: ключевые слова → ответ / личное сообщение / скрытие.", { brand: brandArg }, { readOnly: true }, async ({ brand: b }) => {
    const brand = await pickBrand(ctx, b);
    return q(
      `select r.id, r.name, r.keywords, r.action, r.reply_text, r.dm_text, r.auto, r.active, r.priority, coalesce('@' || a.username || case when a.platform = 'youtube' then ' (YouTube)' else '' end, 'все аккаунты Instagram') as scope
         from comment_rules r left join social_accounts a on a.id=r.account_id where r.workspace_id=$1 order by r.priority, r.created_at`,
      [brand.id]
    );
  });

  tool(
    "create_comment_rule",
    "Создать правило: если в комментарии есть любое из ключевых слов (регистр не важен, «*» — любой комментарий), ядро готовит ответ. auto=false (по умолчанию) — ответ только предлагается, отправляет человек; auto=true — отправляется сам (включай только по прямой просьбе пользователя). В тексте можно использовать {username}.",
    {
      brand: brandArg,
      name: z.string().min(1).max(80),
      keywords: z.array(z.string().min(1)).min(1),
      action: z.enum(["reply", "reply_dm", "dm", "hide"]),
      reply_text: z.string().max(2200).optional(),
      dm_text: z.string().max(1000).optional(),
      account: z.string().optional().describe("Только для этого аккаунта; без него — для всех Instagram-аккаунтов бренда (на YouTube действуют только правила его аккаунта, действия dm и reply_dm там не работают)"),
      auto: z.boolean().default(false),
      priority: z.number().int().default(100),
    },
    {},
    async (a) => {
      const brand = await pickBrand(ctx, a.brand);
      const acc = a.account ? await pickAccount(brand, a.account) : null;
      if (acc?.platform === "youtube" && (a.action === "dm" || a.action === "reply_dm"))
        throw new ToolError("На YouTube нет личных сообщений: для YouTube-аккаунта доступны действия reply и hide");
      if ((a.action === "reply" || a.action === "reply_dm") && !a.reply_text?.trim()) throw new ToolError("Для этого действия нужен reply_text");
      if ((a.action === "reply_dm" || a.action === "dm") && !a.dm_text?.trim()) throw new ToolError("Для этого действия нужен dm_text");
      const row = await one<any>(
        `insert into comment_rules (workspace_id, account_id, name, keywords, action, reply_text, dm_text, auto, priority)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id, name, auto`,
        [brand.id, acc?.id ?? null, a.name.trim(), a.keywords.map((k) => k.trim()), a.action, a.reply_text?.trim() || null, a.dm_text?.trim() || null, a.auto, a.priority]
      );
      return { created: row };
    }
  );

  tool(
    "update_comment_rule",
    "Включить/выключить правило (active) или режим автоответа (auto).",
    { brand: brandArg, rule_id: z.string().uuid(), active: z.boolean().optional(), auto: z.boolean().optional() },
    { idempotent: true },
    async ({ brand: b, rule_id, active, auto }) => {
      const brand = await pickBrand(ctx, b);
      const row = await one<any>(
        "update comment_rules set active=coalesce($3, active), auto=coalesce($4, auto) where id=$1 and workspace_id=$2 returning id, name, active, auto",
        [rule_id, brand.id, active ?? null, auto ?? null]
      );
      if (!row) throw new ToolError("Правило не найдено в этом бренде");
      return row;
    }
  );

  tool("delete_comment_rule", "Удалить правило автоответа.", { brand: brandArg, rule_id: z.string().uuid() }, { destructive: true, idempotent: true }, async ({ brand: b, rule_id }) => {
    const brand = await pickBrand(ctx, b);
    const r = await q("delete from comment_rules where id=$1 and workspace_id=$2 returning id", [rule_id, brand.id]);
    if (r.length === 0) throw new ToolError("Правило не найдено в этом бренде");
    return { deleted: true };
  });

  /* ── Лиды ── */

  const enumOf = <T extends Record<string, string>>(m: T) => z.enum(Object.keys(m) as [keyof T & string, ...(keyof T & string)[]]);
  const legend = (m: Record<string, string>) => Object.entries(m).map(([k, v]) => `${k} — ${v}`).join(", ");
  const leadOut = (l: any, tz: string) => ({
    id: l.id,
    who: l.username ? (l.channel === "instagram" || l.channel === "telegram" ? "@" + l.username : l.username) : l.display_name ?? "?",
    display_name: l.username ? l.display_name ?? undefined : undefined,
    channel: CHANNELS[l.channel as Channel],
    platform: PLATFORMS[l.platform as Platform],
    source: SOURCES[l.source as Source] + (l.source_label ? ` (${l.source_label})` : "") + (l.code_phrase ? `: «${l.code_phrase}»` : ""),
    video: l.media_permalink ?? undefined,
    segment: l.segment ? SEGMENTS[l.segment as Segment] : undefined,
    wants: l.wants ?? undefined,
    stage: `${l.stage} — ${STAGES[l.stage as Stage]}`,
    next_step: l.next_step ?? undefined,
    due_on: l.due_on ?? undefined,
    product: l.product ? PRODUCTS[l.product as Product] : undefined,
    deal_amount_rub: l.deal_amount ?? undefined,
    revenue_rub: l.revenue ?? undefined,
    notes: l.notes ?? undefined,
    conversation_id: l.conversation_id ?? undefined,
    conversation_status: l.conversation_status ?? undefined,
    reply_window: l.conversation_id && l.last_incoming_at !== undefined ? replyWindow(l.last_incoming_at) : undefined,
    comment_id: l.comment_id ?? undefined,
    created_at: when(l.created_at, tz)?.local,
    updated_at: when(l.updated_at, tz)?.local,
  });
  const noPersonal = (...texts: (string | null | undefined)[]) => {
    // Лиды видят все, у кого есть доступ к бренду: телефоны, номера документов и e-mail сюда не пишем.
    const hit = findPersonal(...texts);
    if (hit === "email") throw new ToolError("Похоже на e-mail: такие данные в лида не записываем.");
    if (hit) throw new ToolError("Похоже на номер телефона или документа: такие данные в лида не записываем.");
  };

  tool(
    "list_leads",
    `Лиды бренда: кто обратился, откуда, этап, следующий шаг и срок. filter: ${(Object.keys(FILTERS) as LeadFilter[]).map((k) => `${k} — ${FILTERS[k].label}`).join(", ")}. Можно искать по нику (search). В ответе также счётчики по вкладкам и этапам.`,
    {
      brand: brandArg,
      filter: z.enum(Object.keys(FILTERS) as [LeadFilter, ...LeadFilter[]]).default("active"),
      search: z.string().optional().describe("Ник или часть ника, имени, «что хочет», заметок"),
      limit: z.number().int().min(1).max(100).default(30),
      offset: z.number().int().min(0).default(0),
    },
    { readOnly: true },
    async ({ brand: b, filter, search, limit, offset }) => {
      const brand = await pickBrand(ctx, b);
      const counts = await countLeads(brand.id);
      const rows = await listLeads(brand.id, search ? "all" : filter, limit, offset, search);
      return {
        today: counts.today,
        tabs: Object.fromEntries((Object.keys(FILTERS) as LeadFilter[]).map((k) => [k, `${FILTERS[k].label}: ${counts.tabs[k]}`])),
        by_stage: counts.stages,
        count: rows.length,
        leads: rows.map((l) => leadOut(l, brand.timezone)),
      };
    }
  );

  const leadFields = {
    username: z.string().max(100).optional().describe("Ник без @ (Instagram или Telegram). По нику и каналу человек узнаётся повторно"),
    display_name: z.string().max(100).optional().describe("Если ника нет: имя или описание («покупатель отчёта»)"),
    channel: enumOf(CHANNELS).optional().describe(`Где общаемся: ${legend(CHANNELS)}`),
    platform: enumOf(PLATFORMS).optional().describe(`С какой площадки пришёл: ${legend(PLATFORMS)}`),
    source_label: z.string().max(80).optional().describe("Метка ссылки (ig, tt, tg_pamyatka) или пояснение"),
    media_permalink: z.string().url().optional().describe("Ролик, под которым пришёл"),
    code_phrase: z.string().max(80).optional(),
    segment: enumOf(SEGMENTS).optional().describe(legend(SEGMENTS)),
    wants: z.string().max(500).optional().describe("Что хочет, своими словами (без личных данных)"),
    stage: enumOf(STAGES).optional().describe(legend(STAGES)),
    next_step: z.string().max(300).optional(),
    due_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Срок следующего шага, YYYY-MM-DD (дата бренда)"),
    product: enumOf(PRODUCTS).optional().describe(legend(PRODUCTS)),
    deal_amount: z.number().nonnegative().optional().describe("Сумма сделки, ₽"),
    revenue: z.number().nonnegative().optional().describe("Доход AXIS, ₽"),
    notes: z.string().max(2000).optional(),
  };

  tool(
    "create_lead",
    "Завести лида вручную (или из бота, таблицы, звонка). Если человек с таким ником в этом канале уже есть, новый не создаётся: у существующего дополняются пустые поля. Личные данные (телефон, паспорт, e-mail, данные документов) не записывай.",
    {
      brand: brandArg,
      ...leadFields,
      source: enumOf(SOURCES).default("manual").describe(legend(SOURCES)),
      conversation_id: z.string().uuid().optional().describe("Диалог в директе (id из list_conversations)"),
      comment_id: z.string().uuid().optional().describe("Комментарий (id из list_comments)"),
      external_ref: z.string().max(120).optional().describe("id заявки во внешней системе: повтор с тем же id не создаст дубль"),
    },
    { idempotent: true },
    async ({ brand: b, ...a }) => {
      const brand = await pickBrand(ctx, b);
      if (!a.username?.trim() && !a.display_name?.trim() && !a.conversation_id && !a.external_ref) {
        throw new ToolError("Нужен ник (username), имя (display_name), диалог или id внешней заявки");
      }
      noPersonal(a.wants, a.notes, a.next_step, a.display_name);
      let accountId: string | null = null;
      if (a.conversation_id) {
        const c = await ownConversation(brand, a.conversation_id);
        accountId = c.account_id;
        a.username ??= c.participant_username ?? undefined;
      }
      if (a.comment_id) {
        const k = await one<any>(
          "select c.account_id, c.username, c.media_permalink from ig_comments c join social_accounts s on s.id=c.account_id where c.id=$1 and s.workspace_id=$2",
          [a.comment_id, brand.id]
        );
        if (!k) throw new ToolError("Комментарий не найден в этом бренде");
        accountId ??= k.account_id;
        a.username ??= k.username ?? undefined;
        a.media_permalink ??= k.media_permalink ?? undefined;
      }
      const { lead, created } = await upsertLead(brand.id, { ...a, account_id: accountId });
      // Для существующего лида upsert не трогает этап, шаг и суммы — если их передали явно, применяем.
      let out = lead;
      if (!created) {
        const patch = Object.fromEntries(
          (["stage", "next_step", "due_on", "deal_amount", "revenue", "notes"] as const).filter((k) => a[k] !== undefined).map((k) => [k, a[k]])
        );
        if (Object.keys(patch).length) out = await updateLead(brand.id, lead.id, patch);
      }
      return { created, lead: leadOut(out, brand.timezone) };
    }
  );

  tool(
    "update_lead",
    "Изменить лида: этап, следующий шаг и срок, продукт, суммы, заметки и т. д. Передавай только то, что меняешь; null очищает поле. Смена этапа пишется в историю лида.",
    {
      brand: brandArg,
      lead_id: z.string().uuid().describe("id из list_leads"),
      ...Object.fromEntries(Object.entries(leadFields).map(([k, v]) => [k, (v as z.ZodOptional<z.ZodTypeAny>).unwrap().nullable().optional()])) as {
        [K in keyof typeof leadFields]: z.ZodOptional<z.ZodNullable<ReturnType<(typeof leadFields)[K]["unwrap"]>>>;
      },
    },
    { idempotent: true },
    async ({ brand: b, lead_id, ...patch }) => {
      const brand = await pickBrand(ctx, b);
      if (!(await getLead(brand.id, lead_id))) throw new ToolError("Лид не найден в этом бренде (нужен id из list_leads)");
      noPersonal(patch.wants, patch.notes, patch.next_step, patch.display_name);
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (!Object.keys(clean).length) throw new ToolError("Нечего менять: передай хотя бы одно поле");
      try {
        return { lead: leadOut(await updateLead(brand.id, lead_id, clean), brand.timezone) };
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
    }
  );

  return server;
}
