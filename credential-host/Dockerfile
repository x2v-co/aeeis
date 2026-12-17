# The credential host and its login browsers (credential vault design section 5.1). Build from the repository root:
#   docker build -f credential-host/Dockerfile -t aeeis-credential-host .
# The same image runs host.py (the server) and, one container per Run and credential, login_browser.py.
FROM python:3.12-slim-bookworm
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
ARG PIP_INDEX_URL=
ARG PLAYWRIGHT_DOWNLOAD_HOST=
RUN set -eu; \
    if [ -n "${PIP_INDEX_URL}" ]; then pip install --no-cache-dir --index-url "${PIP_INDEX_URL}" playwright==1.49.1; \
    else pip install --no-cache-dir playwright==1.49.1; fi; \
    if [ -n "${PLAYWRIGHT_DOWNLOAD_HOST}" ]; then PLAYWRIGHT_DOWNLOAD_HOST="${PLAYWRIGHT_DOWNLOAD_HOST}" playwright install --with-deps chromium; \
    else playwright install --with-deps chromium; fi; \
    rm -rf /var/lib/apt/lists/*
# No shell or tools are given to anyone: nothing here runs code a model wrote.
COPY --chmod=0444 credential-host/host.py credential-host/login_browser.py credential-host/vault_checks.py credential-host/key_relay.py credential-host/ed25519.py sandbox/proxy.py sandbox/page_text.py /opt/aeeis/
RUN useradd --uid 10001 --create-home login && chmod 0755 /opt/aeeis
USER 10001
WORKDIR /home/login
ENTRYPOINT ["python3", "-I", "-u"]
CMD ["/opt/aeeis/host.py"]
