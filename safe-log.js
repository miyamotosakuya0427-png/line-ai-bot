"use strict";

// Error names and codes can come from outside this program, so only known
// values are logged. Anything else could carry private text.
const NAMES = new Set(["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "AbortError", "TimeoutError"]);
const OPENAI_CODES = new Set([
  "insufficient_quota", "rate_limit_exceeded", "invalid_api_key", "model_not_found",
  "context_length_exceeded", "server_error", "invalid_request_error"
]);

const known = (values, value) => typeof value === "string" && values.has(value) ? value : "unknown";

const errorName = (error) => known(NAMES, error?.name);

async function openAIErrorCode(response) {
  try {
    const { error } = await response.json();
    const code = known(OPENAI_CODES, error?.code);
    return code === "unknown" ? known(OPENAI_CODES, error?.type) : code;
  } catch {
    return "unknown";
  }
}

module.exports = { errorName, openAIErrorCode };
