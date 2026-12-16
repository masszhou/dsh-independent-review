FROM docker.io/library/node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git python3 ripgrep ca-certificates procps && rm -r /var/lib/apt/lists/*
ENV HOME=/tmp/home GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_OPTIONAL_LOCKS=0
WORKDIR /workspace
USER 1000:1000
CMD ["sleep", "infinity"]
