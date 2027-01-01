"use strict";
// People who may use the LINE bot. Only the owner issues and stops them. The code is
// shown once; the sheet keeps only a keyed hash of it.
const crypto = require("node:crypto");

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 letters, none that look alike
const CODE_LENGTH = 10;
const CODE_TTL_MS = 24 * 60 * 60 * 1000;
const LINE_ID = /^U[0-9a-f]{32}$/i;

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const hash = (code, secret) => crypto.createHmac("sha256", secret).update("line-access:" + code).digest("hex");

// Always has a letter: the LINE bot tells a code from a number by it.
function newCode(randomBytes = crypto.randomBytes) {
  for (;;) {
    const code = [...randomBytes(CODE_LENGTH)].map((byte) => ALPHABET[byte & 31]).join("");
    if (/[A-Z]/.test(code)) return code;
  }
}

function readName(name) {
  const text = typeof name === "string" ? name.trim() : "";
  if (!text || text.length > 30 || /[\u0000-\u001f\u007f]/.test(text)) throw fail(400, "Invalid name");
  return text;
}

async function handleAccess({ action, input, callSheets, ownerUserId, secret, now = () => new Date() }) {
  const lineUserId = input?.lineUserId;
  if (typeof lineUserId !== "string" || !LINE_ID.test(lineUserId)) throw fail(400, "Invalid LINE user ID");

  if (action === "check") {
    const { allowed } = await callSheets("checkLineAccess", { lineUserId });
    return { ok: true, allowed: allowed === true };
  }
  if (action === "redeem") {
    const code = typeof input.code === "string" ? input.code.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
    if (code.length !== CODE_LENGTH) return { ok: true, allowed: false };
    const { allowed } = await callSheets("redeemLineAccess", { lineUserId, codeHash: hash(code, secret) });
    return { ok: true, allowed: allowed === true };
  }

  if (!LINE_ID.test(ownerUserId || "")) throw fail(503, "The owner is not configured");
  if (lineUserId !== ownerUserId) throw fail(403, "Owner only");
  if (action === "list") {
    const { users } = await callSheets("listLineAccess");
    return { ok: true, users };
  }
  const name = readName(input.name);
  if (action === "stop") {
    const { stopped } = await callSheets("stopLineAccess", { name });
    return { ok: true, stopped: stopped === true };
  }
  if (action !== "issue") throw fail(404, "Not found");
  const code = newCode();
  const { issued, reason } = await callSheets("issueLineAccess", {
    name, codeHash: hash(code, secret), expiresAt: new Date(now().getTime() + CODE_TTL_MS).toISOString()
  });
  return issued === true ? { ok: true, code: code.slice(0, 5) + "-" + code.slice(5) } : { ok: true, reason: reason || "" };
}

module.exports = { handleAccess, newCode };
