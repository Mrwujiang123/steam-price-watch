FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js game-aliases.json ./
COPY public ./public

RUN mkdir -p /data && chown node:node /data

ENV NODE_ENV=production
ENV DATA_DIR=/data

USER node

EXPOSE 5178

CMD ["node", "server.js"]
