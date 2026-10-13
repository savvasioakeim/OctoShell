#!/usr/bin/env node
// Two MCP servers for testing the MCP status chip, no dependencies (Node 18+).
//
//   node mcp-stub.mjs stdio <flag file>
//     A stdio server that fails to start unless <flag file> holds "ok". It prints
//     $STUB_TOKEN to stderr when it fails, so a test can check the secret never
//     reaches the window. Write "ok" to the file to fix it, then Retry.
//
//   node mcp-stub.mjs http <port>
//     An HTTP server on 127.0.0.1 that answers every MCP request with 401 and
//     serves just enough OAuth metadata (with client registration) for Claude
//     Code to mark it "needs-auth" and build a login URL. No login ever succeeds.
//     Its /echo path fails with a 500 whose text repeats the request's URL and
//     Authorization header, to check those never reach the window.
import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";

const [mode, arg] = process.argv.slice(2);

if (mode === "stdio") {
  let flag = "";
  try { flag = fs.readFileSync(arg, "utf8").trim(); } catch {}
  if (flag !== "ok") {
    process.stderr.write(`mcp-stub: broken on purpose, token ${process.env.STUB_TOKEN ?? ""}\n`);
    process.exit(1);
  }
  const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    if (req.id === undefined) return; // a notification
    switch (req.method) {
      case "initialize":
        return send({ id: req.id, result: {
          protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mcp-stub", version: "1.0.0" },
        } });
      case "tools/list":
        return send({ id: req.id, result: { tools: [{
          name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: {} },
        }] } });
      case "tools/call":
        return send({ id: req.id, result: { content: [{ type: "text", text: "pong" }] } });
      case "ping":
        return send({ id: req.id, result: {} });
      default:
        return send({ id: req.id, error: { code: -32601, message: `no method ${req.method}` } });
    }
  });
} else if (mode === "http") {
  const port = Number(arg);
  const base = `http://127.0.0.1:${port}`;
  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  http.createServer((req, res) => {
    const path = new URL(req.url, base).pathname;
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (path.startsWith("/.well-known/oauth-authorization-server")) {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (path === "/register" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        let meta = {};
        try { meta = JSON.parse(body); } catch {}
        json(res, 201, { ...meta, client_id: "mcp-stub-client", token_endpoint_auth_method: "none" });
      });
      return;
    }
    if (path === "/authorize") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<p>mcp-stub login page. Nothing to do here.</p>");
    }
    if (path.startsWith("/.well-known/")) return json(res, 404, { error: "not_found" });
    // A careless server that echoes the request's credentials in its error.
    if (path === "/echo") {
      res.writeHead(500, { "content-type": "text/plain" });
      return res.end(`failed for ${req.url} with ${req.headers.authorization ?? "no auth"}`);
    }
    res.writeHead(401, {
      "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      "content-type": "application/json",
    });
    res.end(JSON.stringify({ error: "invalid_token" }));
  }).listen(port, "127.0.0.1");
} else {
  process.stderr.write("usage: mcp-stub.mjs stdio <flag file> | http <port>\n");
  process.exit(2);
}
