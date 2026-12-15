FROM ghcr.io/astral-sh/uv:python3.14-bookworm-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    chromium-driver \
    chromium-common \
    curl \
    tesseract-ocr \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY pyproject.toml uv.lock ./
COPY common ./common
RUN uv sync --frozen

COPY . .

ENV CHROME_BIN=/usr/bin/chromium \
    CHROMEDRIVER_PATH=/usr/bin/chromedriver \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/app/cache/huggingface

# One OpenMP thread per tesseract. Its default of one per core makes
# concurrent OCR runs (API previews plus cron jobs) thrash the CPU until
# each takes hours and the API's threadpool is used up waiting on them.
ENV OMP_THREAD_LIMIT=1

FROM base AS test
CMD ["uv", "run", "pytest", "--no-cov"]

FROM base AS runner

ENV SUPERCRONIC_URL=https://github.com/aptible/supercronic/releases/download/v0.2.34/supercronic-linux-amd64 \
    SUPERCRONIC_SHA1SUM=e8631edc1775000d119b70fd40339a7238eece14 \
    SUPERCRONIC=supercronic-linux-amd64

RUN curl -fsSLO "$SUPERCRONIC_URL" \
    && echo "${SUPERCRONIC_SHA1SUM}  ${SUPERCRONIC}" | sha1sum -c - \
    && chmod +x "$SUPERCRONIC" \
    && mv "$SUPERCRONIC" "/usr/local/bin/${SUPERCRONIC}" \
    && ln -s "/usr/local/bin/${SUPERCRONIC}" /usr/local/bin/supercronic

COPY --chmod=555 ./docker/scripts/*.sh .

ENV CRON_SCHEDULE="0 */4 * * *" \
    NOTIFY_CRON_SCHEDULE="0 * * * *" \
    CATEGORIZATION_CRON_SCHEDULE="*/15 * * * *" \
    DDS_FAX_SEND_CRON_SCHEDULE="*/5 * * * *" \
    BABYNET_REPORT_CRON_SCHEDULE="0 1 * * 6" \
    OFFICE_DRIVE_TIMES_CRON_SCHEDULE="*/5 * * * *" \
    REFERRAL_STATUS_FAX_CRON_SCHEDULE="0 13 * * 1" \
    EXCLUSION_CHECK_CRON_SCHEDULE="0 12 1 * *" \
    POST_VISIT_MESSAGE_CRON_SCHEDULE="0 * * * *" \
    QUESTIONNAIRE_PDF_CHECK_CRON_SCHEDULE="0 6 * * *"

ENTRYPOINT ["/app/entrypoint-winnonah-python.sh"]
