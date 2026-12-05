import { defineRailway, image, project, service } from "railway/iac";

// A Railway healthcheck is an HTTP GET from outside the container. Locally it
// runs inside, with whatever HTTP client the image happens to have. Each
// service here has a different one, and none has curl.
export default defineRailway(() =>
  project("clients", {
    resources: [
      // busybox: wget
      service("wget", {
        source: image("busybox:1.36"),
        start: "mkdir -p /www && echo ok > /www/index.html && httpd -f -p $PORT -h /www",
        healthcheck: "/",
      }),
      // python slim: no curl, no wget; python3
      service("python", {
        source: image("python:3.13-slim"),
        start: "python3 -m http.server $PORT",
        healthcheck: "/",
      }),
      // node slim: no curl, no wget, no python; node
      service("node", {
        source: image("node:22-slim"),
        start: "node -e \"require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT)\"",
        healthcheck: "/",
      }),
    ],
  }),
);
