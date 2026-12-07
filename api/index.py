import os, json, asyncio
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).parent.parent))

from bot import router, load_config
from aiogram import Bot, Dispatcher
from aiogram.webhook.aiohttp_server import SimpleRequestHandler
from aiohttp import web

CONFIG = json.loads((Path(__file__).parent.parent / "config.json").read_text(encoding="utf-8"))
WEBHOOK_PATH = f"/webhook/{CONFIG['bot_token']}"
WEBHOOK_URL = os.environ.get("WEBHOOK_URL", "").rstrip("/") + WEBHOOK_PATH

# Create bot and dispatcher at module level
bot = Bot(token=CONFIG["bot_token"])
dp = Dispatcher()
dp.include_router(router)

async def on_startup(app):
    await bot.set_webhook(WEBHOOK_URL, drop_pending_updates=True)
    print(f"Webhook set to {WEBHOOK_URL}")

async def on_shutdown(app):
    await bot.delete_webhook()
    await bot.session.close()

def create_app():
    app = web.Application()
    app.on_startup.append(on_startup)
    app.on_shutdown.append(on_shutdown)
    SimpleRequestHandler(dispatcher=dp, bot=bot).register(app, path=WEBHOOK_PATH)
    return app

class handler:
    def __init__(self):
        self.app = create_app()
    async def __call__(self, scope, receive, send):
        await self.app(scope, receive, send)
