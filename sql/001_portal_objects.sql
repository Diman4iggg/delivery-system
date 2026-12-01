BEGIN;

ALTER TABLE public.audit_log
    ADD COLUMN IF NOT EXISTS object_type VARCHAR(50),
    ADD COLUMN IF NOT EXISTS object_id BIGINT;

CREATE OR REPLACE VIEW public.v_users_with_roles AS
SELECT a.id AS account_id, a.login, a.email, a.phone, a.status,
       a.role_id, r.name AS role_name
FROM public.account AS a
JOIN public.role AS r ON r.id = a.role_id;

CREATE OR REPLACE VIEW public.v_menu_items AS
SELECT d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
       d.category_id, c.name AS category_name, d.name AS dish_name,
       d.description, d.price, d.is_available
FROM public.dish AS d
JOIN public.restaurant AS r ON r.id = d.restaurant_id
JOIN public.dish_category AS c ON c.id = d.category_id;

CREATE OR REPLACE VIEW public.v_dispatch_queue AS
SELECT o.id AS order_id, r.name AS restaurant_name, a.city, a.street,
       a.house_number, a.apartment, o.scheduled_for, o.total_amount
FROM public.food_order AS o
JOIN public.restaurant AS r ON r.id = o.restaurant_id
JOIN public.delivery_address AS a ON a.id = o.address_id
WHERE o.status = 'READY'
  AND NOT EXISTS (
      SELECT 1 FROM public.delivery AS d
      WHERE d.order_id = o.id AND d.delivery_status <> 'CANCELLED'
  );

CREATE MATERIALIZED VIEW IF NOT EXISTS public.mv_restaurant_order_stats AS
SELECT r.id AS restaurant_id, r.name AS restaurant_name,
       COUNT(o.id) AS completed_orders,
       COALESCE(SUM(o.total_amount), 0.00) AS total_amount,
       ROUND(AVG(o.total_amount), 2) AS average_amount
FROM public.restaurant AS r
LEFT JOIN public.food_order AS o ON o.restaurant_id = r.id AND o.status = 'COMPLETED'
GROUP BY r.id, r.name;

CREATE INDEX IF NOT EXISTS idx_food_order_restaurant_id ON public.food_order (restaurant_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_account_occurred_id ON public.audit_log (account_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_food_order_ready ON public.food_order (id)
    INCLUDE (restaurant_id, address_id) WHERE status = 'READY';

COMMIT;
