FROM mcr.microsoft.com/playwright:v1.50.0-noble

WORKDIR /app

COPY --from=oven/bun:1 /usr/local/bin/bun /usr/local/bin/bun

COPY package.json ./
RUN rm -f bun.lock && bun install && bun x playwright install chromium

COPY index.ts ./

ENV PORT=3000
ENV TERRAINK_URL=http://terraink:80

EXPOSE 3000
CMD ["bun", "run", "index.ts"]