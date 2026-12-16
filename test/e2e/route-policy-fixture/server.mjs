import http from "node:http";

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
let sequence = 0;

http.createServer((request, response) => {
  if (request.method !== "GET" || !["/health", "/members"].includes(request.url ?? "")) {
    response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    response.end('{"ok":false,"error":"Not found"}\n');
    return;
  }
  sequence += 1;
  response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify({ ok: true, path: request.url, sequence }) + "\n");
}).listen(port, "0.0.0.0");
