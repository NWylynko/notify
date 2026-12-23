# Node 24 runs the TypeScript directly (type stripping), so there is no build step.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
RUN npm install --global pnpm@11.15.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml* ./
RUN pnpm install --prod --frozen-lockfile
COPY .env.schema ./
COPY src ./src
COPY public ./public
# The commit being built, reported by /healthz. Last, so it never busts the layers above.
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA
USER node
EXPOSE 3000
CMD ["node", "src/server.ts"]
