"use client";

import { useActionState } from "react";
import { Button, Input } from "@/components/ui";
import { saveBufferConnectionAction, type FormState } from "../actions";

export function BufferConnectionForm({ hasKey }: { hasKey: boolean }) {
  const [state, action, pending] = useActionState<FormState, FormData>(saveBufferConnectionAction, null);
  return (
    <form action={action} className="card">
      <p className="muted small" style={{ marginTop: 0 }}>
        API key хранится зашифрованным в базе проекта и используется сервером. Он нужен, чтобы читать каналы и очередь Buffer.
      </p>
      <label htmlFor="buffer_api_key">Buffer API key</label>
      <Input
        id="buffer_api_key"
        name="api_key"
        type="password"
        autoComplete="off"
        placeholder={hasKey ? "сохранён — вставьте новый только для замены" : "Вставьте ключ из Buffer → Settings → API"}
      />
      <div className="row" style={{ marginTop: 12, gap: 8 }}>
        <Button disabled={pending}>{pending ? "Проверяю…" : hasKey ? "Заменить и проверить" : "Подключить Buffer"}</Button>
        {hasKey && <Button name="disconnect" value="1" className="danger" disabled={pending}>Отключить</Button>}
      </div>
      {state && (
        <div className={`alert ${state.error ? "bad" : "ok"}`} style={{ marginTop: 12 }}>
          {state.error ?? state.ok}
          {state.issues?.length ? <ul>{state.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul> : null}
        </div>
      )}
    </form>
  );
}
