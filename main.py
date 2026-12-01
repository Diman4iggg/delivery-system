import os
from pathlib import Path

import psycopg
from dotenv import load_dotenv
from fastapi import FastAPI
from psycopg.rows import dict_row

load_dotenv(Path(__file__).with_name(".env"))

app = FastAPI(title="Доставка еды")


@app.get("/")
def home():
    return {"message": "Сервер доставки еды работает"}


@app.get("/restaurants/{restaurant_id}/menu")
def get_menu(restaurant_id: int):
    with psycopg.connect(
        host=os.environ["DB_HOST"],
        port=os.environ["DB_PORT"],
        dbname=os.environ["DB_NAME"],
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASSWORD"],
        row_factory=dict_row,
    ) as connection:
        return connection.execute(
            """
            SELECT dish_id, dish_name, category_name, description, price
            FROM public.v_menu_items
            WHERE restaurant_id = %s AND is_available = TRUE
            ORDER BY category_name, dish_name, dish_id
            """,
            (restaurant_id,),
        ).fetchall()