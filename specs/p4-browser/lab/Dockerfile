FROM python:3.12-slim-bookworm@sha256:4766d8b510c428e595d74b9cc5bbb2fae8e26316fffb4adc89908d79aacd58a2
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN apt-get update -o Acquire::Retries=3 && apt-get install -y --no-install-recommends chromium=156.0.8078.159-1~deb12u1 && chromium --version
COPY requirements.txt /opt/p4/
RUN python -m pip install --retries 4 --no-cache-dir --require-hashes --only-binary=:all: -r /opt/p4/requirements.txt && python -m pip check
ENV HOME=/tmp/user ANONYMIZED_TELEMETRY=false BROWSER_USE_CLOUD_SYNC=false
USER 10001:10001
WORKDIR /tmp
ENTRYPOINT ["python", "-I", "-u", "-"]
