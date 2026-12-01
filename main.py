from fastapi import FastAPI

app = FastAPI(title="Доставка еды")


@app.get("/")
def home():
    return {"message": "Сервер доставки еды работает"}