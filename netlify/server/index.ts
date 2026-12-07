import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Config, Context } from "@netlify/server";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { chatStates, lessons } from "../../db/schema.ts";
import builtinLessons from "../../lessons.json" with { type: "json" };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Step = { prompt: string; answers: string[]; success: string; fail: string };
type Topic = {
  id: string;
  title: string;
  intro_question: string;
  intro_answers: string[];
  steps: Step[];
  practice: { prompt: string; answers: string[]; success: string; fail_offer: string };
};

type StateName =
  | "lesson:intro"
  | "lesson:step"
  | "lesson:practice"
  | "add:title"
  | "add:intro_question"
  | "add:intro_answers"
  | "add:step_prompt"
  | "add:step_answers"
  | "add:step_success"
  | "add:step_fail"
  | "add:practice_prompt"
  | "add:practice_answers";

type StateData = Record<string, any>;
type ChatState = { state: StateName | null; data: StateData };

type InlineKeyboard = { inline_keyboard: { text: string; callback_data: string }[][] };

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const BOT_TOKEN = process.env.BOT_TOKEN ?? "";
const ADMIN_IDS = (process.env.ADMIN_IDS ?? "")
  .split(/[\s,]+/)
  .map((s) => Number(s))
  .filter((n) => Number.isFinite(n) && n > 0);

// Secret that Telegram sends back in every webhook request, derived from the
// bot token so no extra setting is needed.
const WEBHOOK_SECRET = BOT_TOKEN
  ? createHmac("sha256", BOT_TOKEN).update("telegram-webhook").digest("hex")
  : randomBytes(32).toString("hex");

// ---------------------------------------------------------------------------
// Telegram API helpers
// ---------------------------------------------------------------------------

async function tg(method: string, payload: Record<string, unknown>): Promise<any> {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!body.ok) {
    console.error(`Telegram ${method} failed: ${body.description ?? res.status}`);
  }
  return body;
}

const sendMessage = (chatId: number, text: string, keyboard?: InlineKeyboard, html = false) =>
  tg("sendMessage", {
    chat_id: chatId,
    text,
    ...(html ? { parse_mode: "HTML" } : {}),
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });

const editMessage = (chatId: number, messageId: number, text: string, keyboard?: InlineKeyboard, html = false) =>
  tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...(html ? { parse_mode: "HTML" } : {}),
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });

const answerCallback = (id: string, text?: string, showAlert = false) =>
  tg("answerCallbackQuery", { callback_query_id: id, ...(text ? { text, show_alert: showAlert } : {}) });

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------

async function loadTopics(): Promise<Map<string, Topic>> {
  const map = new Map<string, Topic>();
  for (const t of (builtinLessons as { topics: Topic[] }).topics) map.set(t.id, t);
  const rows = await db.select().from(lessons).orderBy(lessons.createdAt);
  for (const row of rows) {
    const topic = row.data as Topic;
    map.set(topic.id, topic);
  }
  return map;
}

async function getState(chatId: number): Promise<ChatState> {
  const [row] = await db.select().from(chatStates).where(eq(chatStates.chatId, chatId));
  return { state: (row?.state as StateName | null) ?? null, data: (row?.data as StateData) ?? {} };
}

async function setState(chatId: number, state: StateName | null, data: StateData = {}) {
  await db
    .insert(chatStates)
    .values({ chatId, state, data, updatedAt: new Date() })
    .onConflictDoUpdate({ target: chatStates.chatId, set: { state, data, updatedAt: new Date() } });
}

const clearState = (chatId: number) => setState(chatId, null, {});

// ---------------------------------------------------------------------------
// Keyboards & text utils
// ---------------------------------------------------------------------------

async function topicsKeyboard(): Promise<InlineKeyboard> {
  const topics = await loadTopics();
  return {
    inline_keyboard: [...topics.values()].map((t) => [{ text: t.title, callback_data: `topic:${t.id}` }]),
  };
}

const backKeyboard: InlineKeyboard = {
  inline_keyboard: [[{ text: "⬅️ К списку тем", callback_data: "menu" }]],
};

