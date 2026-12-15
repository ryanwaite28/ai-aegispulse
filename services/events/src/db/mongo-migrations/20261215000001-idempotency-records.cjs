// §7.6 idempotency_records (NFR-02, Phase 17 "HTTP idempotency on every mutation"): the Events service's
// Idempotency-Key store. _id is "{tenantId|-}|{caller}|{scope}|{key}" (unique by construction); records expire 24 h after the
// answer was stored (TTL on expireAt). Forward-only (ADR-0005).
module.exports = {
  async up(db) {
    await db.createCollection("idempotency_records", {
      validator: {
        $jsonSchema: {
          bsonType: "object",
          required: ["_id", "scope", "key", "requestSha256", "status", "claimedUntil", "createdAt", "expireAt"],
          properties: {
            _id: { bsonType: "string", maxLength: 400 },
            tenantId: { bsonType: ["string", "null"] },
            scope: { bsonType: "string", maxLength: 64 },
            key: { bsonType: "string", minLength: 1, maxLength: 128 },
            requestSha256: { bsonType: "string", pattern: "^[0-9a-f]{64}$" },
            status: { enum: ["PENDING", "DONE"] },
            claimedUntil: { bsonType: "date" },
            createdAt: { bsonType: "date" },
            expireAt: { bsonType: "date" },
          },
        },
      },
      validationLevel: "strict",
    });
    await db
      .collection("idempotency_records")
      .createIndexes([{ key: { expireAt: 1 }, name: "ttl_expire_at", expireAfterSeconds: 0 }]);
  },

  async down() {
    throw new Error("forward-only migrations (ADR-0005): write a new migration instead");
  },
};
