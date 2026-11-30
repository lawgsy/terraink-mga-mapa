FROM mcr.microsoft.com/playwright:v1.50.0-noble

WORKDIR /app

RUN curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:${PATH}"

COPY package.json ./
RUN bun install

COPY index.ts ./

ENV PORT=3000
ENV TERRAINK_URL=http://terraink:80

EXPOSE 3000
CMD ["bun", "run", "index.ts"]