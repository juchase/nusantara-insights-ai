import logging
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.routes import sentiment, demand, insight, keyword, forecast_v2, health
from app.utils import db as app_db
from app.workers.notification_outbox_dispatcher import (
    DispatcherConfig,
    NotificationOutboxDispatcherRuntime,
)

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Run the Notification Outbox dispatcher inside the API process."""
    config = DispatcherConfig.from_env()
    dispatcher = NotificationOutboxDispatcherRuntime(
        app_db.SessionLocal,
        config=config,
    )

    dispatcher_thread = threading.Thread(
        target=dispatcher.run,
        name="notification-outbox-dispatcher",
        daemon=True,
    )

    app.state.outbox_dispatcher = dispatcher
    app.state.outbox_dispatcher_thread = dispatcher_thread
    dispatcher_thread.start()
    logger.info("notification_outbox_dispatcher_started")

    try:
        yield
    finally:
        logger.info("stopping_notification_outbox_dispatcher")
        dispatcher.request_shutdown()
        shutdown_timeout = config.drain_timeout_seconds + config.poll_interval_seconds + 5
        dispatcher_thread.join(timeout=shutdown_timeout)

        if dispatcher_thread.is_alive():
            logger.error(
                "notification_outbox_dispatcher_shutdown_timeout",
                extra={"drain_timeout_seconds": config.drain_timeout_seconds},
            )
        else:
            logger.info("notification_outbox_dispatcher_stopped")


app = FastAPI(lifespan=lifespan)

origins = [
    "http://localhost:3000",
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(health.router)
app.include_router(sentiment.router)
app.include_router(demand.router)
app.include_router(insight.router)
app.include_router(keyword.router)
app.include_router(forecast_v2.router)
