# Build with: docker build -t draw-runner runner
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
# The agent command and draw's helper (its `capture start`), pinned.
RUN npm install -g @anthropic-ai/claude-code@2.1.334 @redcrayonai/draw@1.2.2 && npm cache clean --force
ENV PORT=8788
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate && pnpm install --prod --frozen-lockfile
COPY src ./src
USER node
EXPOSE 8788
CMD ["npm", "start"]
