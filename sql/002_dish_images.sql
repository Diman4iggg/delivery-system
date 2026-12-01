CREATE TABLE IF NOT EXISTS public.dish_image (
    dish_id INT PRIMARY KEY REFERENCES public.dish (id)
        ON DELETE CASCADE ON UPDATE CASCADE,
    image_data BYTEA NOT NULL,
    CONSTRAINT chk_dish_image_size CHECK (octet_length(image_data) BETWEEN 1 AND 2097152)
);
