
FROM node:20-bookworm-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
COPY scripts ./scripts

RUN npm install

COPY . .

CMD ["npm", "start"]
