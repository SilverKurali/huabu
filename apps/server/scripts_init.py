"""初始化开发数据库：建表 + 演示账号 + 内置模型清单。仅开发用。"""
from sqlalchemy import select

from app.db import SessionLocal, engine
from app.models import Base, Model, User
from app.security import hash_password

Base.metadata.create_all(engine)

MODELS = [
    Model(id="gpt-image-1", provider="laozhang", display_name="GPT Image 1", kind="image", credit_rate=15, sort=10),
    Model(id="gemini-2.5-flash-image", provider="laozhang", display_name="Gemini 2.5 Flash Image", kind="image", credit_rate=10, sort=20, supports_reference=True),
    Model(id="flux-2-pro", provider="laozhang", display_name="FLUX 2 Pro", kind="image", credit_rate=8, sort=30),
    # Agnes：文本 / 图片 / 视频
    Model(id="agnes-3.0-flash", provider="agnes", display_name="Agnes 3.0 Flash", kind="text", credit_rate=2, sort=40),
    Model(id="agnes-2.5-pro", provider="agnes", display_name="Agnes 2.5 Pro", kind="text", credit_rate=5, sort=45),
    Model(id="agnes-image-2.5-flash", provider="agnes", display_name="Agnes Image 2.5", kind="image", credit_rate=10, sort=50, supports_reference=True),
    Model(id="agnes-image-2.1-flash", provider="agnes", display_name="Agnes Image 2.1", kind="image", credit_rate=8, sort=55),
    Model(id="agnes-video-2.5-flash", provider="agnes", display_name="Agnes Video 2.5 Flash", kind="video", credit_rate=60, sort=60),
    Model(id="agnes-video-2.5", provider="agnes", display_name="Agnes Video 2.5", kind="video", credit_rate=90, sort=65),
    # 语音合成
    Model(id="tts-1", provider="laozhang", display_name="TTS 1", kind="audio", credit_rate=5, sort=70),
    Model(id="tts-1-hd", provider="laozhang", display_name="TTS 1 HD", kind="audio", credit_rate=10, sort=75),
]

with SessionLocal() as s:
    if not s.scalar(select(User).where(User.account == "demo")):
        s.add(User(account="demo", password_hash=hash_password("demo1234"), credits=10000, role="admin"))
        print("created demo / demo1234 (credits=10000, role=admin)")
    for m in MODELS:
        if not s.get(Model, m.id):
            s.add(m)
            print(f"model seeded: {m.id} rate={m.credit_rate}")
    s.commit()
