
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from app.utils.database_url import load_database_url, sqlalchemy_database_url


DATABASE_URL = load_database_url()

engine = create_engine(
    sqlalchemy_database_url(DATABASE_URL),
    pool_pre_ping=True,
)

SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine,
)
