-- Reconcile existing orders completed before the application began confirming payment on delivery.
UPDATE public.payment AS p
SET status = 'PAID',
    paid_at = COALESCE(p.paid_at, d.delivered_at)
FROM public.food_order AS o
LEFT JOIN public.delivery AS d ON d.order_id = o.id
WHERE p.order_id = o.id
  AND o.status = 'COMPLETED'
  AND p.method IN ('CASH', 'CARD')
  AND p.status = 'PENDING';
