FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
ENV TALKNEST_DB=/data/talknest.db TALKNEST_UPLOADS=/data/uploads TALKNEST_SECURE_COOKIE=1
RUN mkdir -p /data/uploads
EXPOSE 8000
# Demo data only when SEED_DEMO=1. The admin account is always (re)set from ADMIN_EMAIL / ADMIN_PASSWORD.
CMD ["sh", "-c", "if [ \"$SEED_DEMO\" = 1 ]; then python seed.py; elif [ -n \"$ADMIN_PASSWORD\" ]; then python -c 'import seed; seed.seed_admin()'; fi; uvicorn app:app --host 0.0.0.0 --port ${PORT:-8000} --proxy-headers --forwarded-allow-ips='*'"]
