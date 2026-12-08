# ==============================================================================
# Vanguard AI Frontend Builder (React 19 + TypeScript + Vite)
# ==============================================================================
FROM node:20-alpine AS vanguard-frontend

WORKDIR /vanguard-frontend

COPY vanguard/frontend/package*.json ./
RUN npm ci

COPY vanguard/frontend/ ./
RUN npm run build

# ==============================================================================
# Operation Surabaya Backend Runtime
# ==============================================================================
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# System dependencies for dlib/face_recognition, OpenCV, and healthcheck
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    cmake \
    curl \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --upgrade pip \
    && pip install --index-url https://download.pytorch.org/whl/cpu torch torchvision \
    && pip install -r requirements.txt

COPY . .
COPY --from=vanguard-frontend /vanguard-frontend/dist ./vanguard/frontend/dist

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8000/health || exit 1

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
