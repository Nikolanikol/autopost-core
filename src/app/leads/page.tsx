import Link from "next/link";
import { defaultWorkspaceId } from "@/lib/db";
import {
  ACTIVE_STAGES, CHANNELS, countLeads, FILTERS, listLeads, PLATFORMS, PRODUCTS, SEGMENTS, SOURCES, STAGES,
  type LeadFilter, type ListedLead, type Stage,
} from "@/lib/leads";
import { replyWindow } from "@/lib/messages";
import { workspaceTz } from "@/lib/slots";
import { fmtIn } from "@/lib/tz";
import { PAGE_SIZE, Pager, pageFrom } from "../Pager";
import { createLeadAction, updateLeadAction } from "./actions";
import { Area, Button, Dropdown, Input } from "@/components/ui";

export const dynamic = "force-dynamic";

const STAGE_CLS: Record<Stage, string> = {
  contact: "s-processing",
  dialog: "s-processing",
  calc: "s-processing",
  contract: "s-processing",
  paid: "s-published",
  silent: "s-canceled",
  lost: "s-canceled",
  not_lead: "s-canceled",
};
const FUNNEL: Stage[] = ["contact", "dialog", "calc", "contract", "paid"];
const opts = (m: Record<string, string>, empty?: string) => [
  ...(empty ? [{ value: "", label: empty }] : []),
  ...Object.entries(m).map(([value, label]) => ({ value, label })),
];
const rub = (n: number | null) => (n == null ? "" : new Intl.NumberFormat("ru-RU").format(n) + " ₽");
const ruDate = (d: string) => d.split("-").reverse().join(".");

function profileUrl(l: ListedLead) {
  if (!l.username) return null;
  if (l.channel === "instagram") return `https://www.instagram.com/${encodeURIComponent(l.username)}/`;
  if (l.channel === "telegram") return `https://t.me/${encodeURIComponent(l.username)}`;
  return null;
}

