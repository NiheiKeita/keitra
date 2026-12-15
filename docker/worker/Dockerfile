# Keitra worker image: the working agent (Claude Code over ACP, or Codex)
# runs inside this container. It deliberately contains no GitHub
# credentials, SSH keys or git remotes; Keitra on the host owns all of that.
FROM node:20-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates build-essential python3 \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g @zed-industries/claude-code-acp @openai/codex \
  && npm cache clean --force

# The node image already ships a non-root "node" user with uid 1000.
RUN mkdir -p /workspace /out && chown node:node /workspace /out
USER node
WORKDIR /workspace

ENV GIT_TERMINAL_PROMPT=0

CMD ["sleep", "infinity"]
