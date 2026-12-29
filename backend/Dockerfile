FROM python:3.11-slim

LABEL org.opencontainers.image.source="https://github.com/Git-Romer/pokecollector" \
      org.opencontainers.image.description="PokéCollector FastAPI backend" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    wget \
    gnupg \
    lsb-release \
    gcc \
    fonts-dejavu-core \
    && install -d /etc/apt/keyrings \
    && wget --quiet -O - https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /etc/apt/keyrings/postgresql.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/postgresql.gpg] http://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client-18 \
    && rm -rf /var/lib/apt/lists/*

COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Fork-only dependencies (Suruga-ya price fetcher); keep upstream
# requirements.txt untouched so future syncs stay clean.
COPY backend/requirements-fork.txt .
RUN pip install --no-cache-dir -r requirements-fork.txt

# Live scan's card identification (docs/FORK_LIVE_CAPTURE_PLAN.md): CollectorVision,
# in-process and loaded on first use. `--build-arg WITH_LIVE_SCAN=false` leaves it
# out; Live scan then still captures, without naming cards live.
#
# - CollectorVision (AGPL-3.0-or-later) is pinned to the commit measured against
#   real captures; onnxruntime and opencv to releases that keep requirements.txt's
#   numpy pin (pip leaves the installed numpy alone). libgomp1 and libglib2.0-0
#   are the shared libraries their wheels do not bundle.
# - The models and the English/Japanese catalogues are fetched here, once, into a
#   read-only seed (/opt/collectorvision-seed). At runtime the cache is a
#   per-instance volume (/app/data/collectorvision) seeded from it when empty and
#   kept current by the daily catalogue job (services/cv_catalog.py), which reads
#   CollectorVision's own feed. Identification never reaches the network.
# - Trimmed after seeding (measured 2026-12-03, identical matches and scores):
#   sympy and mpmath come with onnxruntime but inference never imports them; the
#   Hugging Face client only fetches models, which the seed already holds.
ARG WITH_LIVE_SCAN=true
ARG COLLECTORVISION_COMMIT=8b295ab80a997766afc00c640a616c1f2716df21
# The seed version must still be served: CollectorVision serves only its
# current English catalogue (version 75 stopped building on 2026-12-04, when
# only 80 was advertised), so bump this when a clean build reports it.
ARG COLLECTORVISION_CATALOG_VERSION=91
ARG COLLECTORVISION_JA_CATALOG_VERSION=44
RUN if [ "${WITH_LIVE_SCAN}" = "true" ]; then \
        apt-get update && apt-get install -y --no-install-recommends libgomp1 libglib2.0-0 git \
        && pip install --no-cache-dir \
            "onnxruntime==1.20.1" \
            "opencv-python-headless==4.10.0.84" \
            "collectorvision[hf] @ git+https://github.com/HanClinto/CollectorVision.git@${COLLECTORVISION_COMMIT}" \
        && COLLECTORVISION_CACHE=/opt/collectorvision-seed python -c "import collector_vision as c; catalogs = [c.Catalog.load('pokemon', version=${COLLECTORVISION_CATALOG_VERSION}), c.Catalog.load('pokemon-japan', version=${COLLECTORVISION_JA_CATALOG_VERSION})]; [catalog.embedder for catalog in catalogs]; c.NeuralCornerDetector(provider='cpu'); print('seeded', [(catalog.catalog_key, catalog.version, len(catalog.card_ids)) for catalog in catalogs])" \
        && pip uninstall -y sympy mpmath huggingface_hub hf_xet \
        && COLLECTORVISION_CACHE=/opt/collectorvision-seed python -c "import collector_vision as c; catalogs = [c.Catalog.load(game, offline=True) for game in ('pokemon', 'pokemon-japan')]; [catalog.embedder for catalog in catalogs]; c.NeuralCornerDetector(provider='cpu'); print('offline ok after trim', [(catalog.catalog_key, catalog.version) for catalog in catalogs])" \
        && apt-get purge -y --auto-remove git \
        && rm -rf /var/lib/apt/lists/* /root/.cache; \
    fi
ENV COLLECTORVISION_SEED=/opt/collectorvision-seed \
    COLLECTORVISION_CACHE=/app/data/collectorvision \
    SCAN_CROP_SOURCE=collectorvision

COPY VERSION /app/VERSION
COPY backend/ .

RUN mkdir -p /app/backups /app/debug /app/data/pokedex-images/sprites /app/data/pokedex-images/artwork

EXPOSE 8000

# Access logging stays enabled. OIDC query strings (the one-time callback
# code/state) are stripped at the logging boundary by the uvicorn.access filter
# installed from services/access_log.py; the bundled proxy logs those paths
# path-only too (see frontend/nginx.conf).
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
