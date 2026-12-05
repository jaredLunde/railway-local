import { defineRailway, image, project, service } from "railway/iac";

// Answers its healthcheck only after 25 seconds, with a healthcheck timeout
// of 5: too slow for its own setting, fine for anyone willing to wait.
export default defineRailway(() =>
  project("slow-start", {
    resources: [
      service("web", {
        source: image("nginx:1.27-alpine"),
        start: `echo "warming up for 25 seconds"; sleep 25; echo "serving now"; exec nginx -g "daemon off;"`,
        healthcheck: "/",
        healthcheckTimeout: 5,
        env: { PORT: "80" },
      }),
    ],
  }),
);
