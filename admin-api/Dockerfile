# admin-api (P3) + admin-ui build (P4). Build context: repository root
#   docker compose build admin-api   (compose: context ., dockerfile admin-api/Dockerfile)

FROM node:22-alpine AS ui
WORKDIR /build
COPY admin-ui/package.json admin-ui/package-lock.json ./
RUN npm ci
COPY admin-ui/ ./
RUN npm run build

FROM python:3.12-alpine
WORKDIR /app
RUN pip install --no-cache-dir psycopg2-binary==2.9.10
# docker-cli: lets ops.py's restart/rebuild actions drive the host's Docker Engine over the
# socket mounted at /var/run/docker.sock (docker-compose.yml). docker-cli-compose: `docker compose`
# subcommand (rebuild runs it in a helper container started from this same image); docker-cli-buildx:
# BuildKit client for `compose up --build`.
RUN apk add --no-cache docker-cli docker-cli-compose docker-cli-buildx
COPY admin-api/server.py admin-api/ingestor.py admin-api/api.py admin-api/ops.py ./
COPY --from=ui /build/dist ./static
ENV STATIC_DIR=/app/static
EXPOSE 8080
CMD ["python", "-u", "server.py"]
