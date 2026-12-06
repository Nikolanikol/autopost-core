import Link from "next/link";
import { COMMENT_PLATFORMS, countComments, listComments, type CommentFilter } from "@/lib/comments";
import { defaultWorkspaceId, q } from "@/lib/db";
import { leadsByUsername, STAGES } from "@/lib/leads";
import { workspaceTz } from "@/lib/slots";
import { fmtIn } from "@/lib/tz";
import { PAGE_SIZE, Pager, pageFrom } from "../Pager";
import { hideCommentAction, ignoreCommentAction, replyCommentAction, syncCommentsAction, unhideCommentAction } from "./actions";
import { leadFromCommentAction } from "../leads/actions";
import { Area, Button, Check } from "@/components/ui";

export const dynamic = "force-dynamic";

const STATUS: Record<string, { label: string; cls: string }> = {
  new: { label: "новый", cls: "s-processing" },
  replied: { label: "отвечено", cls: "s-published" },
  hidden: { label: "скрыт", cls: "s-canceled" },
  ignored: { label: "пропущен", cls: "s-canceled" },
  failed: { label: "ошибка", cls: "s-failed" },
};
const TABS: Record<CommentFilter, { label: string }> = {
  new: { label: "Новые" },
  done: { label: "Обработанные" },
  all: { label: "Все" },
  ignored: { label: "Пропущенные" },
};
const ACTION_LABEL: Record<string, string> = { reply: "ответ", reply_dm: "ответ + личное сообщение", dm: "личное сообщение", hide: "скрыть" };

