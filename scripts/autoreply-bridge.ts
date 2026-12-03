// Автоответчик по подписке Claude: запускается на Mac, где выполнен вход в Claude Code (`claude` в PATH).
// Опрашивает базу, а модель вызывает (`claude -p`) только когда есть неотвеченное сообщение, поэтому подписку почти не тратит.
// Запуск: pnpm bridge   (держите окно открытым; чтобы Mac не засыпал: caffeinate -i pnpm bridge)
// По умолчанию отвечает только тестовым аккаунтам; всем: AUTOREPLY_ALLOW='*' pnpm bridge
import { startAutoreply } from "../src/lib/autoreply";

process.env.AUTOREPLY_BACKEND = "cli";
process.env.AUTOREPLY_ENABLED = "1";
process.env.AUTOREPLY_ALLOW ??= "midgaed,dkmatrix_";

startAutoreply();
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
