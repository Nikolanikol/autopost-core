"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { defaultWorkspaceId, one } from "@/lib/db";
import {
  brandToday, CHANNELS, findPersonal, getLead, PLATFORMS, PRODUCTS, SEGMENTS, STAGES, updateLead, upsertLead,
  type LeadPatch,
} from "@/lib/leads";

const str = (fd: FormData, k: string) => (fd.has(k) ? String(fd.get(k) ?? "").trim() : undefined);
const oneOf = <T extends Record<string, string>>(m: T, v: string | undefined) => (v && v in m ? (v as keyof T & string) : undefined);
const money = (v: string | undefined) => {
  if (v === undefined) return undefined;
  const n = Number(v.replace(/[\s ₽]/g, "").replace(",", "."));
  return v === "" ? null : Number.isFinite(n) && n >= 0 ? n : undefined;
};

function back(fd: FormData, extra: Record<string, string> = {}) {
  const ret = String(fd.get("return") ?? "/leads");
  const url = new URL(ret.startsWith("/leads") ? ret : "/leads", "http://x");
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return url.pathname + url.search;
}

function personalError(...texts: (string | null | undefined)[]) {
  const hit = findPersonal(...texts);
  return hit === "email" ? "Похоже на e-mail: в лидах его не храним." : hit ? "Похоже на телефон или номер документа: в лидах его не храним." : null;
}

/** Новый лид вручную. Если человек с таким ником уже есть, дополняем его. */
export async function createLeadAction(fd: FormData) {
  const ws = await defaultWorkspaceId();
  const username = str(fd, "username") ?? "";
  const display_name = str(fd, "display_name") ?? "";
  const wants = str(fd, "wants") ?? "";
  const next_step = str(fd, "next_step") ?? "";
  if (!username && !display_name) redirect(back(fd, { err: "Нужен ник или имя" }));
  const err = personalError(display_name, wants, next_step);
  if (err) redirect(back(fd, { err }));
  const { lead, created } = await upsertLead(ws, {
    username,
    display_name: display_name || null,
    channel: oneOf(CHANNELS, str(fd, "channel")) ?? "instagram",
    platform: oneOf(PLATFORMS, str(fd, "platform")) ?? "instagram",
    source: "manual",
    segment: oneOf(SEGMENTS, str(fd, "segment")) ?? null,
    wants: wants || null,
    stage: "contact",
    next_step: next_step || "Связаться",
    due_on: str(fd, "due_on") || (await brandToday(ws)),
  });
  revalidatePath("/leads");
  redirect(`/leads?${new URLSearchParams({ q: lead.username ?? lead.display_name ?? "", t: "all", ok: created ? "created" : "merged" })}`);
}

/** Изменить лида: меняются только поля, которые есть в форме; пустое поле очищает значение. */
export async function updateLeadAction(fd: FormData) {
  const ws = await defaultWorkspaceId();
  const id = String(fd.get("id") ?? "");
  if (!(await getLead(ws, id))) return;
  const patch: LeadPatch = {};
  const text = (k: "next_step" | "wants" | "notes" | "display_name" | "username" | "source_label") => {
    const v = str(fd, k);
    if (v !== undefined) patch[k] = v || null;
  };
  (["next_step", "wants", "notes", "display_name", "username", "source_label"] as const).forEach(text);
  const stage = oneOf(STAGES, str(fd, "stage"));
  if (stage) patch.stage = stage;
  if (fd.has("segment")) patch.segment = oneOf(SEGMENTS, str(fd, "segment")) ?? null;
  if (fd.has("product")) patch.product = oneOf(PRODUCTS, str(fd, "product")) ?? null;
  if (fd.has("due_on")) patch.due_on = str(fd, "due_on") || null;
  const deal = money(str(fd, "deal_amount"));
  if (deal !== undefined) patch.deal_amount = deal;
  const rev = money(str(fd, "revenue"));
  if (rev !== undefined) patch.revenue = rev;

  const err = personalError(patch.next_step, patch.wants, patch.notes, patch.display_name);
  if (err) redirect(back(fd, { err }));
  try {
    await updateLead(ws, id, patch);
  } catch (e) {
    redirect(back(fd, { err: (e as Error).message }));
  }
  revalidatePath("/leads");
  redirect(back(fd));
}

/** «В лиды» на странице комментариев: человек спросил без кодовой фразы, но это заявка. */
export async function leadFromCommentAction(fd: FormData) {
  const ws = await defaultWorkspaceId();
  const c = await one<any>(
    `select c.id, c.account_id, c.username, c.text, c.media_permalink from ig_comments c join social_accounts a on a.id=c.account_id
      where c.id=$1 and a.workspace_id=$2`,
    [String(fd.get("id") ?? ""), ws]
  );
  if (!c?.username) return;
  await upsertLead(ws, {
    account_id: c.account_id,
    username: c.username,
    source: "comment",
    media_permalink: c.media_permalink,
    wants: personalError(c.text) ? null : String(c.text).slice(0, 300),
    comment_id: c.id,
    stage: "contact",
    next_step: "Ответить на комментарий и позвать в директ",
    due_on: await brandToday(ws),
  });
  revalidatePath("/comments");
  revalidatePath("/leads");
}

/** «В лиды» на странице сообщений — для диалогов, начатых до появления раздела. */
export async function leadFromConversationAction(fd: FormData) {
  const ws = await defaultWorkspaceId();
  const c = await one<any>(
    `select c.id, c.account_id, c.participant_username from ig_conversations c join social_accounts a on a.id=c.account_id
      where c.id=$1 and a.workspace_id=$2`,
    [String(fd.get("id") ?? ""), ws]
  );
  if (!c) return;
  const first = await one<{ text: string }>(
    "select text from ig_messages where conversation_id=$1 and direction='in' and text<>'' order by sent_at limit 1",
    [c.id]
  );
  const out = await one("select 1 from ig_messages where conversation_id=$1 and direction='out' limit 1", [c.id]);
  await upsertLead(ws, {
    account_id: c.account_id,
    username: c.participant_username,
    display_name: c.participant_username ? null : "Собеседник в директе",
    source: "dm",
    wants: first?.text && !personalError(first.text) ? first.text.slice(0, 300) : null,
    conversation_id: c.id,
    stage: out ? "dialog" : "contact",
    next_step: "Ответить в директе",
    due_on: await brandToday(ws),
  });
  revalidatePath("/messages");
  revalidatePath("/leads");
}
