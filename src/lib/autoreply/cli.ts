// Бэкенд «Claude Code по подписке»: вместо платного API вызываем локальную команду `claude -p` без инструментов.
// Модель только пишет JSON: текст с заглушками {{PRICE_n}} и данные для расчёта; цену считает calcTurnkey,
// поэтому выдуманная сумма в ответ попасть не может. Запускается на Mac, где выполнен вход в Claude Code.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_ADDENDUM, SYSTEM_PROMPT } from "./prompt";
import { calcTurnkey, currentRates } from "./calc";
import { buildContext, type DecideOpts, type Decision } from "./agent";

const TIMEOUT_MS = 150_000;

function runClaude(prompt: string): Promise<{ result: string; inputTokens: number; outputTokens: number; model: string }> {
  const cwd = join(tmpdir(), "axis-bridge-cwd"); // пустая папка: чтобы не подтягивались CLAUDE.md и настройки проекта
  mkdirSync(cwd, { recursive: true });
  const model = process.env.AUTOREPLY_CLI_MODEL || "sonnet";
  const args = [
    "-p", "--model", model, "--output-format", "json",
    "--system-prompt", SYSTEM_PROMPT + CLI_ADDENDUM,
    "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--no-session-persistence", "--disable-slash-commands", "--setting-sources", "",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CLAUDE_BIN || "claude", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("claude -p: таймаут 150 с")); }, TIMEOUT_MS);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`не удалось запустить claude: ${e.message}`)); });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        if (j.is_error) return reject(new Error(String(j.result ?? "ошибка claude -p").slice(0, 300)));
        resolve({ result: String(j.result ?? ""), inputTokens: j.usage?.input_tokens ?? 0, outputTokens: j.usage?.output_tokens ?? 0, model });
      } catch {
        reject(new Error(`claude -p вернул не JSON: ${(out || err).slice(0, 300)}`));
      }
    });
    child.stdin.end(prompt);
  });
}

const fmtRub = (n: number) => (Math.round(n / 1000) * 1000).toLocaleString("ru-RU").replace(/[  ]/g, " ");
const ruDate = (iso: string) => iso.split("-").reverse().join(".");

export async function decideCli(opts: DecideOpts): Promise<Decision> {
  const r = await runClaude(buildContext(opts));
  const base = { model: `claude-code:${r.model}`, inputTokens: r.inputTokens, outputTokens: r.outputTokens, prices: [] as number[] };
  const a = r.result.indexOf("{");
  const b = r.result.lastIndexOf("}");
  let j: any;
  try {
    j = JSON.parse(r.result.slice(a, b + 1));
    if (!["reply", "handoff", "skip"].includes(j.action)) throw new Error("bad action");
  } catch {
    return { ...base, action: "handoff", text: "", reason: `Не удалось разобрать ответ модели: ${r.result.slice(0, 200)}` };
  }

  let text = String(j.text ?? "").trim();
  const reason = String(j.reason ?? "").trim();
  const calc: any[] = Array.isArray(j.calc) ? j.calc : [];
  const sums: string[] = [];
  for (const c of calc) {
    const res = calcTurnkey(c);
    if (!res.ok) return { ...base, action: "handoff", text: "", reason: `${res.error} Черновик: ${text}` };
    base.prices.push(res.total_rub, res.rounded_rub);
    sums.push(`${fmtRub(res.total_rub)} ₽`);
  }
  text = text.replace(/\{\{\s*PRICE_(\d+)\s*\}\}/g, (m, n) => sums[Number(n) - 1] ?? m).replace(/\{\{\s*RATES_DATE\s*\}\}/g, ruDate(currentRates().date));
  if (/\{\{|\}\}/.test(text)) return { ...base, action: "handoff", text: "", reason: `В тексте остались незаполненные заглушки: ${text.slice(0, 200)}` };
  return { ...base, action: j.action, text, reason };
}
