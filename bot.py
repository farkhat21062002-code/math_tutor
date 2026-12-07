import asyncio
import json
import os
import uuid
from pathlib import Path

from aiogram import Bot, Dispatcher, F, Router
from aiogram.filters import Command, CommandStart
from aiogram.fsm.context import FSMContext
from aiogram.fsm.state import State, StatesGroup
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message

BASE_DIR = Path(__file__).parent
CONFIG_PATH = BASE_DIR / "config.json"
LESSONS_PATH = BASE_DIR / "lessons.json"


def load_config() -> dict:
    if CONFIG_PATH.exists():
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    return {"bot_token": os.getenv("BOT_TOKEN", ""), "admin_ids": []}


def load_topics() -> dict[str, dict]:
    with open(LESSONS_PATH, "r", encoding="utf-8") as f:
        data = json.load(f)
    return {t["id"]: t for t in data.get("topics", [])}


def save_topic(new_topic: dict) -> None:
    with open(LESSONS_PATH, "r", encoding="utf-8") as f:
        data = json.load(f)
    data.setdefault("topics", []).append(new_topic)
    with open(LESSONS_PATH, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


def normalize(text: str) -> str:
    return text.strip().lower().replace(" ", "").replace(",", ".")


class LessonStates(StatesGroup):
    intro = State()
    step = State()
    practice = State()


class AddLessonStates(StatesGroup):
    title = State()
    intro_question = State()
    intro_answers = State()
    step_prompt = State()
    step_answers = State()
    step_success = State()
    step_fail = State()
    practice_prompt = State()
    practice_answers = State()


router = Router()


def topics_keyboard() -> InlineKeyboardMarkup:
    topics = load_topics()
    buttons = [
        [InlineKeyboardButton(text=t["title"], callback_data=f"topic:{tid}")]
        for tid, t in topics.items()
    ]
    return InlineKeyboardMarkup(inline_keyboard=buttons)


def back_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[[InlineKeyboardButton(text="⬅️ К списку тем", callback_data="menu")]]
    )


@router.message(CommandStart())
async def cmd_start(message: Message, state: FSMContext):
    await state.clear()
    await message.answer(
        "Привет! Я интерактивный репетитор по математике.\n"
        "Выбери тему, которую хочешь изучить:\n\n"
        "<i>Для преподавателя: команда /add_lesson позволяет добавить новый урок прямо здесь.</i>",
        parse_mode="HTML",
        reply_markup=topics_keyboard(),
    )


@router.callback_query(F.data == "menu")
async def show_menu(callback: CallbackQuery, state: FSMContext):
    await state.clear()
    await callback.message.edit_text(
        "Выбери тему из списка:",
        reply_markup=topics_keyboard(),
    )
    await callback.answer()


@router.callback_query(F.data.startswith("topic:"))
async def start_topic(callback: CallbackQuery, state: FSMContext):
    topic_id = callback.data.split(":", 1)[1]
    topics = load_topics()
    topic = topics.get(topic_id)
    if not topic:
        await callback.answer("Тема не найдена", show_alert=True)
        return

    await state.set_state(LessonStates.intro)
    await state.update_data(topic_id=topic_id, step_idx=0)
    await callback.message.edit_text(
        f"📘 <b>{topic['title']}</b>\n\n{topic['intro_question']}",
        parse_mode="HTML",
        reply_markup=back_keyboard(),
    )
    await callback.answer()


@router.message(LessonStates.intro)
async def handle_intro(message: Message, state: FSMContext):
    data = await state.get_data()
    topic = load_topics()[data["topic_id"]]
    user_ans = normalize(message.text or "")
    correct = [normalize(a) for a in topic["intro_answers"]]

    if user_ans in correct:
        await state.set_state(LessonStates.practice)
        await message.answer(
            f"Молодец, сразу верно!\n\n{topic['practice']['prompt']}",
            reply_markup=back_keyboard(),
        )
        return

    await state.set_state(LessonStates.step)
    await state.update_data(step_idx=0)
    first_step = topic["steps"][0]
    prefix = "" if user_ans in {"нет", "незнаю", "помощь"} else "Пока неверно, но ничего страшного!\n\n"
    await message.answer(f"{prefix}{first_step['prompt']}", reply_markup=back_keyboard())


