# PLACEHOLDER admin-api. P3 replaces this directory with the real ingestor,
# REST API and admin-ui build. It exists so `docker compose up` is healthy
# and the proxy, smoke tests and web-server log source work from day one.
FROM python:3.12-alpine
WORKDIR /app
<<<<<<< HEAD
RUN pip install --no-cache-dir psycopg2-binary
COPY server.py ingestor.py api.py .
=======
COPY server.py .
>>>>>>> origin/main
EXPOSE 8080
CMD ["python", "-u", "server.py"]
