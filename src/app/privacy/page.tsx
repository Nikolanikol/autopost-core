// Политика конфиденциальности — открытая страница без входа (её адрес указан в приложении Meta «autopost-dev»).
// Без публичной политики Meta не даёт перевести приложение в рабочий режим, а без рабочего режима
// не присылает вебхуки о сообщениях клиентов. Текст согласован с Колей; менять — тоже через него.
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Политика конфиденциальности · Privacy Policy" };

const CONTACT = "@avto_korea_nikolai";
const CONTACT_URL = "https://t.me/avto_korea_nikolai";

export default function PrivacyPage() {
  return (
    <article style={{ maxWidth: 720, margin: "40px auto 64px", lineHeight: 1.55 }}>
      <p className="muted small">
        <a href="#en">English version ↓</a>
      </p>

      <h1>Политика конфиденциальности</h1>
      <p className="muted small">Обновлено 4 декабря 2026 г.</p>
      <p>
        Эта страница — о внутреннем инструменте Autopost Core. Им компания Axis group (AXIS Korean Car, Южная Корея)
        ведёт свои аккаунты Instagram, например @axiskoreancar. Инструмент не предназначен для других компаний и людей:
        доступ к нему есть только у наших сотрудников.
      </p>

      <h2>1. Какие данные мы получаем</h2>
      <p>Через официальный API Instagram (Meta) и только по нашим аккаунтам:</p>
      <ul>
        <li>сообщения, которые вы пишете нам в Direct, и вложения к ним (фото, видео, голосовые);</li>
        <li>комментарии и упоминания под нашими публикациями;</li>
        <li>имя профиля и номер (id), который Instagram присваивает вам в переписке с нашим аккаунтом.</li>
      </ul>
      <p>Мы не получаем ваш пароль, ваши подписки, переписку с другими людьми и данные ваших других аккаунтов.</p>

      <h2>2. Зачем</h2>
      <ul>
        <li>ответить на ваш вопрос в Direct или под публикацией;</li>
        <li>
          чтобы менеджер увидел сообщение сразу: копия переписки уходит в закрытую рабочую группу Telegram, оттуда
          менеджер вам и отвечает;
        </li>
        <li>вести учёт обращений: кто обратился и на каком этапе заказ.</li>
      </ul>
      <p>Мы не продаём данные, не используем их для рекламы и не пишем первыми тем, кто нам не писал.</p>

      <h2>3. Кому передаём</h2>
      <p>
        Только сервисам, без которых инструмент не работает: серверу, на котором он размещён; Telegram (рабочая группа
        менеджеров); ИИ-ассистенту, который помогает менеджеру подготовить ответ. Всё — только для ответа вам.
      </p>

      <h2>4. Хранение</h2>
      <p>
        Переписка и комментарии хранятся в базе на нашем сервере, пока нужны для работы с вашим обращением. Файлы,
        которые менеджер отправляет вам из Telegram, лежат на сервере не дольше часа. Паспортные данные и номера
        документов в учёт обращений не записываем.
      </p>

      <h2>5. Как удалить ваши данные</h2>
      <p>
        Напишите нам в Telegram <a href={CONTACT_URL}>{CONTACT}</a> или в Direct аккаунта, с которым переписывались:
        «удалите мои данные». В течение 30 дней удалим переписку, комментарии и запись об обращении и сообщим, когда
        готово.
      </p>

      <h2>6. Контакты</h2>
      <p>
        Axis group, Южная Корея. Telegram: <a href={CONTACT_URL}>{CONTACT}</a>.
      </p>

      <hr style={{ margin: "48px 0 32px", border: 0, borderTop: "1px solid var(--line)" }} />

      <section id="en" lang="en">
        <h1>Privacy Policy</h1>
        <p className="muted small">Last updated December 4, 2026</p>
        <p>
          This page covers Autopost Core, an internal tool that Axis group (AXIS Korean Car, South Korea) uses to manage its
          own Instagram accounts, such as @axiskoreancar. The tool is not offered to other businesses or people: only our
          staff can access it.
        </p>

        <h2>1. What data we receive</h2>
        <p>Through the official Instagram API (Meta), and only for our own accounts:</p>
        <ul>
          <li>messages you send us in Instagram Direct, and their attachments (photos, videos, voice messages);</li>
          <li>comments and mentions on our posts;</li>
          <li>your username and the ID Instagram assigns to you in the conversation with our account.</li>
        </ul>
        <p>We do not receive your password, who you follow, your conversations with other people, or your other accounts.</p>

        <h2>2. Why</h2>
        <ul>
          <li>to answer your question in Direct or under a post;</li>
          <li>
            so a manager sees your message right away: a copy of the conversation goes to our private work group in
            Telegram, and the manager replies to you from there;
          </li>
          <li>to keep track of inquiries: who contacted us and the status of the order.</li>
        </ul>
        <p>We do not sell your data, do not use it for advertising, and do not message people who have not written to us.</p>

        <h2>3. Who we share it with</h2>
        <p>
          Only services the tool cannot work without: the server that hosts it; Telegram (our managers&apos; work group);
          an AI assistant that helps the manager draft a reply. All of it is used only to answer you.
        </p>

        <h2>4. Storage</h2>
        <p>
          Conversations and comments are stored in a database on our server for as long as we need them to handle your
          inquiry. Files a manager sends you from Telegram stay on the server for no more than one hour. We do not record
          passport data or document numbers.
        </p>

        <h2>5. How to delete your data</h2>
        <p>
          Write to us on Telegram <a href={CONTACT_URL}>{CONTACT}</a> or in Direct to the account you talked to: &quot;delete
          my data&quot;. Within 30 days we will delete your conversations, comments and inquiry record and let you know when
          it is done.
        </p>

        <h2>6. Contact</h2>
        <p>
          Axis group, South Korea. Telegram: <a href={CONTACT_URL}>{CONTACT}</a>.
        </p>
      </section>
    </article>
  );
}
