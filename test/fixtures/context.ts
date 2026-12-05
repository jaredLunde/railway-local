import { defineRailway, image, project, service } from "railway/iac";

// A file that branches on the environment it is evaluated as.
export default defineRailway(ctx =>
  project("context", {
    resources: [
      service("web", {
        source: image("nginx:1.27-alpine"),
        replicas: ctx.isEnvironment("production") ? 4 : 1,
        env: { COMMAND: String(ctx.command) },
      }),
    ],
  }),
);
