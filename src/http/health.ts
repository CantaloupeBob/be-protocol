import { createServer, type Server } from "node:http";

/** Minimal internal health endpoint: `GET /health` returns whatever `snapshot` reports. */
export function startHealthServer(port: number, snapshot: () => unknown): Server {
  return createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(snapshot()));
      return;
    }
    res.writeHead(404).end();
  }).listen(port);
}
