FROM docker.io/library/node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git python3 ripgrep ca-certificates procps && rm -r /var/lib/apt/lists/*
RUN npm install --prefix /opt/review-deps --ignore-scripts --no-audit --no-fund @anthropic-ai/claude-agent-sdk@0.3.263 @anthropic-ai/sdk@1.10.0 @modelcontextprotocol/sdk@1.32.2 @deepseek-ai/schemastery@3.18.6-alpha.1 zod@4.4.3
ENV HOME=/tmp/home GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_OPTIONAL_LOCKS=0
WORKDIR /workspace
USER 1000:1000
CMD ["sleep", "infinity"]
