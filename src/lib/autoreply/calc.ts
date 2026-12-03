// Расчёт «под ключ до Владивостока». Порт ~/.claude/skills/raschet-avto/calc.py (методика Коли от 27.11.2026):
// фрахт до Владивостока входит в пакет 1 500 000 ₩, отдельно не добавляется.

const ETS_3_5: [number, number][] = [[1000, 1.5], [1500, 1.7], [1800, 2.5], [2300, 2.7], [3000, 3.0], [1e9, 3.6]];
const ETS_5P: [number, number][] = [[1000, 3.0], [1500, 3.2], [1800, 3.5], [2300, 4.8], [3000, 5.0], [1e9, 5.7]];
// до 3 лет: [верхняя граница таможенной стоимости в EUR, ставка, минимум EUR/см³]
const ETS_U3: [number, number, number][] = [
  [8500, 0.54, 2.5], [16700, 0.48, 3.5], [42300, 0.48, 5.5], [84500, 0.48, 7.5], [169000, 0.48, 15], [1e12, 0.48, 20],
];

const KOREA_FEE_KRW = 1_500_000; // 3 осмотра, экспортные документы, фото/видео, фрахт до Владивостока
const FX_COEF = 0.01;
const CUSTOMS_FEE = 13_541;
const BROKER = 60_000;
const RATES_MAX_AGE_DAYS = 3;

export type Rates = { krwPer1000: number; eur: number; date: string };

/** Курсы берём из окружения: их нужно обновлять руками (RATE_KRW_PER_1000, RATE_EUR, RATES_DATE=YYYY-MM-DD). */
export function currentRates(): Rates {
  return {
    krwPer1000: Number(process.env.RATE_KRW_PER_1000) || 61.118,
    eur: Number(process.env.RATE_EUR) || 90.13,
    date: process.env.RATES_DATE || "2026-11-27",
  };
}

export type CalcInput = { price_krw: number; cc: number; hp: number; reg_year: number; reg_month: number };
export type CalcResult =
  | { ok: true; total_rub: number; rounded_rub: number; age: string; rates_date: string; krw_per_1000: number; eur: number; parts: Record<string, number> }
  | { ok: false; error: string };

const rate = (table: [number, number][], cc: number) => table.find(([lim]) => cc <= lim)![1];

export function ageBucket(regYear: number, regMonth: number, now = new Date()): "u3" | "3-5" | "5p" {
  const months = (now.getFullYear() - regYear) * 12 + (now.getMonth() + 1 - regMonth);
  return months < 36 ? "u3" : months <= 60 ? "3-5" : "5p";
}

export function calcTurnkey(i: CalcInput, now = new Date()): CalcResult {
  const r = currentRates();
  const ageDays = (now.getTime() - new Date(r.date + "T00:00:00Z").getTime()) / 86400e3;
  if (!(ageDays <= RATES_MAX_AGE_DAYS)) return { ok: false, error: `Курсы устарели (на ${r.date}). Цену не называть, передать менеджеру.` };
  if (!(i.price_krw >= 1_000_000 && i.price_krw <= 200_000_000)) return { ok: false, error: "Цена в вонах вне разумных границ" };
  if (!(i.cc >= 600 && i.cc <= 8000)) return { ok: false, error: "Объём двигателя вне разумных границ" };
  if (!(i.reg_year >= 2000 && i.reg_year <= now.getFullYear())) return { ok: false, error: "Год вне разумных границ" };
  const age = ageBucket(i.reg_year, i.reg_month, now);
  if (age === "5p") return { ok: false, error: "Авто старше 5 лет: цену не называть, передать менеджеру." };
  if (i.hp > 160) return { ok: false, error: "Мощность выше 160 л.с.: утильсбор без льготы, считает менеджер. Цену не называть, передать менеджеру." };

  const k = r.krwPer1000 / 1000;
  const car = i.price_krw * k;
  const fee = KOREA_FEE_KRW * k;
  const fx = (car + fee) * FX_COEF;
  let dutyEur: number;
  if (age === "u3") {
    const eurVal = (i.price_krw * k) / r.eur;
    const [, pct, mn] = ETS_U3.find(([lim]) => eurVal <= lim)!;
    dutyEur = Math.max(eurVal * pct, i.cc * mn);
  } else {
    dutyEur = i.cc * rate(ETS_3_5, i.cc);
  }
  const duty = dutyEur * r.eur;
  const util = age === "u3" ? 3400 : 5200;
  const parts = { car, korea_fee: fee, fx_coef: fx, duty, customs_fee: CUSTOMS_FEE, util, broker: BROKER };
  const total = Object.values(parts).reduce((s, v) => s + v, 0);
  return {
    ok: true,
    total_rub: Math.round(total),
    rounded_rub: Math.round(total / 1000) * 1000,
    age,
    rates_date: r.date,
    krw_per_1000: r.krwPer1000,
    eur: r.eur,
    parts: Object.fromEntries(Object.entries(parts).map(([n, v]) => [n, Math.round(v)])),
  };
}
