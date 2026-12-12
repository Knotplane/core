import http from "node:http";

const port = Number.parseInt(process.env.PORT ?? "3000", 10);

http.createServer(async (request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    response.end('{"ok":true}\n');
    return;
  }
  if (request.method !== "GET" || request.url !== "/") {
    response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    response.end('{"ok":false,"error":"Not found"}\n');
    return;
  }
  try {
    const result = await fetch(new URL("/", process.env.BACKEND));
    const body = await result.text();
    response.writeHead(result.status, { "content-type": result.headers.get("content-type") ?? "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(body);
  } catch {
    response.writeHead(503, { "content-type": "application/json; charset=utf-8" });
    response.end('{"ok":false,"error":"Backend is unavailable"}\n');
  }
}).listen(port, "0.0.0.0");
