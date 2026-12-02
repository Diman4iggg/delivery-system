from contextlib import contextmanager
from datetime import date, time, timedelta
from decimal import Decimal
from secrets import compare_digest
from typing import Literal

import psycopg
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field, NaiveDatetime, field_validator, model_validator

from dish_photos import decode_photo, save_photo


PAGE_SIZE = 25
MAX_PAGE = 100_000
MINSK_NOW = "CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Minsk'"
RESTAURANT_OPEN_NOW = """
    r.status = 'OPEN' AND EXISTS (
        SELECT 1 FROM public.restaurant_hours hours
        WHERE hours.restaurant_id = r.id AND (
            (hours.weekday = EXTRACT(ISODOW FROM clock.local_now)
             AND clock.local_now::time >= hours.opens_at
             AND (hours.closes_at < hours.opens_at OR clock.local_now::time < hours.closes_at))
            OR (hours.closes_at < hours.opens_at
                AND hours.weekday = EXTRACT(ISODOW FROM clock.local_now - INTERVAL '1 day')
                AND clock.local_now::time < hours.closes_at)
        )
    )
"""


def courier_deliveries(db, courier_id):
    completed = db.execute("""
        SELECT COUNT(*) AS completed_count
        FROM public.delivery WHERE courier_id = %s AND delivery_status = 'DELIVERED'
    """, (courier_id,)).fetchone()
    delivery_orders = """
        SELECT o.id AS order_id, r.name AS restaurant_name, d.delivery_status,
               d.assigned_at, d.delivered_at
        FROM public.delivery d
        JOIN public.food_order o ON o.id = d.order_id
        JOIN public.restaurant r ON r.id = o.restaurant_id
        WHERE d.courier_id = %s
    """
    active = db.execute(delivery_orders + """
        AND d.delivery_status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
        ORDER BY d.assigned_at DESC NULLS LAST, d.id DESC
    """, (courier_id,)).fetchall()
    recent = db.execute(delivery_orders + """
        AND d.delivery_status IN ('DELIVERED', 'CANCELLED')
        ORDER BY COALESCE(d.delivered_at, d.assigned_at) DESC NULLS LAST, d.id DESC
        LIMIT 10
    """, (courier_id,)).fetchall()
    return {**completed, "active_orders": active, "recent_deliveries": recent}


