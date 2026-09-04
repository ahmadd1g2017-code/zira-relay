# wa-relay — cloud deployment image (Suga / Railway / Render / any OCI-compatible host)
FROM node:20-alpine
WORKDIR /app

ENV NODE_ENV=production

# Copy package files first for layer caching, then install (Baileys + libsignal 6.0.0 pure JS)
COPY package.json package-lock.json ./
RUN npm install --omit=dev

# Copy app source
COPY server.js ./

# WhatsApp session lives here. On Suga, mount a persistent volume at this path
# so the session survives redeploys (re-pair once and it stays connected).
VOLUME ["/app/auth_info"]

ENV PORT=3100
ENV HOST=0.0.0.0

EXPOSE 3100

CMD ["node", "server.js"]