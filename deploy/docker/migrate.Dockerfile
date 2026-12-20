# Flyway runner for every PostgreSQL schema (ADR-0005). Used by `make migrate` locally and as the pre-rollout Job in dev/prod.
# Slim build (NFR-15): the official image ships every JDBC driver Flyway supports in one 282 MB layer (256 MB compressed),
# which Cloudflare's 100 MB request cap rejects on push (pipeline 82). Only the Flyway CLI/lib and the PostgreSQL driver
# are kept.
# Flyway 13 (2026-12-02): 11.20.3, the last 11.x, carried fixable HIGH/CRITICAL findings in its bundled Jackson, Netty
# and PostgreSQL driver jars plus its Alpine/Temurin 21 base (scan:images, pipeline 112). Flyway 13 runs on Java 25, so
# the runtime is the Temurin 25 JRE the registry and cases images already use (shared layers, 0 fixable HIGH).
FROM flyway/flyway:13.12.2-alpine AS flyway
# The NoSQL plugins (nc-*: MongoDB, Cassandra, Couchbase, SQLite) load at startup and need drivers this slim image does
# not ship (NoClassDefFoundError org/bson/...); AegisPulse migrates PostgreSQL only.
USER root
RUN rm -f /flyway/lib/flyway/flyway-database-nc-*.jar

FROM eclipse-temurin:25-jre-noble
# OS security fixes released after the base tag was built (pipeline 190: glibc CVE-2026-136270), as the other images do.
# Pipeline 241: shadow (login, passwd) CVE-2026-150246 fixed upstream after the last build (this line rebuilds it).
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
COPY --from=flyway /flyway/flyway /flyway/README.txt /flyway/
COPY --from=flyway /flyway/conf/ /flyway/conf/
COPY --from=flyway /flyway/lib/ /flyway/lib/
COPY --from=flyway /flyway/licenses/ /flyway/licenses/
COPY --from=flyway /flyway/drivers/postgresql-42.7.14.jar /flyway/drivers/
ENV PATH="/flyway:${PATH}"
WORKDIR /flyway
COPY services/ingestion/db/migrations/ /flyway/sql/ingestion/
COPY services/files/db/migrations/ /flyway/sql/files/
COPY services/registry/src/main/resources/db/migration/ /flyway/sql/registry/
COPY services/cases/src/main/resources/db/migration/ /flyway/sql/cases/
COPY services/data-intel/db/migrations/ /flyway/sql/analytics/
COPY deploy/docker/migrate.sh /usr/local/bin/aegis-migrate
RUN chmod 0555 /usr/local/bin/aegis-migrate && chown -R 1000:1000 /flyway/sql
USER 1000
ENTRYPOINT ["/usr/local/bin/aegis-migrate"]
