// Ответы в ветках комментариев Instagram: чистые правила без базы (их проверяет comments.test.ts).
/* Instagram не даёт ответить на ответ: всё пишется в ветку комментария верхнего уровня (POST /{родитель}/replies).
   Ответ в ветке ждёт нас, если до него мы уже писали в этой ветке (человек продолжает разговор с нами)
   и после него не было нашего ответа, отправленного мимо сервиса (с телефона, напрямую через API).
   Ответ через сервис «адресный»: он закрывает только тот комментарий, на который отвечали, — иначе ответ на
   первое из двух уточнений одного человека спрятал бы второе. */

/** Наше сообщение в ветке: когда и адресное ли (отправлено через сервис на конкретный комментарий). */
export type OurThreadReply = { at: Date; targeted: boolean };

/** После момента `at` мы ответили в ветке мимо сервиса — считаем, что этим ответили и на то, что было раньше. */
export const answeredAfter = (at: Date, ours: OurThreadReply[]) => ours.some((o) => !o.targeted && o.at > at);

/** Ответ в ветке, написанный в момент `at`, ждёт нашего ответа. */
export const threadAwaits = (at: Date, ours: OurThreadReply[]) => ours.some((o) => o.at < at) && !answeredAfter(at, ours);

/** Ответ в ветку с упоминанием автора в начале (если его там ещё нет). */
export function withMention(text: string, username: string | null | undefined) {
  const t = text.trim();
  if (!username) return t;
  const tag = "@" + username;
  const has = t.toLowerCase().startsWith(tag.toLowerCase()) && !/[\w.]/.test(t.charAt(tag.length));
  return has ? t : `${tag} ${t}`;
}
