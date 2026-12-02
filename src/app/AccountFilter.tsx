import Link from "next/link";
import { q } from "@/lib/db";
import { PlatformIcon, platformName } from "@/components/PlatformIcon";

/** Переключатель «Все аккаунты / @аккаунт» для очереди и календаря. Не показывается, если аккаунт один. */
export async function AccountFilter({
  workspaceId,
  base,
  active,
  params = {},
  extra = [],
}: {
  workspaceId: string;
  base: string;
  active?: string | null;
  params?: Record<string, string>;
  extra?: { id: string; label: string; platform?: string; title?: string }[];
}) {
  const accounts = await q<{ id: string; username: string | null; platform: string }>(
    "select id, username, platform from social_accounts where workspace_id=$1 order by username",
    [workspaceId]
  );
  if (accounts.length + extra.length < 2) return null;
  const href = (id?: string) => {
    const p = new URLSearchParams({ ...params, ...(id ? { account: id } : {}) });
    const qs = p.toString();
    return qs ? `${base}?${qs}` : base;
  };
  return (
    <div className="row" style={{ gap: 8, margin: "4px 0 12px" }}>
      <Link href={href()} className={`pill ${!active ? "on" : ""}`}>Все аккаунты</Link>
      {accounts.map((a) => (
        <Link key={a.id} href={href(a.id)} className={`pill ${active === a.id ? "on" : ""}`} title={`${platformName(a.platform)} · @${a.username}`}>
          <PlatformIcon platform={a.platform} /> @{a.username}
        </Link>
      ))}
      {extra.map((a) => (
        <Link key={a.id} href={href(a.id)} className={`pill ${active === a.id ? "on" : ""}`} title={a.title ?? a.label}>
          {a.platform && <PlatformIcon platform={a.platform} />} {a.label}
        </Link>
      ))}
    </div>
  );
}
