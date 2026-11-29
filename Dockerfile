FROM node:24-slim
# ffmpeg sistem sebagai cadangan kalau binary ffmpeg-static gagal didownload
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "bot.js"]
