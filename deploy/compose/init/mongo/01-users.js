// Runs once on first init (before the replica set is initiated). PROJECT.md §5.7.3.
const admin = db.getSiblingDB("admin");
admin.createUser({ user: "svc_events", pwd: process.env.MONGO_SVC_EVENTS_PASSWORD,
  roles: [{ role: "readWrite", db: "aegispulse_events" }] });
admin.createUser({ user: "mig_events", pwd: process.env.MONGO_MIG_EVENTS_PASSWORD,
  roles: [{ role: "readWrite", db: "aegispulse_events" }, { role: "dbAdmin", db: "aegispulse_events" }] });
admin.createUser({ user: "backup", pwd: process.env.MONGO_BACKUP_PASSWORD, roles: [{ role: "backup", db: "admin" }] });
// LibreDB Studio viewer (ADR-0021): read-only on the events DB. Cluster only (password from Infisical).
if (process.env.MONGO_STUDIO_PASSWORD) {
  admin.createUser({ user: "studio_reader", pwd: process.env.MONGO_STUDIO_PASSWORD,
    roles: [{ role: "read", db: "aegispulse_events" }] });
  print("mongo init: studio_reader created");
}
print("mongo init: users created");
