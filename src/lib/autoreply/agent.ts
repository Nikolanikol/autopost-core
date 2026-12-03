// Агент ответа клиенту: Claude API + инструмент расчёта цены. Возвращает решение, ничего не отправляет.
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "./prompt";
import { calcTurnkey, currentRates, type CalcResult } from "./calc";

export type Decision = {
  action: "reply" | "handoff" | "skip";
  text: string;
  reason: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  prices: number[]; // суммы из calc_price: по ним проверяем цены в тексте
};

const MODEL = () => process.env.AUTOREPLY_MODEL || "claude-opus-5-5";
const MAX_TURNS = 5;

let client: Anthropic | null = null;
const api = () => (client ??= new Anthropic());

const TOOLS: Anthropic.Tool[] = [
  {
    name: "calc_price",
    description:
      "Цена авто из Кореи под ключ до Владивостока в рублях (авто, пакет расходов в Корее с фрахтом, валютный коэффициент, пошлина, таможенный сбор, утильсбор, брокер). Возвращает ошибку, если цену называть нельзя.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        price_krw: { type: "number", description: "Цена авто в Корее, воны" },
        cc: { type: "integer", description: "Объём двигателя, см³" },
        hp: { type: "integer", description: "Мощность, л.с." },
        reg_year: { type: "integer", description: "Год первой регистрации" },
        reg_month: { type: "integer", description: "Месяц первой регистрации, 1-12" },
      },
      required: ["price_krw", "cc", "hp", "reg_year", "reg_month"],
      additionalProperties: false,
    },
  },
];

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["reply", "handoff", "skip"] },
    text: { type: "string" },
    reason: { type: "string" },
  },
  required: ["action", "text", "reason"],
  additionalProperties: false,
} as const;

export type TranscriptLine = { who: "client" | "us"; at: string; text: string };

function transcript(lines: TranscriptLine[]) {
  return lines.map((l) => `[${l.at}] ${l.who === "client" ? "КЛИЕНТ" : "МЫ"}: ${l.text}`).join("\n");
}

export type DecideOpts = { username: string; lines: TranscriptLine[]; hoursLeft: number; weRepliedBefore: boolean };

/** Описание ситуации для модели: время, окно ответа и переписка. Общее для обоих бэкендов (API и Claude Code). */
export function buildContext(opts: DecideOpts): string {
  const rates = currentRates();
  const now = new Date();
  return (
    `Сейчас: ${now.toLocaleString("ru-RU", { timeZone: "Asia/Seoul" })} по Сеулу, ${now.toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })} по Москве. ` +
    `Курсы для расчёта на ${rates.date} (подставляет система). Окно ответа открыто ещё ${opts.hoursLeft} ч. ` +
    `Мы уже отвечали этому клиенту: ${opts.weRepliedBefore ? "да" : "нет"}.\n\nКлиент @${opts.username}. Переписка (от старых к новым):\n${transcript(opts.lines)}\n\n` +
    "Реши, что делать с последним сообщением клиента."
  );
}

export async function decide(opts: DecideOpts): Promise<Decision> {
  const ctx = buildContext(opts);

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: ctx }];
  const prices: number[] = [];
  let inT = 0;
  let outT = 0;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await api().messages.create({
      model: MODEL(),
      max_tokens: 4000,
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: TOOLS,
      output_config: { effort: (process.env.AUTOREPLY_EFFORT as any) || "medium", format: { type: "json_schema", schema: OUTPUT_SCHEMA as any } },
      messages,
    });
    inT += res.usage.input_tokens;
    outT += res.usage.output_tokens;
    const base = { model: res.model, inputTokens: inT, outputTokens: outT, prices };

    if (res.stop_reason === "refusal") return { ...base, action: "handoff", text: "", reason: "Модель отказалась отвечать (refusal), нужен человек" };
    if (res.stop_reason === "max_tokens") return { ...base, action: "handoff", text: "", reason: "Ответ модели оборван по max_tokens" };

    if (res.stop_reason === "tool_use") {
      messages.push({ role: "assistant", content: res.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const b of res.content) {
        if (b.type !== "tool_use") continue;
        let out: CalcResult;
        try {
          out = calcTurnkey(b.input as any);
        } catch (e) {
          out = { ok: false, error: (e as Error).message };
        }
        if (out.ok) prices.push(out.total_rub, out.rounded_rub);
        results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(out), is_error: !out.ok });
      }
      messages.push({ role: "user", content: results });
      continue;
    }

    const textBlock = res.content.find((b): b is Anthropic.TextBlock => b.type === "text");
    try {
      const j = JSON.parse(textBlock?.text ?? "");
      if (!["reply", "handoff", "skip"].includes(j.action)) throw new Error("bad action");
      return { ...base, action: j.action, text: String(j.text ?? "").trim(), reason: String(j.reason ?? "").trim() };
    } catch {
      return { ...base, action: "handoff", text: "", reason: "Не удалось разобрать ответ модели" };
    }
  }
  return { action: "handoff", text: "", reason: "Агент не завершил расчёт за допустимое число шагов", model: MODEL(), inputTokens: inT, outputTokens: outT, prices };
}

// ---- Проверки текста перед отправкой -----------------------------------------------------------------

const near = (a: number, b: number) => Math.abs(a - b) / b <= 0.03;

/** Суммы от 800 000 ₽ в тексте должны быть среди результатов calc_price (допуск 3%). Иначе цену выдумали. */
export function ungroundedPrice(text: string, prices: number[]): string | null {
  const found: number[] = [];
  for (const m of text.matchAll(/(\d{1,3}(?:[\s .]\d{3})+|\d{6,})\s*(?:₽|руб)/gi)) found.push(Number(m[1].replace(/[\s .]/g, "")));
  for (const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*млн/gi)) found.push(Number(m[1].replace(",", ".")) * 1_000_000);
  const big = found.filter((v) => v >= 800_000);
  if (!big.length) return null;
  const bad = big.find((v) => !prices.some((p) => near(v, p) || near(v, p + 150_000) || near(v, p + 170_000) || near(v, p + 200_000)));
  return bad ? `В тексте сумма ${bad.toLocaleString("ru-RU")} ₽, которой нет в расчётах этого запуска` : null;
}

/** Размеры возврата НДС клиентам не называем (решение Коли 27.11.2026). */
export function vatNumbers(text: string): boolean {
  return /ндс[^.\n]{0,60}\d+\s*(%|процент)|\d+\s*(%|процент)[^.\n]{0,60}ндс/i.test(text);
}