def read_page(db, sql, parameters, page, *, order_by, page_size=PAGE_SIZE):
    ordered_sql = sql + " ORDER BY " + order_by
    if page is None:
        return db.execute(ordered_sql + " LIMIT 100", parameters).fetchall()
    total = db.execute("SELECT COUNT(*) AS total FROM (" + sql + ") AS results", parameters).fetchone()["total"]
    total_pages = max(1, min(MAX_PAGE, (total + page_size - 1) // page_size))
    page = min(page, total_pages)
    rows = db.execute(ordered_sql + " LIMIT %s OFFSET %s", (*parameters, page_size, (page - 1) * page_size)).fetchall()
    return {"items": rows, "page": page, "total_pages": total_pages, "has_next": page < total_pages}


def restaurant_order_state(db, restaurant_id, *, lock=False):
    if lock:
        # Read the schedule after any concurrent restaurant settings update commits.
        db.execute("SELECT id FROM public.restaurant WHERE id = %s FOR SHARE", (restaurant_id,))
    return db.execute(f"""
        SELECT r.status, clock.local_now, {RESTAURANT_OPEN_NOW} AS open_now
        FROM public.restaurant r CROSS JOIN (SELECT {MINSK_NOW} AS local_now) clock
        WHERE r.id = %s
    """, (restaurant_id,)).fetchone()


def delivery_slots(db, restaurant_id, first_day, last_day=None):
    last_day = last_day or first_day
    return db.execute(f"""
        WITH requested_days AS (
            SELECT d.day::date AS day
            FROM generate_series((%s::date - 1)::timestamp, %s::date::timestamp, INTERVAL '1 day') AS d(day)
        ), windows AS (
            SELECT d.day + h.opens_at + INTERVAL '30 minutes' AS first_slot,
                   d.day + h.closes_at - INTERVAL '30 minutes' +
                       CASE WHEN h.closes_at < h.opens_at THEN INTERVAL '1 day' ELSE INTERVAL '0' END AS last_slot
            FROM requested_days d
            JOIN public.restaurant_hours h ON h.weekday = EXTRACT(ISODOW FROM d.day)
            WHERE h.restaurant_id = %s
        )
        SELECT DISTINCT slots.start_at
        FROM windows w
        CROSS JOIN LATERAL generate_series(w.first_slot, w.last_slot, INTERVAL '30 minutes') AS slots(start_at)
        WHERE slots.start_at::date BETWEEN %s AND %s AND slots.start_at > ({MINSK_NOW})
        ORDER BY slots.start_at
    """, (first_day, last_day, restaurant_id, first_day, last_day)).fetchall()


def install_portal(app, get_connection, verify_password):
    api = APIRouter(prefix="/api")

    @contextmanager
    def database():
        try:
            with get_connection() as connection:
                yield connection
        except psycopg.IntegrityError as error:
            raise HTTPException(409, "Запись уже существует, используется или нарушает ограничения базы") from error

    def audit(db, actor, action, entity, identifier, description):
        db.execute(
            "INSERT INTO public.audit_log (account_id, action_type, object_type, object_id, description) VALUES (%s, %s, %s, %s, %s)",
            (actor, action, entity, identifier, description),
        )

    def current_user(request: Request):
        account_id = request.session.get("account_id")
        if account_id is None:
            raise HTTPException(401, "Войдите в систему")
        if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
            token = request.session.get("csrf", "")
            if not token or not compare_digest(token.encode(), request.headers.get("X-CSRF-Token", "").encode()):
                raise HTTPException(403, "Обновите страницу и повторите действие")
        with database() as db:
            user = db.execute("""
                SELECT a.id, a.login, r.name AS role, c.id AS customer_id
                FROM public.account a JOIN public.role r ON r.id = a.role_id
                LEFT JOIN public.customer c ON c.account_id = a.id
                WHERE a.id = %s AND a.status = 'ACTIVE'
            """, (account_id,)).fetchone()
        if user is None:
            request.session.clear()
            raise HTTPException(401, "Сессия недоступна")
        return user

    def require_admin(user=Depends(current_user)):
        if user["role"] != "admin":
            raise HTTPException(403, "Доступ только для администратора")
        return user

    def require_customer(user=Depends(current_user)):
        if user["role"] != "customer" or user["customer_id"] is None:
            raise HTTPException(403, "Для оформления заказа нужен профиль клиента")
        return user

    def require_courier(user=Depends(current_user)):
        if user["role"] != "courier":
            raise HTTPException(403, "Доступ только для курьера")
        return user

    @api.get("/courier/profile")
    def courier_profile(user=Depends(require_courier)):
        with database() as db:
            courier = db.execute("""
                SELECT id, last_name, first_name, patronymic, availability_status
                FROM public.courier WHERE account_id = %s
            """, (user["id"],)).fetchone()
            if courier is None:
                raise HTTPException(404, "Профиль курьера не найден")
            return {"courier": courier, "deliveries": courier_deliveries(db, courier["id"])}

    @api.patch("/courier/availability")
    def set_courier_availability(data: CourierAvailability, user=Depends(require_courier)):
        with database() as db:
            courier = db.execute("""
                UPDATE public.courier SET availability_status = %s
                WHERE account_id = %s AND availability_status IN ('AVAILABLE', 'OFFLINE')
                RETURNING id, availability_status
            """, (data.status, user["id"])).fetchone()
            if courier is None:
                raise HTTPException(409, "Статус можно изменить после завершения доставки")
            label = "На линии" if data.status == "AVAILABLE" else "Не на линии"
            audit(db, user["id"], "UPDATE", "courier", courier["id"], f"Статус курьера: {label}")
            return {"availability_status": courier["availability_status"]}

    @api.post("/login")
    def login(data: Credentials, request: Request):
        from secrets import token_urlsafe

        with database() as db:
            account = db.execute("""
                SELECT a.id, a.login, a.password_hash, a.status, r.name AS role
                FROM public.account a JOIN public.role r ON r.id = a.role_id
                WHERE a.login = %s
            """, (data.login,)).fetchone()
            stored = account["password_hash"] if account else DUMMY_HASH
            password_ok = verify_password(data.password, stored)
            if not account or not password_ok or account["status"] != "ACTIVE":
                raise HTTPException(401, "Неверный логин или пароль")
            audit(db, account["id"], "LOGIN", "account", account["id"], "Успешная авторизация")
        request.session.clear()
        request.session.update(account_id=account["id"], csrf=token_urlsafe(32))
        return {"login": account["login"], "role": account["role"], "csrf": request.session["csrf"]}

    @api.get("/me")
    def me(request: Request, user=Depends(current_user)):
        return {"login": user["login"], "role": user["role"], "csrf": request.session["csrf"]}

    @api.post("/logout")
    def logout(request: Request, user=Depends(current_user)):
        request.session.clear()
        return {"ok": True}

    @api.get("/restaurants")
    def restaurants(search: str = Query(default="", max_length=100),
                    city: str = Query(default="", max_length=100), include_cover: bool = False,
                    user=Depends(current_user)):
        with database() as db:
            term = search.strip()
            city = city.strip()
            order_by = "open_now DESC, r.name, r.id" if user["role"] == "customer" else "r.name, r.id"
            return db.execute(f"""
                SELECT r.id, r.name, r.city, r.street, r.house_number, r.status,
                       {RESTAURANT_OPEN_NOW} AS open_now,
                       h.opens_at, h.closes_at,
                       CASE WHEN %s THEN (
                           SELECT m.dish_id
                           FROM public.v_menu_items m
                           JOIN public.dish_image i ON i.dish_id = m.dish_id
                           WHERE m.restaurant_id = r.id AND m.is_available
                           ORDER BY CASE
                               WHEN m.category_name IN ('Напитки', 'Гарниры') THEN 2
                               WHEN m.category_name IN ('Десерты', 'Салаты') THEN 1
                               ELSE 0
                           END, m.dish_id
                           LIMIT 1
                       ) END AS cover_dish_id
                FROM public.restaurant r
                CROSS JOIN (SELECT {MINSK_NOW} AS local_now) clock
                LEFT JOIN public.restaurant_hours h ON h.restaurant_id = r.id
                    AND h.weekday = EXTRACT(ISODOW FROM clock.local_now)
                WHERE (%s = '' OR strpos(lower(r.name), lower(%s)) > 0)
                  AND (%s = '' OR lower(btrim(r.city)) = lower(%s))
                ORDER BY {order_by}
            """, (include_cover, term, term, city, city)).fetchall()

    @api.get("/restaurants/{restaurant_id}/delivery-options")
    def restaurant_delivery_options(restaurant_id: int, user=Depends(require_customer)):
        with database() as db:
            restaurant = restaurant_order_state(db, restaurant_id)
            if restaurant is None:
                raise HTTPException(404, "Ресторан не найден")
            today = restaurant["local_now"].date()
            accepts_orders = restaurant["status"] == "OPEN"
            slots = delivery_slots(db, restaurant_id, today, today + timedelta(days=7)) if accepts_orders else []
            return {"today": today, "can_order_now": restaurant["open_now"],
                    "earliest_slot": slots[0]["start_at"] if slots else None}

    @api.get("/restaurants/{restaurant_id}/delivery-slots")
    def restaurant_delivery_slots(restaurant_id: int, day: date, user=Depends(require_customer)):
        with database() as db:
            restaurant = db.execute("SELECT status FROM public.restaurant WHERE id = %s", (restaurant_id,)).fetchone()
            if restaurant is None:
                raise HTTPException(404, "Ресторан не найден")
            if restaurant["status"] != "OPEN":
                return []
            return [row["start_at"] for row in delivery_slots(db, restaurant_id, day)]

    @api.get("/addresses")
    def addresses(user=Depends(require_customer)):
        with database() as db:
            return db.execute("""
                SELECT id, city, street, house_number, apartment
                FROM public.delivery_address WHERE customer_id = %s ORDER BY id
            """, (user["customer_id"],)).fetchall()

    @api.post("/addresses", status_code=201)
    def add_address(data: AddressInput, user=Depends(require_customer)):
        with database() as db:
            row = db.execute("""
                INSERT INTO public.delivery_address (customer_id, city, street, house_number, apartment)
                VALUES (%s, %s, %s, %s, %s) RETURNING id
            """, (user["customer_id"], data.city, data.street, data.house_number, data.apartment)).fetchone()
            audit(db, user["id"], "CREATE", "delivery_address", row["id"], "Добавлен адрес доставки")
            return row

    @api.get("/orders")
    def orders(page: int | None = Query(default=None, ge=1, le=MAX_PAGE), user=Depends(require_customer)):
        with database() as db:
            return read_page(db, """
                SELECT o.id, r.name AS restaurant_name, o.status, o.total_amount,
                       o.created_at, o.scheduled_for, o.comment,
                       p.method AS payment_method, p.status AS payment_status
                FROM public.food_order o JOIN public.restaurant r ON r.id = o.restaurant_id
                JOIN public.delivery_address a ON a.id = o.address_id
                LEFT JOIN public.payment p ON p.order_id = o.id
                WHERE a.customer_id = %s
            """, (user["customer_id"],), page, order_by="o.created_at DESC, o.id DESC")

    @api.post("/orders", status_code=201)
    def place_order(data: OrderInput, user=Depends(require_customer)):
        quantities = {item.dish_id: item.quantity for item in data.items}
        if len(quantities) != len(data.items):
            raise HTTPException(422, "Каждое блюдо должно присутствовать в заказе один раз")
        with database() as db:
            address = db.execute("SELECT id FROM public.delivery_address WHERE id = %s AND customer_id = %s FOR SHARE", (data.address_id, user["customer_id"])).fetchone()
            if not address:
                raise HTTPException(404, "Адрес доставки не найден")
            restaurant = restaurant_order_state(db, data.restaurant_id, lock=True)
            if not restaurant or restaurant["status"] != "OPEN":
                raise HTTPException(409, "Ресторан сейчас не принимает заказы")
            if data.scheduled_for is None:
                if not restaurant["open_now"]:
                    raise HTTPException(409, "Ресторан сейчас закрыт. Выбери доступную дату и время доставки")
            else:
                if data.scheduled_for <= restaurant["local_now"]:
                    raise HTTPException(422, "Время доставки уже прошло")
                slots = delivery_slots(db, data.restaurant_id, data.scheduled_for.date())
                if data.scheduled_for not in {row["start_at"] for row in slots}:
                    raise HTTPException(422, "Выбери доступное время доставки по расписанию ресторана")
            dishes = db.execute("""
                SELECT id, price FROM public.dish
                WHERE restaurant_id = %s AND is_available AND id = ANY(%s)
                ORDER BY id FOR SHARE
            """, (data.restaurant_id, list(quantities))).fetchall()
            if len(dishes) != len(quantities):
                raise HTTPException(409, "Некоторые блюда больше недоступны")
            total = sum(dish["price"] * quantities[dish["id"]] for dish in dishes)
            if total > Decimal("99999999.99"):
                raise HTTPException(422, "Сумма заказа превышает допустимую")
            order = db.execute("""
                INSERT INTO public.food_order (restaurant_id, address_id, total_amount, scheduled_for, comment)
                VALUES (%s, %s, %s, %s, %s) RETURNING id, total_amount, status, scheduled_for, comment
            """, (data.restaurant_id, data.address_id, total, data.scheduled_for, data.comment)).fetchone()
            with db.cursor() as cursor:
                cursor.executemany("INSERT INTO public.order_item (order_id, dish_id, quantity, unit_price) VALUES (%s, %s, %s, %s)", [
                    (order["id"], dish["id"], quantities[dish["id"]], dish["price"]) for dish in dishes
                ])
            payment = db.execute("""
                INSERT INTO public.payment (order_id, method, status) VALUES (%s, %s, 'PENDING')
                RETURNING method AS payment_method, status AS payment_status
            """, (order["id"], data.payment_method)).fetchone()
            audit(db, user["id"], "CREATE", "food_order", order["id"], "Создан заказ")
            return {**order, **payment}

    @api.get("/admin/categories")
    def categories(user=Depends(require_admin)):
        with database() as db:
            return db.execute("SELECT id, name FROM public.dish_category ORDER BY name").fetchall()

    @api.get("/admin/dishes")
    def dishes(restaurant_id: int, search: str = "", user=Depends(require_admin)):
        with database() as db:
            return db.execute("""
                SELECT menu.*, EXISTS (
                    SELECT 1 FROM public.dish_image WHERE dish_id = menu.dish_id
                ) AS has_image
                FROM public.v_menu_items AS menu
                WHERE restaurant_id = %s AND (%s = '' OR strpos(lower(dish_name), lower(%s)) > 0)
                ORDER BY category_name, dish_name, dish_id LIMIT 200
            """, (restaurant_id, search, search)).fetchall()

    @api.get("/dishes/{dish_id}/image")
    def dish_image(dish_id: int):
        with database() as db:
            row = db.execute("SELECT image_data FROM public.dish_image WHERE dish_id = %s", (dish_id,)).fetchone()
        if not row:
            raise HTTPException(404, "У блюда нет фотографии")
        return Response(content=bytes(row["image_data"]), media_type="image/jpeg",
                        headers={"Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff"})

    @api.post("/admin/dishes", status_code=201)
    def create_dish(data: DishInput, user=Depends(require_admin)):
        photo = decode_photo(data.image_base64)
        with database() as db:
            row = db.execute("""
                INSERT INTO public.dish (restaurant_id, category_id, name, description, price, is_available)
                VALUES (%s, %s, %s, %s, %s, %s) RETURNING id
            """, data.values()).fetchone()
            save_photo(db, row["id"], photo, remove=False)
            audit(db, user["id"], "CREATE", "dish", row["id"], f"Добавлено блюдо «{data.name}»")
            return row

    @api.put("/admin/dishes/{dish_id}")
    def update_dish(dish_id: int, data: DishInput, user=Depends(require_admin)):
        photo = decode_photo(data.image_base64)
        if photo and data.remove_image:
            raise HTTPException(422, "Выбери замену или удаление фотографии")
        with database() as db:
            row = db.execute("""
                UPDATE public.dish SET restaurant_id = %s, category_id = %s, name = %s,
                    description = %s, price = %s, is_available = %s WHERE id = %s RETURNING id
            """, (*data.values(), dish_id)).fetchone()
            if not row:
                raise HTTPException(404, "Блюдо не найдено")
            save_photo(db, dish_id, photo, remove=data.remove_image)
            audit(db, user["id"], "UPDATE", "dish", dish_id, f"Изменено блюдо «{data.name}»")
            return row

    @api.delete("/admin/dishes/{dish_id}")
    def delete_dish(dish_id: int, user=Depends(require_admin)):
        with database() as db:
            row = db.execute("DELETE FROM public.dish WHERE id = %s RETURNING name", (dish_id,)).fetchone()
            if not row:
                raise HTTPException(404, "Блюдо не найдено")
            audit(db, user["id"], "DELETE", "dish", dish_id, f"Удалено блюдо «{row['name']}»")
            return {"ok": True}

    @api.get("/admin/roles")
    def roles(user=Depends(require_admin)):
        with database() as db:
            return db.execute("SELECT id, name FROM public.role ORDER BY id").fetchall()

    @api.get("/admin/users")
    def users(login: str | None = None, role_id: int | None = None, offset: int = 0,
              page: int | None = Query(default=None, ge=1, le=MAX_PAGE), user=Depends(require_admin)):
        clauses, values = [], []
        if login:
            clauses.append("u.login = %s")
            values.append(login)
        if role_id is not None:
            clauses.append("u.role_id = %s")
            values.append(role_id)
        predicate = " WHERE " + " AND ".join(clauses) if clauses else ""
        sql = """
            SELECT u.*, c.availability_status
            FROM public.v_users_with_roles u
            LEFT JOIN public.courier c ON c.account_id = u.account_id AND u.role_name = 'courier'
        """ + predicate
        with database() as db:
            if page is None:
                return db.execute(sql + " ORDER BY u.account_id LIMIT 50 OFFSET %s", (*values, max(0, offset))).fetchall()
            return read_page(db, sql, values, page, order_by="u.account_id", page_size=50)

    @api.post("/admin/users", status_code=201)
    def create_user(data: AccountCreate, user=Depends(require_admin)):
        with database() as db:
            role = db.execute("SELECT name FROM public.role WHERE id = %s", (data.role_id,)).fetchone()
            if not role:
                raise HTTPException(422, "Роль не найдена")
            row = db.execute("""
                INSERT INTO public.account (login, email, phone, role_id, password_hash)
                VALUES (%s, %s, %s, %s, %s) RETURNING id
            """, (data.login, data.email, data.phone, data.role_id, hash_password(data.password))).fetchone()
            save_profile(db, row["id"], role["name"], data)
            audit(db, user["id"], "CREATE", "account", row["id"], f"Создана учётная запись {data.login}")
            return row

    @api.get("/admin/users/{account_id}")
    def user_profiles(account_id: int, user=Depends(require_admin)):
        with database() as db:
            account = db.execute("""
                SELECT u.account_id, u.login, u.role_name, u.status, u.email, u.phone, a.registered_at
                FROM public.v_users_with_roles u
                JOIN public.account a ON a.id = u.account_id
                WHERE u.account_id = %s
            """, (account_id,)).fetchone()
            if account is None:
                raise HTTPException(404, "Учётная запись не найдена")
            customer = db.execute("SELECT id, last_name, first_name, patronymic FROM public.customer WHERE account_id = %s", (account_id,)).fetchone()
            courier = db.execute("""
                SELECT id, last_name, first_name, patronymic, transport, availability_status
                FROM public.courier WHERE account_id = %s
            """, (account_id,)).fetchone()
            deliveries = courier_deliveries(db, courier["id"]) if account["role_name"] == "courier" and courier else None
            addresses, recent_orders, order_totals = [], [], None
            if customer is not None:
                addresses = db.execute("""
                    SELECT id, city, street, house_number, apartment, comment
                    FROM public.delivery_address WHERE customer_id = %s ORDER BY id
                """, (customer["id"],)).fetchall()
                order_totals = db.execute("""
                    SELECT COUNT(*) AS order_count, COALESCE(SUM(o.total_amount), 0) AS order_total,
                           COUNT(*) FILTER (WHERE o.status = 'COMPLETED') AS completed_count,
                           COALESCE(SUM(o.total_amount) FILTER (WHERE o.status = 'COMPLETED'), 0) AS completed_total
                    FROM public.food_order o JOIN public.delivery_address a ON a.id = o.address_id
                    WHERE a.customer_id = %s
                """, (customer["id"],)).fetchone()
                recent_orders = db.execute("""
                    SELECT o.id, r.name AS restaurant_name, o.created_at, o.status, o.total_amount
                    FROM public.food_order o JOIN public.restaurant r ON r.id = o.restaurant_id
                    JOIN public.delivery_address a ON a.id = o.address_id
                    WHERE a.customer_id = %s ORDER BY o.created_at DESC, o.id DESC LIMIT 5
                """, (customer["id"],)).fetchall()
        return {"account": account, "customer": customer, "courier": courier, "courier_deliveries": deliveries,
                "addresses": addresses, "order_totals": order_totals, "recent_orders": recent_orders}

    @api.put("/admin/users/{account_id}")
    def update_user(account_id: int, data: AccountEdit, user=Depends(require_admin)):
        if account_id == user["id"]:
            raise HTTPException(409, "Текущую учётную запись нельзя изменить через эту форму")
        with database() as db:
            role = db.execute("SELECT name FROM public.role WHERE id = %s", (data.role_id,)).fetchone()
            if not role:
                raise HTTPException(422, "Роль не найдена")
            row = db.execute("""
                UPDATE public.account SET email = %s, phone = %s, role_id = %s, status = %s
                WHERE id = %s AND status <> 'DELETED' RETURNING id, login
            """, (data.email, data.phone, data.role_id, data.status, account_id)).fetchone()
            if not row:
                raise HTTPException(404, "Учётная запись не найдена")
            save_profile(db, account_id, role["name"], data)
            audit(db, user["id"], "UPDATE", "account", account_id, f"Изменена учётная запись {row['login']}")
            return row

    @api.delete("/admin/users/{account_id}")
    def remove_user(account_id: int, user=Depends(require_admin)):
        if account_id == user["id"]:
            raise HTTPException(409, "Нельзя удалить свою учётную запись")
        with database() as db:
            row = db.execute("UPDATE public.account SET status = 'DELETED' WHERE id = %s AND status <> 'DELETED' RETURNING login", (account_id,)).fetchone()
            if not row:
                raise HTTPException(404, "Учётная запись не найдена")
            audit(db, user["id"], "DELETE", "account", account_id, f"Удалена учётная запись {row['login']}")
            return {"ok": True}

    @api.get("/admin/queue")
    def dispatch_queue(
        order_id: int | None = Query(default=None, gt=0, le=2_147_483_647),
        sort: Literal["scheduled", "number_asc", "number_desc"] = "scheduled",
        user=Depends(require_admin),
    ):
        ordering = {
            "scheduled": "scheduled_for NULLS LAST, order_id",
            "number_asc": "order_id ASC",
            "number_desc": "order_id DESC",
        }[sort]
        where = " WHERE order_id = %s" if order_id is not None else ""
        parameters = (order_id,) if order_id is not None else ()
        with database() as db:
            return db.execute(
                "SELECT * FROM public.v_dispatch_queue" + where + " ORDER BY " + ordering + " LIMIT 200",
                parameters,
            ).fetchall()

    @api.get("/admin/orders")
    def admin_orders(status: OrderStatus | None = None, order_id: int | None = None,
                     page: int | None = Query(default=None, ge=1, le=MAX_PAGE), user=Depends(require_admin)):
        with database() as db:
            return read_page(db, """
                SELECT o.id, r.name AS restaurant_name, o.status, o.total_amount,
                       o.created_at, o.scheduled_for, o.comment,
                       p.method AS payment_method, p.status AS payment_status
                FROM public.food_order o JOIN public.restaurant r ON r.id = o.restaurant_id
                LEFT JOIN public.payment p ON p.order_id = o.id
                WHERE (%s::int IS NULL OR o.id = %s) AND
                      (%s::public.food_order_status IS NULL OR o.status = %s)
            """, (order_id, order_id, status, status), page, order_by="o.created_at DESC, o.id DESC")

    @api.patch("/admin/orders/{order_id}")
    def update_order(order_id: int, data: OrderUpdate, user=Depends(require_admin)):
        with database() as db:
            order = db.execute("SELECT status FROM public.food_order WHERE id = %s FOR UPDATE", (order_id,)).fetchone()
            if not order:
                raise HTTPException(404, "Заказ не найден")
            previous = order["status"]
            transitions = {"CREATED": {"CONFIRMED", "CANCELLED"}, "CONFIRMED": {"PREPARING", "CANCELLED"},
                           "PREPARING": {"READY", "CANCELLED"}, "READY": {"CANCELLED"}, "DELIVERING": {"COMPLETED"}}
            if data.status not in transitions.get(previous, set()):
                raise HTTPException(409, "Такой переход статуса недоступен")
            if data.status == "COMPLETED":
                delivery = db.execute("""
                    UPDATE public.delivery SET delivery_status = 'DELIVERED',
                        picked_up_at = COALESCE(picked_up_at, LOCALTIMESTAMP), delivered_at = LOCALTIMESTAMP
                    WHERE order_id = %s AND delivery_status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
                    RETURNING id, courier_id
                """, (order_id,)).fetchone()
                if not delivery:
                    raise HTTPException(409, "У заказа нет действующей доставки")
                db.execute("UPDATE public.courier SET availability_status = 'AVAILABLE' WHERE id = %s AND availability_status = 'BUSY'", (delivery["courier_id"],))
                audit(db, user["id"], "UPDATE", "delivery", delivery["id"], "Доставка завершена")
                payment = db.execute("""
                    UPDATE public.payment SET status = 'PAID', paid_at = LOCALTIMESTAMP
                    WHERE order_id = %s AND method IN ('CASH', 'CARD') AND status = 'PENDING'
                    RETURNING id
                """, (order_id,)).fetchone()
                if payment:
                    audit(db, user["id"], "UPDATE", "payment", payment["id"],
                          f"Подтверждена оплата при получении заказа №{order_id}")
            db.execute("UPDATE public.food_order SET status = %s WHERE id = %s", (data.status, order_id))
            audit(db, user["id"], "UPDATE", "food_order", order_id, f"Статус заказа: {previous} → {data.status}")
            return {"id": order_id, "status": data.status}

    @api.get("/admin/couriers")
    def available_couriers(order_id: int | None = Query(default=None, gt=0, le=2147483647),
                           user=Depends(require_admin)):
        with database() as db:
            return db.execute("""
                WITH route AS (
                    SELECT o.id, lower(btrim(r.city)) = lower(btrim(a.city)) AS same_city,
                           lower(btrim(r.street)) = lower(btrim(a.street)) AS same_street
                    FROM public.food_order o
                    JOIN public.restaurant r ON r.id = o.restaurant_id
                    JOIN public.delivery_address a ON a.id = o.address_id
                    WHERE o.id = %s
                ), candidates AS (
                    SELECT c.id, concat_ws(' ', c.last_name, c.first_name) AS name,
                           c.transport, c.last_name,
                           CASE
                               WHEN route.id IS NULL THEN NULL
                               WHEN route.same_city AND route.same_street AND c.transport = 'on_foot' THEN 1
                               WHEN route.same_city AND c.transport IN ('bicycle', 'scooter')
                                   THEN CASE WHEN route.same_street THEN 2 ELSE 1 END
                               WHEN c.transport = 'car'
                                   THEN CASE WHEN route.same_city AND route.same_street THEN 3
                                             WHEN route.same_city THEN 2 ELSE 1 END
                           END AS priority
                    FROM public.courier c
                    JOIN public.account a ON a.id = c.account_id
                    JOIN public.role r ON r.id = a.role_id
                    LEFT JOIN route ON true
                    WHERE c.availability_status = 'AVAILABLE' AND a.status = 'ACTIVE' AND r.name = 'courier'
                )
                SELECT id, name, transport
                FROM candidates
                ORDER BY priority NULLS LAST, CASE WHEN priority IS NOT NULL THEN random() END, last_name, id
            """, (order_id,)).fetchall()

    @api.post("/admin/queue/{order_id}/assign")
    def assign_delivery(order_id: int, data: Assignment, user=Depends(require_admin)):
        with database() as db:
            order = db.execute("SELECT status FROM public.food_order WHERE id = %s FOR UPDATE", (order_id,)).fetchone()
            if not order or order["status"] != "READY":
                raise HTTPException(409, "Заказ больше не доступен для назначения")
            courier = db.execute("""
                UPDATE public.courier c SET availability_status = 'BUSY'
                FROM public.account a JOIN public.role r ON r.id = a.role_id
                WHERE c.id = %s AND c.account_id = a.id AND c.availability_status = 'AVAILABLE'
                  AND a.status = 'ACTIVE' AND r.name = 'courier' RETURNING c.id
            """, (data.courier_id,)).fetchone()
            if not courier:
                raise HTTPException(409, "Курьер больше не доступен")
            delivery = db.execute("""
                INSERT INTO public.delivery AS d (order_id, courier_id) VALUES (%s, %s)
                ON CONFLICT (order_id) DO UPDATE SET courier_id = EXCLUDED.courier_id,
                    assigned_at = LOCALTIMESTAMP, picked_up_at = NULL, delivered_at = NULL,
                    delivery_status = 'ASSIGNED'
                WHERE d.delivery_status = 'CANCELLED' RETURNING id
            """, (order_id, data.courier_id)).fetchone()
            if not delivery:
                raise HTTPException(409, "У заказа уже есть действующая доставка")
            db.execute("UPDATE public.food_order SET status = 'DELIVERING' WHERE id = %s", (order_id,))
            audit(db, user["id"], "ASSIGN", "delivery", delivery["id"], f"К заказу №{order_id} назначен курьер №{data.courier_id}")
            return delivery

    @api.get("/admin/audit")
    def audit_entries(login: str | None = None, date_from: str | None = None, date_to: str | None = None,
                      action: str | None = None, page: int | None = Query(default=None, ge=1, le=MAX_PAGE), user=Depends(require_admin)):
        clauses, values = [], []
        if login:
            clauses.append("al.account_id = (SELECT id FROM public.account WHERE login = %s)")
            values.append(login)
        try:
            if date_from:
                clauses.append("al.occurred_at >= %s::date")
                values.append(date.fromisoformat(date_from))
            if date_to:
                clauses.append("al.occurred_at < %s::date + INTERVAL '1 day'")
                values.append(date.fromisoformat(date_to))
        except ValueError as error:
            raise HTTPException(422, "Некорректная дата") from error
        if date_from and date_to and date_from > date_to:
            raise HTTPException(422, "Начало периода позже его окончания")
        if action:
            clauses.append("al.action_type = %s")
            values.append(action)
        predicate = " WHERE " + " AND ".join(clauses) if clauses else ""
        with database() as db:
            return read_page(db, """
                SELECT al.id, al.occurred_at, a.login, al.action_type, al.object_type, al.object_id, al.description
                FROM public.audit_log al LEFT JOIN public.account a ON a.id = al.account_id
            """ + predicate, values, page, order_by="al.occurred_at DESC, al.id DESC")

    @api.get("/admin/restaurants/{restaurant_id}")
    def admin_restaurant(restaurant_id: int, user=Depends(require_admin)):
        with database() as db:
            restaurant = db.execute("""
                SELECT id, name, city, street, house_number, status
                FROM public.restaurant WHERE id = %s
            """, (restaurant_id,)).fetchone()
            if restaurant is None:
                raise HTTPException(404, "Ресторан не найден")
            hours = db.execute("""
                SELECT weekday, opens_at, closes_at FROM public.restaurant_hours
                WHERE restaurant_id = %s ORDER BY weekday
            """, (restaurant_id,)).fetchall()
            stats = db.execute("""
                SELECT completed_orders, total_amount, average_amount
                FROM public.mv_restaurant_order_stats WHERE restaurant_id = %s
            """, (restaurant_id,)).fetchone()
            return {"restaurant": restaurant, "hours": hours, "stats": stats}

    @api.put("/admin/restaurants/{restaurant_id}")
    def update_restaurant(restaurant_id: int, settings: RestaurantSettings, user=Depends(require_admin)):
        with database() as db:
            restaurant = db.execute("""
                UPDATE public.restaurant SET status = %s WHERE id = %s RETURNING name
            """, (settings.status, restaurant_id)).fetchone()
            if restaurant is None:
                raise HTTPException(404, "Ресторан не найден")
            db.execute("""
                DELETE FROM public.restaurant_hours
                WHERE restaurant_id = %s AND NOT (weekday = ANY(%s::smallint[]))
            """, (restaurant_id, [entry.weekday for entry in settings.hours]))
            with db.cursor() as cursor:
                cursor.executemany("""
                    INSERT INTO public.restaurant_hours (restaurant_id, weekday, opens_at, closes_at)
                    VALUES (%s, %s, %s, %s)
                    ON CONFLICT (restaurant_id, weekday) DO UPDATE
                    SET opens_at = excluded.opens_at, closes_at = excluded.closes_at
                """, [(restaurant_id, entry.weekday, entry.opens_at, entry.closes_at) for entry in settings.hours])
            audit(db, user["id"], "UPDATE", "restaurant", restaurant_id,
                  f"Изменены расписание и статус ресторана «{restaurant['name']}»")
        return {"ok": True}

    @api.get("/admin/stats")
    def stats(user=Depends(require_admin)):
        with database() as db:
            return db.execute("SELECT * FROM public.mv_restaurant_order_stats ORDER BY completed_orders DESC, restaurant_id").fetchall()

    @api.post("/admin/stats/refresh")
    def refresh_stats(user=Depends(require_admin)):
        with database() as db:
            db.execute("REFRESH MATERIALIZED VIEW public.mv_restaurant_order_stats")
            audit(db, user["id"], "REFRESH", "statistics", None, "Обновлена статистика ресторанов")
        return {"ok": True}

    app.include_router(api)


def hash_password(password):
    from base64 import b64encode
    from hashlib import pbkdf2_hmac
    from secrets import token_hex

    salt = token_hex(16)
    digest = pbkdf2_hmac("sha256", password.encode(), salt.encode(), 600_000)
    return f"pbkdf2_sha256$600000${salt}${b64encode(digest).decode('ascii')}"


DUMMY_HASH = hash_password("unused authentication timing placeholder")


def save_profile(db, account_id, role, data):
    if role not in {"customer", "courier"}:
        return
    if not data.last_name:
        raise HTTPException(422, "Укажи фамилию")
    name = (account_id, data.last_name, data.first_name, data.patronymic)
    if role == "customer":
        db.execute("""
            INSERT INTO public.customer (account_id, last_name, first_name, patronymic) VALUES (%s, %s, %s, %s)
            ON CONFLICT (account_id) DO UPDATE SET last_name = EXCLUDED.last_name,
                first_name = EXCLUDED.first_name, patronymic = EXCLUDED.patronymic
        """, name)
        return
    if data.transport not in {"car", "bicycle", "scooter", "on_foot"}:
        raise HTTPException(422, "Выбери способ доставки курьера")
    db.execute("""
        INSERT INTO public.courier (account_id, last_name, first_name, patronymic, transport)
        VALUES (%s, %s, %s, %s, %s)
        ON CONFLICT (account_id) DO UPDATE SET last_name = EXCLUDED.last_name,
            first_name = EXCLUDED.first_name, patronymic = EXCLUDED.patronymic, transport = EXCLUDED.transport
    """, (*name, data.transport))


class RestaurantHours(BaseModel):
    weekday: int = Field(ge=1, le=7)
    opens_at: time
    closes_at: time

    @model_validator(mode="after")
    def validate_times(self):
        if self.opens_at.tzinfo is not None or self.closes_at.tzinfo is not None:
            raise ValueError("Укажи местное время без часового пояса")
        if self.opens_at == self.closes_at:
            raise ValueError("Время открытия и закрытия должно различаться")
        return self


class RestaurantSettings(BaseModel):
    status: Literal["OPEN", "CLOSED"]
    hours: list[RestaurantHours] = Field(max_length=7)

    @field_validator("hours")
    @classmethod
    def unique_weekdays(cls, hours):
        if len({entry.weekday for entry in hours}) != len(hours):
            raise ValueError("Для каждого дня укажи только один интервал")
        return hours


class CourierAvailability(BaseModel):
    status: Literal["AVAILABLE", "OFFLINE"]


class Credentials(BaseModel):
    login: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=1, max_length=256)


class AddressInput(BaseModel):
    city: str = Field(min_length=1, max_length=100)
    street: str = Field(min_length=1, max_length=100)
    house_number: str = Field(min_length=1, max_length=10)
    apartment: str | None = Field(default=None, max_length=10)


class OrderItem(BaseModel):
    dish_id: int = Field(gt=0)
    quantity: int = Field(gt=0, le=99)


class OrderInput(BaseModel):
    restaurant_id: int = Field(gt=0)
    address_id: int = Field(gt=0)
    items: list[OrderItem] = Field(min_length=1, max_length=50)
    payment_method: Literal["CASH", "CARD", "ONLINE"]
    scheduled_for: NaiveDatetime | None = None
    comment: str | None = Field(default=None, max_length=500)

    @field_validator("comment")
    @classmethod
    def clean_comment(cls, value):
        return (value.strip() or None) if value else None


class DishInput(BaseModel):
    restaurant_id: int = Field(gt=0)
    category_id: int = Field(gt=0)
    name: str = Field(min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=1000)
    price: Decimal = Field(gt=0, max_digits=10, decimal_places=2)
    is_available: bool = True
    image_base64: str | None = Field(default=None, max_length=2_796_204)
    remove_image: bool = False

    @field_validator("name")
    @classmethod
    def validate_name(cls, value):
        if not value.strip():
            raise ValueError("Введите название блюда")
        return value.strip()

    def values(self):
        return self.restaurant_id, self.category_id, self.name, self.description, self.price, self.is_available


class AccountDetails(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    phone: str = Field(min_length=3, max_length=15)
    role_id: int = Field(gt=0)
    last_name: str | None = Field(default=None, max_length=100)
    first_name: str | None = Field(default=None, max_length=100)
    patronymic: str | None = Field(default=None, max_length=100)
    transport: str | None = Field(default=None, max_length=15)

    @field_validator("last_name", "first_name", "patronymic", "transport")
    @classmethod
    def clean_profile_text(cls, value):
        return (value.strip() or None) if value else None


class AccountCreate(AccountDetails):
    login: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=8, max_length=256)


class AccountEdit(AccountDetails):
    status: Literal["ACTIVE", "BLOCKED"]


OrderStatus = Literal["CREATED", "CONFIRMED", "PREPARING", "READY", "DELIVERING", "COMPLETED", "CANCELLED"]


class OrderUpdate(BaseModel):
    status: OrderStatus


class Assignment(BaseModel):
    courier_id: int = Field(gt=0)
