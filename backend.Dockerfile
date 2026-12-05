# Pinned to the python:3.12-slim multi-arch index digest (Docker Hub, resolved
# 2026-10-23) so the base image cannot drift between builds.
FROM python:3.12-slim@sha256:a0f57064cbdcd6285fa45f51237ab0b35ea8ebaed06a1f5973e89e19dfb86704
WORKDIR /app
# pip ALWAYS loads the CA bundle vendored inside pip *in addition to* the system
# trust store, and that cannot be disabled (REQUESTS_CA_BUNDLE / --cert only ADD
# CAs). A base image whose pip is < 26.2.2 therefore keeps trusting the
# compromised eMudhra intermediates whatever the OS store says — and the official
# python images still ship 26.2.1. So the bootstrap must not depend on TLS at all:
# install the audited wheel by direct URL + SHA256 (the hash check fails even if
# the connection is MITM'd). Hash verified against PyPI's JSON API, not a blog.
RUN python -m pip install --no-cache-dir \
      "pip @ https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl#sha256=fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70"
# uv <0.13.4 carries its own stale embedded CA bundle (GHSA-hq85-5cpj-mr62);
# 0.13.4 drops the eMudhra/emSign root, 0.13.5 also rejects chains that use the
# compromised intermediate (rustls-webpki 0.103.16). Floor on the stronger one.
RUN python -m pip install --no-cache-dir "uv>=0.13.5"
COPY pyproject.toml .
RUN uv sync
COPY backend/ ./backend/
WORKDIR /app/backend
EXPOSE 8080
CMD ["sh", "-c", "uv run uvicorn app:app --host 0.0.0.0 --port ${PORT:-8080}"]