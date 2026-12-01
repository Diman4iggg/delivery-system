from base64 import b64decode
from binascii import Error as InvalidBase64
from io import BytesIO

from fastapi import HTTPException
from PIL import Image, ImageOps, UnidentifiedImageError

MAX_UPLOAD = 2 * 1024 * 1024


def decode_photo(encoded: str | None) -> bytes | None:
    if encoded is None:
        return None
    try:
        raw = b64decode(encoded, validate=True)
        if len(raw) > MAX_UPLOAD:
            raise HTTPException(413, "Максимальный размер фотографии 2 МБ")
        with Image.open(BytesIO(raw), formats=("JPEG", "PNG", "WEBP")) as original:
            if max(original.size) > 4096:
                raise HTTPException(422, "Максимальный размер фотографии 4096 × 4096")
            image = ImageOps.exif_transpose(original).convert("RGBA")
            image.thumbnail((1000, 1000))
            background = Image.new("RGB", image.size, "white")
            background.paste(image, mask=image.getchannel("A"))
            output = BytesIO()
            background.save(output, format="JPEG", quality=86, optimize=True)
            return output.getvalue()
    except (InvalidBase64, UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as error:
        raise HTTPException(422, "Выбери корректную фотографию JPEG, PNG или WEBP") from error


def save_photo(db, dish_id: int, photo: bytes | None, *, remove: bool) -> None:
    if photo is not None:
        db.execute("""
            INSERT INTO public.dish_image (dish_id, image_data) VALUES (%s, %s)
            ON CONFLICT (dish_id) DO UPDATE SET image_data = EXCLUDED.image_data
        """, (dish_id, photo))
    elif remove:
        db.execute("DELETE FROM public.dish_image WHERE dish_id = %s", (dish_id,))