const normalize = (text: string) => text.trim().toLowerCase().replace(/ /g, "").replace(/,/g, ".");

const splitAnswers = (text: string) =>
  text
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdStart(chatId: number) {
  await clearState(chatId);
  await sendMessage(
    chatId,
    "Привет! Я интерактивный репетитор по математике.\n" +
      "Выбери тему, которую хочешь изучить:\n\n" +
      "<i>Для преподавателя: команда /add_lesson позволяет добавить новый урок прямо здесь.</i>",
    await topicsKeyboard(),
    true,
  );
}

async function cmdAddLesson(chatId: number, userId: number | undefined) {
  if (ADMIN_IDS.length && (!userId || !ADMIN_IDS.includes(userId))) {
    await sendMessage(chatId, "У вас нет прав на добавление уроков.");
    return;
  }
  await setState(chatId, "add:title", { steps: [] });
  await sendMessage(
    chatId,
    "Создание нового урока. (Чтобы отменить, отправьте /cancel)\n" +
      "1. Введите название темы (например: 4. Вычитание дробей):",
  );
}

// ---------------------------------------------------------------------------
// Lesson flow
// ---------------------------------------------------------------------------

async function handleLessonMessage(chatId: number, text: string, cs: ChatState) {
  const topic = (await loadTopics()).get(cs.data.topic_id);
  if (!topic) {
    await clearState(chatId);
    await sendMessage(chatId, "Эта тема больше недоступна. Выберите другую:", await topicsKeyboard());
    return;
  }
  const userAns = normalize(text);

  if (cs.state === "lesson:intro") {
    if (topic.intro_answers.map(normalize).includes(userAns)) {
      await setState(chatId, "lesson:practice", { ...cs.data });
      await sendMessage(chatId, `Молодец, сразу верно!\n\n${topic.practice.prompt}`, backKeyboard);
      return;
    }
    await setState(chatId, "lesson:step", { ...cs.data, step_idx: 0 });
    const prefix = ["нет", "незнаю", "помощь"].includes(userAns) ? "" : "Пока неверно, но ничего страшного!\n\n";
    await sendMessage(chatId, `${prefix}${topic.steps[0].prompt}`, backKeyboard);
    return;
  }

  if (cs.state === "lesson:step") {
    const stepIdx: number = cs.data.step_idx ?? 0;
    const step = topic.steps[stepIdx];
    if (!step) {
      await setState(chatId, "lesson:practice", { ...cs.data });
      await sendMessage(chatId, topic.practice.prompt, backKeyboard);
      return;
    }
    if (!step.answers.map(normalize).includes(userAns)) {
      await sendMessage(chatId, step.fail, backKeyboard);
      return;
    }
    const nextIdx = stepIdx + 1;
    if (nextIdx < topic.steps.length) {
      await setState(chatId, "lesson:step", { ...cs.data, step_idx: nextIdx });
      await sendMessage(chatId, `${step.success}\n\n${topic.steps[nextIdx].prompt}`, backKeyboard);
    } else {
      await setState(chatId, "lesson:practice", { ...cs.data });
      await sendMessage(chatId, `${step.success}\n\n${topic.practice.prompt}`, backKeyboard);
    }
    return;
  }

  // lesson:practice
  const practice = topic.practice;
  if (practice.answers.map(normalize).includes(userAns)) {
    await clearState(chatId);
    await sendMessage(chatId, `${practice.success}\n\nВыберите следующую тему:`, await topicsKeyboard());
  } else if (["да", "повторить", "заново"].includes(userAns)) {
    await setState(chatId, "lesson:step", { ...cs.data, step_idx: 0 });
    await sendMessage(chatId, `Отлично, повторяем с первого шага!\n\n${topic.steps[0].prompt}`, backKeyboard);
  } else {
    await sendMessage(chatId, practice.fail_offer, backKeyboard);
  }
}

// ---------------------------------------------------------------------------
// Lesson builder (/add_lesson)
// ---------------------------------------------------------------------------