export default async function CommentsPage({ searchParams }: { searchParams: Promise<{ account?: string; t?: string; p?: string }> }) {
  const sp = await searchParams;
  const ws = await defaultWorkspaceId();
  const tz = await workspaceTz(ws);
  const accounts = await q<{ id: string; username: string | null; status: string; platform: string }>(
    "select id, username, status, platform from social_accounts where workspace_id=$1 and platform = any($2::text[]) order by platform, username",
    [ws, COMMENT_PLATFORMS]
  );
  if (accounts.length === 0)
    return (
      <>
        <h1>Комментарии</h1>
        <div className="card muted">Нет аккаунтов Instagram или YouTube.</div>
      </>
    );
  const acc = accounts.find((a) => a.id === sp.account) ?? accounts.find((a) => a.status === "active") ?? accounts[0];
  // YouTube: только опрос (вебхуков нет), личных сообщений нет, «скрыть» = на проверку, лидов из комментариев не заводим.
  const yt = acc.platform === "youtube";
  const tab: CommentFilter = sp.t && sp.t in TABS ? (sp.t as CommentFilter) : "new";
  const href = (o: Record<string, string>) => `/comments?${new URLSearchParams({ account: acc.id, t: tab, ...o })}`;

  // Вместе с комментариями — ответы в ветках, где человек продолжает разговор после нашего ответа.
  const tabCount = await countComments(acc.id);
  const totalRows = tabCount[tab];
  const pg = pageFrom(sp.p, totalRows);
  const rows = await listComments(acc.id, tab, PAGE_SIZE, pg.offset);
  const leadMap = await leadsByUsername(ws, rows.map((c) => c.username));

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Комментарии</h1>
        <div className="row" style={{ gap: 8 }}>
          <Link href="/comments/rules" className="pill">Правила автоответа</Link>
          <form action={syncCommentsAction}>
            <input type="hidden" name="account_id" value={acc.id} />
            <Button className="ghost small" style={{ padding: "4px 12px" }} title={yt ? "Подтянуть свежие комментарии с YouTube" : "Подтянуть комментарии, которые не дошли вебхуком"}>Обновить</Button>
          </form>
        </div>
      </div>

      <div className="row" style={{ margin: "12px 0", gap: 8 }}>
        {accounts.map((a) => (
          <Link key={a.id} href={`/comments?${new URLSearchParams({ account: a.id, t: tab })}`} className={`pill ${a.id === acc.id ? "on" : ""}`}>
            @{a.username}{a.platform === "youtube" ? " · YouTube" : ""}
          </Link>
        ))}
        <span style={{ flex: 1 }} />
        {Object.entries(TABS).map(([k, v]) => (
          <Link key={k} href={href({ t: k })} className={`pill ${k === tab ? "on" : ""}`}>
            {v.label} {tabCount[k as CommentFilter] ? `· ${tabCount[k as CommentFilter]}` : ""}
          </Link>
        ))}
      </div>

      {rows.length === 0 && (
        <div className="card muted">
          {tab === "new"
            ? yt
              ? "Новых комментариев нет. YouTube проверяется раз в 15 минут, «Обновить» подтягивает сразу."
              : "Новых комментариев нет. Они появляются сразу по вебхуку, а «Обновить» подтягивает пропущенные."
            : "Пока пусто."}
        </div>
      )}

      {rows.map((c) => {
        const lead = c.username ? leadMap.get(c.username.toLowerCase()) : undefined;
        const st = STATUS[c.status] ?? { label: c.status, cls: "" };
        const open = c.status === "new" || c.status === "failed";
        // Пропущенный можно передумать и всё-таки ответить — та же форма, без кнопки «Пропустить».
        const skipped = c.status === "ignored" && !c.hidden;
        return (
          <div key={c.id} className="card">
            <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
              <div>
                <b>@{c.username ?? "?"}</b>
                <span className="muted small"> · {c.commented_at ? fmtIn(c.commented_at, tz) : ""}</span>
                {c.media_permalink && (
                  <a href={c.media_permalink} target="_blank" rel="noreferrer" className="small"> · к публикации ↗</a>
                )}
              </div>
              <span className="row" style={{ gap: 6 }}>
                {lead ? (
                  <Link href={`/leads?${new URLSearchParams({ q: c.username ?? "", t: "all" })}`} className="chip" title="Этот человек уже в лидах">
                    лид · {STAGES[lead.stage]}
                  </Link>
                ) : c.username && !c.hidden && !yt ? (
                  <form action={leadFromCommentAction}>
                    <input type="hidden" name="id" value={c.id} />
                    <button className="chip" style={{ border: 0, cursor: "pointer", font: "inherit", fontSize: 12 }} title="Это заявка: завести лида">
                      + в лиды
                    </button>
                  </form>
                ) : null}
                <span className={`chip ${st.cls}`}>{st.label}{c.hidden && c.status !== "hidden" ? (yt ? " · на проверке" : " · скрыт") : ""}</span>
              </span>
            </div>
            {c.parent_id && (
              <div className="small" style={{ marginTop: 8, paddingLeft: 10, borderLeft: "3px solid var(--line)" }}>
                <div className="muted">
                  Ответ в ветке{c.parent_username ? ` под комментарием @${c.parent_username}` : ""}
                  {c.parent_text ? <>: «{c.parent_text}»</> : null}
                </div>
                {c.our_reply_text && (
                  <div>
                    <span className="muted">Наш ответ в ветке{c.our_reply_at ? ` (${fmtIn(c.our_reply_at, tz)})` : ""}:</span> {c.our_reply_text}
                  </div>
                )}
              </div>
            )}
            <p style={{ margin: "8px 0", whiteSpace: "pre-wrap" }}>{c.text}</p>

            {c.rule_name && (
              <div className="muted small">
                Правило «{c.rule_name}» ({ACTION_LABEL[c.rule_action ?? ""] ?? c.rule_action}
                {c.rule_auto ? ", авто" : ", ждёт вашего подтверждения"})
              </div>
            )}
            {c.last_error && <div className="err">{c.last_error}</div>}

            {c.reply_text && (
              <div className="small" style={{ marginTop: 8, paddingLeft: 10, borderLeft: "3px solid var(--accent)" }}>
                <span className="muted">Наш ответ{c.auto_acted ? " (авто)" : ""}:</span> {c.reply_text}
                {c.dm_sent_at && <div className="muted">+ личное сообщение отправлено</div>}
              </div>
            )}
            {!c.reply_text && c.dm_sent_at && <div className="small muted" style={{ marginTop: 8 }}>Личное сообщение отправлено</div>}

            {open || skipped ? (
              <form action={replyCommentAction} style={{ marginTop: 10 }}>
                <input type="hidden" name="id" value={c.id} />
                <Area
                  name="reply"
                  defaultValue={c.suggested_reply ?? ""}
                  placeholder={c.parent_id ? `Ответ в ветку — @${c.username ?? "автор"} подставится в начале сам` : "Ответ в комментариях"}
                  style={{ minHeight: 64 }}
                />
                {!yt && (
                  <>
                    <Check name="with_dm" defaultChecked={Boolean(c.suggested_dm)}>ещё отправить личное сообщение (одно, в течение 7 дней)</Check>
                    <Area name="dm" defaultValue={c.suggested_dm ?? ""} placeholder="Текст личного сообщения" style={{ minHeight: 56 }} />
                  </>
                )}
                {yt && c.hidden && (
                  <div className="muted small">Комментарий на проверке: зрители его не видят. «Опубликовать» покажет его на YouTube.</div>
                )}
                <div className="row" style={{ gap: 8, marginTop: 8 }}>
                  <Button>Отправить</Button>
                  {c.hidden ? (
                    <Button className="ghost" formAction={unhideCommentAction}>{yt ? "Опубликовать" : "Показать снова"}</Button>
                  ) : (
                    <Button className="ghost" formAction={hideCommentAction} title={yt ? "Отправить на проверку: зрители не увидят, вернуть можно" : undefined}>
                      Скрыть
                    </Button>
                  )}
                  {open && <Button className="ghost" formAction={ignoreCommentAction}>Пропустить</Button>}
                </div>
              </form>
            ) : c.hidden ? (
              <form action={unhideCommentAction} style={{ marginTop: 8 }}>
                <input type="hidden" name="id" value={c.id} />
                <Button className="ghost small" style={{ padding: "4px 10px" }}>{yt ? "Опубликовать" : "Показать снова"}</Button>
              </form>
            ) : null}
          </div>
        );
      })}
      <Pager page={pg.page} pages={pg.pages} total={totalRows} href={(n) => href({ p: String(n) })} />
    </>
  );
}
