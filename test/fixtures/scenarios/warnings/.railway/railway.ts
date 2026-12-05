import { defineRailway, image, preserve, project, service } from "railway/iac";

// Nothing here is fatal: a preserve() secret with no local value, a
// reference to a resource that does not exist and a shared variable nobody
// set. `up` succeeds and names each one.
export default defineRailway(ctx =>
  project("warnings", {
    resources: [
      service("app", {
        source: image("busybox:1.36"),
        start: "sleep 600",
        env: {
          API_KEY: preserve(),
          GHOST_URL: "http://${{nobody.RAILWAY_PRIVATE_DOMAIN}}",
          TEAM_TOKEN: ctx.shared.TEAM_TOKEN,
          FINE: "yes",
        },
      }),
    ],
  }),
);