async function handleAddLessonMessage(chatId: number, rawText: string, cs: ChatState) {
  const text = rawText.trim();
  const data = { ...cs.data };

  switch (cs.state) {
    case "add:title":
      if (!text) return sendMessage(chatId, "Название не может быть пустым. Введите название темы:");
      await setState(chatId, "add:intro_question", { ...data, title: text });
      await sendMessage(chatId, "2. Введите вводный вопрос-пример (например: Решите 3/4 - 1/2 или напишите «нет»):");
      return;

    case "add:intro_question":
      await setState(chatId, "add:intro_answers", { ...data, intro_question: text });
      await sendMessage(chatId, "3. Введите правильный ответ на вводный пример (через запятую, если вариантов несколько):");
      return;

    case "add:intro_answers":
      await setState(chatId, "add:step_prompt", { ...data, intro_answers: splitAnswers(text) });
      await sendMessage(chatId, "4. Введите текст 1-го шага разбора (вопрос ученику):");
      return;

    case "add:step_prompt":
      if (text.toLowerCase() === "готово") {
        if (!data.steps?.length) return sendMessage(chatId, "Добавьте хотя бы один шаг разбора!");
        await setState(chatId, "add:practice_prompt", data);
        await sendMessage(chatId, "Введите текст закрепляющего контрольного примера:");
        return;
      }
      await setState(chatId, "add:step_answers", { ...data, cur_prompt: text });
      await sendMessage(chatId, "Введите правильный ответ для этого шага (через запятую, если вариантов несколько):");
      return;

    case "add:step_answers":
      await setState(chatId, "add:step_success", { ...data, cur_answers: splitAnswers(text) });
      await sendMessage(
        chatId,
        "Введите сообщение при правильном ответе на этот шаг (или «-» для стандартного «Верно! Идём дальше.»):",
      );
      return;

    case "add:step_success":
      await setState(chatId, "add:step_fail", { ...data, cur_success: text === "-" ? "Верно! Идём дальше." : text });
      await sendMessage(chatId, "Введите подсказку при ошибке на этом шаге (или «-» для стандартной):");
      return;

    case "add:step_fail": {
      const steps: Step[] = [
        ...(data.steps ?? []),
        {
          prompt: data.cur_prompt,
          answers: data.cur_answers,
          success: data.cur_success,
          fail: text === "-" ? "Неправильно, попробуйте ещё раз!" : text,
        },
      ];
      const { cur_prompt, cur_answers, cur_success, ...rest } = data;
      await setState(chatId, "add:step_prompt", { ...rest, steps });
      await sendMessage(
        chatId,
        `Шаг ${steps.length} сохранён!\nВведите текст следующего шага или напишите «готово», чтобы перейти к финальному примеру:`,
      );
      return;
    }

    case "add:practice_prompt":
      await setState(chatId, "add:practice_answers", { ...data, practice_prompt: text });
      await sendMessage(chatId, "Введите правильный ответ на закрепляющий пример:");
      return;

    case "add:practice_answers": {
      const topic: Topic = {
        id: `topic_${randomBytes(3).toString("hex")}`,
        title: data.title,
        intro_question: data.intro_question,
        intro_answers: data.intro_answers,
        steps: data.steps,
        practice: {
          prompt: data.practice_prompt,
          answers: splitAnswers(text),
          success: "Молодец! Тема успешно пройдена!",
          fail_offer:
            "Неверно. Хотите повторить разбор по шагам сначала? (Напишите «да» или попробуйте ответить снова)",
        },
      };
      await db.insert(lessons).values({ id: topic.id, data: topic });
      await clearState(chatId);
      await sendMessage(
        chatId,
        `✅ Урок «${topic.title}» успешно добавлен и уже доступен в меню!`,
        await topicsKeyboard(),
      );
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Update dispatch
// ---------------------------------------------------------------------------

async function handleUpdate(update: any) {
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId: number | undefined = cq.message?.chat?.id;
    const messageId: number | undefined = cq.message?.message_id;
    const cbData: string = cq.data ?? "";
    if (!chatId || !messageId) return answerCallback(cq.id);

    if (cbData === "menu") {
      await clearState(chatId);
      await editMessage(chatId, messageId, "Выбери тему из списка:", await topicsKeyboard());
      return answerCallback(cq.id);
    }

    if (cbData.startsWith("topic:")) {
      const topicId = cbData.slice("topic:".length);
      const topic = (await loadTopics()).get(topicId);
      if (!topic) return answerCallback(cq.id, "Тема не найдена", true);
      await setState(chatId, "lesson:intro", { topic_id: topicId, step_idx: 0 });
      await editMessage(
        chatId,
        messageId,
        `📘 <b>${escapeHtml(topic.title)}</b>\n\n${escapeHtml(topic.intro_question)}`,
        backKeyboard,
        true,
      );
      return answerCallback(cq.id);
    }

    return answerCallback(cq.id);
  }

  const message = update.message;
  if (!message?.chat?.id) return;
  const chatId: number = message.chat.id;
  const text: string = message.text ?? "";
  const command = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : null;

  // Commands always take priority over the current conversation state.
  if (command === "/start" || command === "/menu") return cmdStart(chatId);
  if (command === "/add_lesson") return cmdAddLesson(chatId, message.from?.id);
  if (command === "/cancel") {
    await clearState(chatId);
    return sendMessage(chatId, "Действие отменено. Выберите тему:", await topicsKeyboard());
  }

  const cs = await getState(chatId);
  if (cs.state?.startsWith("lesson:")) return handleLessonMessage(chatId, text, cs);
  if (cs.state?.startsWith("add:")) return handleAddLessonMessage(chatId, text, cs);

  await sendMessage(chatId, "Чтобы начать, выберите тему:", await topicsKeyboard());
}

// ---------------------------------------------------------------------------
// HTTP entry point
// ---------------------------------------------------------------------------

function secretMatches(header: string | null) {
  if (!header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(WEBHOOK_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

const html = (body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>Подключение бота</title><link rel="stylesheet" href="/style.css"></head>` +
      `<body><main class="card">${body}<p><a href="/">← На главную</a></p></main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );

export default async (req: Request, context: Context) => {
  const url = new URL(req.url);

  // Telegram webhook
  if (url.pathname === "/api/telegram") {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (!BOT_TOKEN) return new Response("Bot token is not configured", { status: 503 });
    if (!secretMatches(req.headers.get("x-telegram-bot-api-secret-token"))) {
      return new Response("Forbidden", { status: 403 });
    }
    try {
      await handleUpdate(await req.json());
    } catch (err) {
      // Always answer 200 so Telegram doesn't retry the same update forever.
      console.error("Failed to handle update", err);
    }
    return new Response("ok");
  }

  // One-time webhook registration: points Telegram at this site.
  if (url.pathname === "/api/setup") {
    if (!BOT_TOKEN) {
      return html("<h1>Токен не настроен</h1><p>Добавьте переменную окружения BOT_TOKEN и сделайте новый деплой.</p>", 503);
    }
    if (context.deploy?.context && context.deploy.context !== "production" && context.deploy.context !== "dev") {
      return html(
        "<h1>Только для основного сайта</h1><p>Подключать бота можно только с основного адреса сайта, " +
          "иначе Telegram будет отправлять сообщения на временную версию.</p>",
        400,
      );
    }
    const webhookUrl = `${url.origin}/api/telegram`;
    const result = await tg("setWebhook", {
      url: webhookUrl,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
    });
    if (!result.ok) {
      return html(
        `<h1>Не получилось подключить бота</h1><p>Telegram ответил: ${escapeHtml(String(result.description ?? "неизвестная ошибка"))}</p>` +
          "<p>Проверьте, что токен бота указан верно.</p>",
        502,
      );
    }
    const me = await tg("getMe", {});
    const username = me?.result?.username ? `@${escapeHtml(me.result.username)}` : "ваш бот";
    return html(
      `<h1>✅ Бот подключён</h1><p>Telegram теперь отправляет сообщения для ${username} на этот сайт.</p>` +
        (me?.result?.username
          ? `<p><a class="button" href="https://t.me/${escapeHtml(me.result.username)}">Открыть бота в Telegram</a></p>`
          : ""),
    );
  }

  return new Response("Not found", { status: 404 });
};

export const config: Config = {
  path: ["/api/telegram", "/api/setup"],
};
