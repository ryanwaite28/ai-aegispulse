# Flyway runner for every PostgreSQL schema (ADR-0005). Used by `make migrate` locally and as the pre-rollout Job in dev/prod.
# Slim build (NFR-15): the official image ships every JDBC driver Flyway supports in one 282 MB layer (256 MB compressed),
# which Cloudflare's 100 MB request cap rejects on push (pipeline 82). Same Flyway release and the same Temurin 21 JRE
# base the official image uses; only the Flyway CLI/lib and the PostgreSQL driver are kept.
FROM flyway/flyway:11.20.3-alpine AS flyway

FROM eclipse-temurin:21.0.9_10-jre-alpine-3.22
RUN apk add --no-cache bash
COPY --from=flyway /flyway/flyway /flyway/README.txt /flyway/
COPY --from=flyway /flyway/conf/ /flyway/conf/
COPY --from=flyway /flyway/lib/ /flyway/lib/
COPY --from=flyway /flyway/licenses/ /flyway/licenses/
COPY --from=flyway /flyway/drivers/postgresql-42.7.2.jar /flyway/drivers/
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