export default async function LeadsPage({ searchParams }: { searchParams: Promise<{ t?: string; p?: string; q?: string; ok?: string; err?: string }> }) {
  const sp = await searchParams;
  const ws = await defaultWorkspaceId();
  const tz = await workspaceTz(ws);
  const search = sp.q?.trim() ?? "";
  const tab: LeadFilter = sp.t && sp.t in FILTERS ? (sp.t as LeadFilter) : "active";
  const href = (o: Record<string, string>) => `/leads?${new URLSearchParams({ t: tab, ...(search ? { q: search } : {}), ...o })}`;

  const counts = await countLeads(ws);
  // С поиском показываем все найденные на одной странице (до 100), без вкладок.
  const total = search ? 0 : counts.tabs[tab];
  const pg = pageFrom(sp.p, total);
  const rows = search ? await listLeads(ws, "all", 100, 0, search) : await listLeads(ws, tab, PAGE_SIZE, pg.offset);
  const current = href({ ...(pg.page > 1 ? { p: String(pg.page) } : {}) });

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Лиды</h1>
        <form action="/leads" className="row" style={{ gap: 8 }}>
          <input type="hidden" name="t" value={tab} />
          <Input name="q" defaultValue={search} placeholder="Ник, имя, что хочет" style={{ width: 220 }} />
          <Button className="ghost small" style={{ padding: "4px 12px" }}>Найти</Button>
          {search && <Link href={`/leads?t=${tab}`} className="small">сбросить</Link>}
        </form>
      </div>

      <div className="card small" style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        {FUNNEL.map((s, i) => (
          <span key={s} className="row" style={{ gap: 8 }}>
            {i > 0 && <span className="muted">→</span>}
            <span>
              {STAGES[s]} <b>{counts.stages[s]}</b>
            </span>
          </span>
        ))}
        <span className="muted" style={{ marginLeft: 12 }}>
          Молчат {counts.stages.silent} · Отказ {counts.stages.lost}
        </span>
        {counts.tabs.overdue > 0 && (
          <Link href="/leads?t=overdue" className="chip s-failed" style={{ marginLeft: "auto" }}>
            просрочено: {counts.tabs.overdue}
          </Link>
        )}
      </div>

      {sp.ok === "created" && <div className="alert ok">Лид добавлен.</div>}
      {sp.ok === "merged" && <div className="alert ok">Такой человек уже был: дополнили его карточку.</div>}
      {sp.err && <div className="alert bad">{sp.err}</div>}

      <div className="row" style={{ margin: "12px 0", gap: 8 }}>
        {search ? (
          <span className="muted small">Найдено: {rows.length}{rows.length === 100 ? " (показаны первые 100)" : ""}</span>
        ) : (
          (Object.keys(FILTERS) as LeadFilter[]).map((k) => (
            <Link key={k} href={`/leads?t=${k}`} className={`pill ${k === tab ? "on" : ""}`}>
              {FILTERS[k].label} {counts.tabs[k] ? `· ${counts.tabs[k]}` : ""}
            </Link>
          ))
        )}
        <span style={{ flex: 1 }} />
        <details>
          <summary className="pill" style={{ listStyle: "none" }}>+ Добавить лида</summary>
          <form action={createLeadAction} className="card" style={{ marginTop: 8, minWidth: 320, maxWidth: 520 }}>
            <input type="hidden" name="return" value={current} />
            <div className="row" style={{ gap: 8 }}>
              <Input name="username" placeholder="ник без @" style={{ flex: 1 }} />
              <div style={{ width: 150 }}>
                <Dropdown name="channel" options={opts(CHANNELS)} defaultValue="instagram" ariaLabel="Где общаемся" />
              </div>
            </div>
            <Input name="display_name" placeholder="или имя / описание, если ника нет" style={{ marginTop: 8 }} />
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <div style={{ flex: 1 }}>
                <Dropdown name="platform" options={opts(PLATFORMS)} defaultValue="instagram" ariaLabel="Откуда пришёл" />
              </div>
              <div style={{ flex: 1 }}>
                <Dropdown name="segment" options={opts(SEGMENTS, "Сегмент —")} defaultValue="" ariaLabel="Сегмент" />
              </div>
            </div>
            <Area name="wants" placeholder="Что хочет (без телефона и паспортных данных)" style={{ minHeight: 56, marginTop: 8 }} />
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <Input name="next_step" placeholder="Следующий шаг" style={{ flex: 1 }} />
              <Input name="due_on" type="date" style={{ width: 160 }} />
            </div>
            <Button style={{ marginTop: 10 }}>Добавить</Button>
          </form>
        </details>
      </div>

      {rows.length === 0 && (
        <div className="card muted">
          {search
            ? "Никого не нашли."
            : tab === "active"
              ? "Лидов в работе нет. Они появляются сами: кодовая фраза в комментарии, новое сообщение в директ, заявка из бота. Можно добавить и вручную."
              : "Пока пусто."}
        </div>
      )}

      {rows.map((l) => {
        const url = profileUrl(l);
        const name = l.username ? (l.channel === "site" || l.channel === "other" ? l.username : "@" + l.username) : l.display_name ?? "без имени";
        const overdue = Boolean(l.due_on && ACTIVE_STAGES.includes(l.stage) && l.due_on < counts.today);
        const dueToday = l.due_on === counts.today && ACTIVE_STAGES.includes(l.stage);
        const w = l.conversation_id ? replyWindow(l.last_incoming_at) : null;
        return (
          <div key={l.id} className="card">
            <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
              <div>
                {url ? (
                  <a href={url} target="_blank" rel="noreferrer"><b>{name}</b></a>
                ) : (
                  <b>{name}</b>
                )}
                {l.username && l.display_name && <span className="muted"> · {l.display_name}</span>}
                <span className="muted small">
                  {" "}· {CHANNELS[l.channel]}
                  {l.platform !== l.channel ? `, пришёл из ${PLATFORMS[l.platform]}` : ""} · {fmtIn(l.created_at, tz)}
                </span>
              </div>
              <span className={`chip ${STAGE_CLS[l.stage]}`}>{STAGES[l.stage]}</span>
            </div>

            <div className="small" style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 6 }}>
              <span className="chip">
                {SOURCES[l.source]}
                {l.code_phrase ? ` «${l.code_phrase}»` : ""}
                {l.source_label ? ` · ${l.source_label}` : ""}
              </span>
              {l.segment && <span className="chip">{SEGMENTS[l.segment]}</span>}
              {l.product && <span className="chip">{PRODUCTS[l.product]}</span>}
              {l.deal_amount != null && <span className="chip">сделка {rub(l.deal_amount)}</span>}
              {l.revenue != null && <span className="chip s-published">доход {rub(l.revenue)}</span>}
              {l.media_permalink && (
                <a href={l.media_permalink} target="_blank" rel="noreferrer" className="chip">ролик ↗</a>
              )}
              {l.conversation_id && (
                <Link href={`/messages?${new URLSearchParams({ ...(l.account_id ? { account: l.account_id } : {}), t: "all" })}`} className="chip">
                  директ{l.conversation_status === "new" ? " · ждёт ответа" : ""}
                  {w ? (w.open ? ` · окно ${w.hoursLeft} ч` : " · окно закрыто") : ""}
                </Link>
              )}
            </div>

            {(l.wants || l.comment_text) && (
              <p style={{ margin: "8px 0", whiteSpace: "pre-wrap" }}>{l.wants ?? l.comment_text}</p>
            )}
            {l.notes && <div className="muted small" style={{ whiteSpace: "pre-wrap" }}>Заметки: {l.notes}</div>}

            <form action={updateLeadAction} style={{ marginTop: 10 }}>
              <input type="hidden" name="id" value={l.id} />
              <input type="hidden" name="return" value={current} />
              <div className="row" style={{ gap: 8 }}>
                <div style={{ width: 150 }}>
                  <Dropdown name="stage" options={opts(STAGES)} defaultValue={l.stage} ariaLabel="Этап" />
                </div>
                <Input name="next_step" defaultValue={l.next_step ?? ""} placeholder="Следующий шаг" style={{ flex: 1, minWidth: 200 }} />
                <Input name="due_on" type="date" defaultValue={l.due_on ?? ""} style={{ width: 160 }} aria-label="Срок" />
                <Button className="small">Сохранить</Button>
              </div>
              {l.due_on && ACTIVE_STAGES.includes(l.stage) && (
                <div className={overdue ? "err" : "muted small"} style={{ marginTop: 4 }}>
                  {overdue ? `Срок прошёл: ${ruDate(l.due_on)}` : dueToday ? "Срок — сегодня" : `Срок: ${ruDate(l.due_on)}`}
                </div>
              )}
            </form>

            <details style={{ marginTop: 6 }}>
              <summary className="muted small" style={{ cursor: "pointer" }}>Ещё поля: сегмент, продукт, суммы, заметки</summary>
              <form action={updateLeadAction} style={{ marginTop: 8 }}>
                <input type="hidden" name="id" value={l.id} />
                <input type="hidden" name="return" value={current} />
                <div className="row" style={{ gap: 8 }}>
                  <div style={{ flex: 1, minWidth: 180 }}>
                    <Dropdown name="segment" options={opts(SEGMENTS, "Сегмент —")} defaultValue={l.segment ?? ""} ariaLabel="Сегмент" />
                  </div>
                  <div style={{ flex: 1, minWidth: 180 }}>
                    <Dropdown name="product" options={opts(PRODUCTS, "Продукт —")} defaultValue={l.product ?? ""} ariaLabel="Продукт" />
                  </div>
                </div>
                <div className="row" style={{ gap: 8, marginTop: 8 }}>
                  <Input name="deal_amount" inputMode="decimal" defaultValue={l.deal_amount ?? ""} placeholder="Сумма сделки, ₽" style={{ flex: 1 }} />
                  <Input name="revenue" inputMode="decimal" defaultValue={l.revenue ?? ""} placeholder="Доход AXIS, ₽" style={{ flex: 1 }} />
                </div>
                <div className="row" style={{ gap: 8, marginTop: 8 }}>
                  <Input name="username" defaultValue={l.username ?? ""} placeholder="ник без @" style={{ flex: 1 }} />
                  <Input name="display_name" defaultValue={l.display_name ?? ""} placeholder="имя / описание" style={{ flex: 1 }} />
                </div>
                <Area name="wants" defaultValue={l.wants ?? ""} placeholder="Что хочет" style={{ minHeight: 48, marginTop: 8 }} />
                <Area name="notes" defaultValue={l.notes ?? ""} placeholder="Заметки (без телефонов и паспортных данных)" style={{ minHeight: 48, marginTop: 8 }} />
                <Button className="ghost small" style={{ marginTop: 8 }}>Сохранить</Button>
              </form>
            </details>
          </div>
        );
      })}
      {!search && <Pager page={pg.page} pages={pg.pages} total={total} href={(n) => href({ p: String(n) })} />}
    </>
  );
}
