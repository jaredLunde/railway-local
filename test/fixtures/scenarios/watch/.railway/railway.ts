import { defineRailway, project, service } from "railway/iac";

// A one-file site, for `up --watch`: edit site/index.html and the service is
// rebuilt and replaced.
export default defineRailway(() =>
  project("watch", { resources: [service("site", { root: "site", healthcheck: "/", env: { PORT: "8080" } })] }),
);
