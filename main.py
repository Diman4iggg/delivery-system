import os
from base64 import b64encode
from hashlib import pbkdf2_hmac
from hmac import compare_digest
from pathlib import Path

import psycopg
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from psycopg.rows import dict_row
from pydantic import BaseModel, Field
from starlette.middleware.sessions import SessionMiddleware

from portal import MAX_PAGE, install_portal, read_page

load_dotenv(Path(__file__).with_name(".env"))

app = FastAPI(title="Доставка еды")


class LoginRequest(BaseModel):
    login: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=1, max_length=256)


def get_connection():
    return psycopg.connect(
        host=os.environ["DB_HOST"],
        port=os.environ["DB_PORT"],
        dbname=os.environ["DB_NAME"],
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASSWORD"],
        row_factory=dict_row,
    )


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algorithm, rounds, salt, expected = stored_hash.split("$")
        iterations = int(rounds)
        if algorithm != "pbkdf2_sha256" or not 1 <= iterations <= 2_000_000:
            return False

        digest = pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt.encode("utf-8"), iterations
        )
        return compare_digest(b64encode(digest), expected.encode("ascii"))
    except ValueError:
        return False


@app.get("/")
def home():
    return {"message": "Сервер доставки еды работает"}


@app.get("/restaurants/{restaurant_id}/menu")
def get_menu(restaurant_id: int, page: int | None = Query(default=None, ge=1, le=MAX_PAGE),
             category_id: int | None = Query(default=None, gt=0, le=2147483647)):
    sql = """
        SELECT dish_id, dish_name, category_name, description, price,
               EXISTS (SELECT 1 FROM public.dish_image WHERE dish_id = menu.dish_id) AS has_image
        FROM public.v_menu_items AS menu
        WHERE restaurant_id = %s AND is_available = TRUE
    """
    parameters = (restaurant_id,)
    if category_id is not None:
        sql += " AND category_id = %s"
        parameters += (category_id,)
    order_by = "category_name, dish_name, dish_id"
    with get_connection() as connection:
        if page is None:
            return connection.execute(sql + " ORDER BY " + order_by, parameters).fetchall()
        return read_page(connection, sql, parameters, page, order_by=order_by, page_size=12)


@app.get("/restaurants/{restaurant_id}/menu/categories")
def get_menu_categories(restaurant_id: int):
    with get_connection() as connection:
        return connection.execute("""
            SELECT DISTINCT category_id AS id, category_name AS name
            FROM public.v_menu_items
            WHERE restaurant_id = %s AND is_available
            ORDER BY name, id
        """, (restaurant_id,)).fetchall()


@app.post("/auth/check")
def check_login(data: LoginRequest):
    with get_connection() as connection:
        account = connection.execute(
            """
            SELECT a.login, a.password_hash, a.status, r.name AS role
            FROM public.account AS a
            JOIN public.role AS r ON r.id = a.role_id
            WHERE a.login = %s
            """,
            (data.login,),
        ).fetchone()

    if (
        account is None
        or account["status"] != "ACTIVE"
        or not verify_password(data.password, account["password_hash"])
    ):
        raise HTTPException(status_code=401, detail="Не удалось войти")

    return {"login": account["login"], "role": account["role"]}


# The user interface and API share one origin.
static_dir = Path(__file__).with_name("static")
app.add_middleware(
    SessionMiddleware,
    secret_key=os.environ["SESSION_SECRET"],
    session_cookie="delivery_session",
    max_age=8 * 60 * 60,
    same_site="lax",
    https_only=os.environ.get("COOKIE_SECURE", "").lower() == "true",
)
app.mount("/static", StaticFiles(directory=static_dir), name="static")


@app.get("/app", include_in_schema=False)
def user_interface():
    return FileResponse(static_dir / "index.html", headers={"Cache-Control": "no-cache"})


install_portal(app, get_connection, verify_password)
