from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.utils.database_url import load_database_url, sqlalchemy_database_url

DATABASE_URL = load_database_url(variable_name="AI_DATABASE_URL")

engine = create_engine(
    sqlalchemy_database_url(DATABASE_URL),
    pool_pre_ping=True,
)

SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine,
)


def get_db():
    """Yield a request-scoped session from the shared application engine."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

