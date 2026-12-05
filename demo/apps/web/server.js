import { readFileSync } from "node:fs";
import { createServer } from "node:http";

// Serves one page. The page talks to the API from the browser, at the URL the
// IaC file gives this service as API_URL.
const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const config = JSON.stringify({
  apiUrl: process.env.API_URL ?? "",
  service: process.env.RAILWAY_SERVICE_NAME ?? "web",
  environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? "unknown",
});

const server = createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  response
    .writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
    .end(page.replace("__CONFIG__", config));
});

server.listen(Number(process.env.PORT ?? 8080), "::", () => {
  console.log(`web listening on ${server.address().port}, API at ${process.env.API_URL}`);
});
