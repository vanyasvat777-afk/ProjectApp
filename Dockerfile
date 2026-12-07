FROM node:24-alpine AS app

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8000 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

COPY package.json package-lock.json ./

RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev

COPY --chown=node:node src ./src

USER node

EXPOSE 8000

STOPSIGNAL SIGTERM

CMD ["node", "src/server.js"]

FROM app AS tests
COPY test ./test
CMD ["npm", "test"]