@router.message(LessonStates.step)
async def handle_step(message: Message, state: FSMContext):
    data = await state.get_data()
    topic = load_topics()[data["topic_id"]]
    step_idx = data["step_idx"]
    steps = topic["steps"]
    current_step = steps[step_idx]

    user_ans = normalize(message.text or "")
    correct = [normalize(a) for a in current_step["answers"]]

    if user_ans not in correct:
        await message.answer(current_step["fail"], reply_markup=back_keyboard())
        return

    next_idx = step_idx + 1
    if next_idx < len(steps):
        await state.update_data(step_idx=next_idx)
        await message.answer(
            f"{current_step['success']}\n\n{steps[next_idx]['prompt']}",
            reply_markup=back_keyboard(),
        )
    else:
        await state.set_state(LessonStates.practice)
        await message.answer(
            f"{current_step['success']}\n\n{topic['practice']['prompt']}",
            reply_markup=back_keyboard(),
        )


@router.message(LessonStates.practice)
async def handle_practice(message: Message, state: FSMContext):
    data = await state.get_data()
    topic = load_topics()[data["topic_id"]]
    practice = topic["practice"]
    user_ans = normalize(message.text or "")
    correct = [normalize(a) for a in practice["answers"]]

    if user_ans in correct:
        await state.clear()
        await message.answer(
            f"{practice['success']}\n\nВыберите следующую тему:",
            reply_markup=topics_keyboard(),
        )
    elif user_ans in {"да", "повторить", "заново"}:
        await state.set_state(LessonStates.step)
        await state.update_data(step_idx=0)
        await message.answer(
            f"Отлично, повторяем с первого шага!\n\n{topic['steps'][0]['prompt']}",
            reply_markup=back_keyboard(),
        )
    else:
        await message.answer(practice["fail_offer"], reply_markup=back_keyboard())


# --- Конструктор добавления новых уроков прямо в Telegram ---
@router.message(Command("add_lesson"))
async def cmd_add_lesson(message: Message, state: FSMContext):
    cfg = load_config()
    admin_ids = cfg.get("admin_ids", [])
    if admin_ids and message.from_user.id not in admin_ids:
        await message.answer("У вас нет прав на добавление уроков.")
        return
    await state.clear()
    await state.set_state(AddLessonStates.title)
    await state.update_data(steps=[])
    await message.answer("Создание нового урока.\n1. Введите название темы (например: 4. Вычитание дробей):")


@router.message(AddLessonStates.title)
async def add_title(message: Message, state: FSMContext):
    await state.update_data(title=(message.text or "").strip())
    await state.set_state(AddLessonStates.intro_question)
    await message.answer("2. Введите вводный вопрос-пример (например: Решите 3/4 - 1/2 или напишите «нет»):")


@router.message(AddLessonStates.intro_question)
async def add_intro_q(message: Message, state: FSMContext):
    await state.update_data(intro_question=(message.text or "").strip())
    await state.set_state(AddLessonStates.intro_answers)
    await message.answer("3. Введите правильный ответ на вводный пример (через запятую, если вариантов несколько):")


@router.message(AddLessonStates.intro_answers)
async def add_intro_a(message: Message, state: FSMContext):
    ans = [a.strip() for a in (message.text or "").split(",") if a.strip()]
    await state.update_data(intro_answers=ans)
    await state.set_state(AddLessonStates.step_prompt)
    await message.answer("4. Введите текст 1-го шага разбора (вопрос ученику):")


