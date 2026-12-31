// server.js の子プロセスに読み込ませ、外部APIへは一切接続しない
const mode = process.env.MOCK_MODE;
global.fetch = async (url, options) => {
  const target = String(url).includes("openai") ? "openai" : "line";
  process.send({ target, body: JSON.parse(options.body) });
  if (target === "openai") {
    if (mode === "network") {
      throw Object.assign(new TypeError("SECRET-NETWORK"), { cause: { code: "ECONNRESET" } });
    }
    if (mode === "openai-error") {
      return Response.json({ error: { message: "SECRET-UPSTREAM", code: "rate_limit_exceeded" } }, { status: 429 });
    }
    if (mode === "no-text") {
      return Response.json({ status: "incomplete", output: [], note: "SECRET-UPSTREAM" });
    }
    return Response.json({ output_text: "SECRET-REPLY" });
  }
  if (mode === "line-error") return new Response("SECRET-UPSTREAM", { status: 400 });
  return new Response('{"note":"SECRET-UPSTREAM"}', { status: 200 });
};
