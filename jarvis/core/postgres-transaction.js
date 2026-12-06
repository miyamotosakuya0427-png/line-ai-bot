"use strict";

function createPostgresTransactionRunner(pool) {
  if (!pool || typeof pool.connect !== "function") throw new Error("PostgreSQL pool is required");
  const activeClients = new WeakSet();
  async function withTransaction(callback) {
    if (typeof callback !== "function") throw new Error("Transaction callback is required");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      activeClients.add(client);
      const result = await callback(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch {}
      throw error;
    } finally {
      activeClients.delete(client);
      client.release();
    }
  }
  return Object.freeze({
    withTransaction,
    isTransactionClient(client) {
      return Boolean(client && typeof client === "object" && activeClients.has(client));
    }
  });
}

module.exports = { createPostgresTransactionRunner };