@router.message(AddLessonStates.step_prompt)
async def add_step_prompt(message: Message, state: FSMContext):
    text = (message.text or "").strip()
    if text.lower() == "готово":
        data = await state.get_data()
        if not data.get("steps"):
            await message.answer("Добавьте хотя бы один шаг разбора!")
            return
        await state.set_state(AddLessonStates.practice_prompt)
        await message.answer("Введите текст закрепляющего контрольного примера:")
        return
    await state.update_data(cur_prompt=text)
    await state.set_state(AddLessonStates.step_answers)
    await message.answer("Введите правильный ответ для этого шага (через запятую, если вариантов несколько):")


@router.message(AddLessonStates.step_answers)
async def add_step_answers(message: Message, state: FSMContext):
    ans = [a.strip() for a in (message.text or "").split(",") if a.strip()]
    await state.update_data(cur_answers=ans)
    await state.set_state(AddLessonStates.step_success)
    await message.answer("Введите сообщение при правильном ответе на этот шаг (или «-» для стандартного «Верно! Идём дальше.»):")


@router.message(AddLessonStates.step_success)
async def add_step_success(message: Message, state: FSMContext):
    text = (message.text or "").strip()
    if text == "-":
        text = "Верно! Идём дальше."
    await state.update_data(cur_success=text)
    await state.set_state(AddLessonStates.step_fail)
    await message.answer("Введите подсказку при ошибке на этом шаге (или «-» для стандартной):")


@router.message(AddLessonStates.step_fail)
async def add_step_fail(message: Message, state: FSMContext):
    text = (message.text or "").strip()
    if text == "-":
        text = "Неправильно, попробуйте ещё раз!"
    data = await state.get_data()
    steps = data.get("steps", [])
    steps.append({
        "prompt": data["cur_prompt"],
        "answers": data["cur_answers"],
        "success": data["cur_success"],
        "fail": text,
    })
    await state.update_data(steps=steps)
    await state.set_state(AddLessonStates.step_prompt)
    await message.answer(
        f"Шаг {len(steps)} сохранён!\nВведите текст следующего шага или напишите «готово», чтобы перейти к финальному примеру:"
    )


@router.message(AddLessonStates.practice_prompt)
async def add_practice_prompt(message: Message, state: FSMContext):
    await state.update_data(practice_prompt=(message.text or "").strip())
    await state.set_state(AddLessonStates.practice_answers)
    await message.answer("Введите правильный ответ на закрепляющий пример:")


@router.message(AddLessonStates.practice_answers)
async def add_practice_answers(message: Message, state: FSMContext):
    ans = [a.strip() for a in (message.text or "").split(",") if a.strip()]
    data = await state.get_data()
    new_topic = {
        "id": f"topic_{uuid.uuid4().hex[:6]}",
        "title": data["title"],
        "intro_question": data["intro_question"],
        "intro_answers": data["intro_answers"],
        "steps": data["steps"],
        "practice": {
            "prompt": data["practice_prompt"],
            "answers": ans,
            "success": "Молодец! Тема успешно пройдена!",
            "fail_offer": "Неверно. Хотите повторить разбор по шагам сначала? (Напишите «да» или попробуйте ответить снова)",
        },
    }
    save_topic(new_topic)
    await state.clear()
    await message.answer(
        f"✅ Урок «{new_topic['title']}» успешно добавлен и уже доступен в меню!",
        reply_markup=topics_keyboard(),
    )


async def main():
    cfg = load_config()
    token = os.getenv("BOT_TOKEN") or cfg.get("bot_token", "")
    if not token or "ВСТАВЬТЕ_СЮДА" in token:
        raise RuntimeError("Укажите токен бота от @BotFather в файле config.json!")
    bot = Bot(token=token)
    dp = Dispatcher()
    dp.include_router(router)
    await dp.start_polling(bot)


if __name__ == "__main__":
    asyncio.run(main())
