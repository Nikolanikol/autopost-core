import { NextResponse } from "next/server";
import { z } from "zod";
import { handler, HttpError, requireApiKey } from "@/lib/apiAuth";
import { brandToday, CHANNELS, PLATFORMS, platformFromLabel, PRODUCTS, redactPersonal, SEGMENTS, upsertLead } from "@/lib/leads";

export const runtime = "nodejs";

const keys = <T extends Record<string, string>>(m: T) => Object.keys(m) as [keyof T & string, ...(keyof T & string)[]];

// Заявка из бота или с сайта. Телефон, e-mail, паспорт и прочие личные поля не принимаются (лишние поля отбрасываются),
// а похожее на них в тексте заменяется на «[скрыто]».
const LeadSchema = z.object({
  source: z.enum(["bot", "site"]),
  external_ref: z.string().trim().min(1).max(120).describe("id заявки или пользователя во внешней системе: повтор не создаёт дубль"),
  username: z.string().trim().max(100).optional().describe("Ник в Telegram или Instagram, без @"),
  display_name: z.string().trim().max(100).optional(),
  channel: z.enum(keys(CHANNELS)).optional(),
  platform: z.enum(keys(PLATFORMS)).optional(),
  source_label: z.string().trim().max(80).optional().describe("Метка ссылки: ?start=ig_morning → ig_morning"),
  media_permalink: z.string().url().max(500).optional(),
  segment: z.enum(keys(SEGMENTS)).optional(),
  product: z.enum(keys(PRODUCTS)).optional(),
  wants: z.string().max(1000).optional(),
});

/**
 * Новая заявка → лид (этап «контакт», следующий шаг «Связаться», срок — сегодня).
 * Повтор с тем же source + external_ref дополняет существующего лида: 200 вместо 201.
 */
export const POST = handler(async (req: Request) => {
  const ws = await requireApiKey(req);
  const body = LeadSchema.parse(await req.json().catch(() => {
    throw new HttpError(400, "Тело запроса — JSON");
  }));
  const channel = body.channel ?? (body.source === "bot" ? "telegram" : "site");
  const { lead, created } = await upsertLead(ws, {
    ...body,
    channel,
    platform: body.platform ?? (body.source === "bot" ? platformFromLabel(body.source_label) : "site"),
    display_name: redactPersonal(body.display_name),
    wants: redactPersonal(body.wants)?.slice(0, 500) ?? null,
    stage: "contact",
    next_step: body.source === "bot" ? "Связаться в Telegram" : "Связаться по заявке с сайта",
    due_on: await brandToday(ws),
  });
  return NextResponse.json({ data: { id: lead.id, stage: lead.stage, created } }, { status: created ? 201 : 200 });
});
