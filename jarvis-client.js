"use strict";
// Calls the JARVIS server on behalf of the LINE bot.
const { errorName } = require("./safe-log");

const TIMEOUT_MS = 40_000;

function isConfigured() {
  return Boolean(process.env.JARVIS_BASE_URL && process.env.JARVIS_LINE_BOT_TOKEN);
}

// "result" is null unless JARVIS confirmed the request, so callers must treat
// null as "not confirmed" rather than "failed".
async function callJarvis(path, body) {
  let status = 0;
  try {
    const response = await fetch(new URL(path, process.env.JARVIS_BASE_URL), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.JARVIS_LINE_BOT_TOKEN
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    status = response.status;
    if (response.ok) return { status, result: await response.json() };
  } catch (error) {
    console.error("JARVIS request failed", { path, name: errorName(error) });
  }
  console.error("JARVIS request was not completed", { path, status });
  return { status, result: null };
}

module.exports = { callJarvis, isConfigured };
