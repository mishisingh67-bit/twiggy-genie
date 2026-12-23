FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ENV PORT=8080 DB_PATH=/data/twiggy.db NODE_NO_WARNINGS=1
CMD ["npx","tsx","src/server.ts"]
