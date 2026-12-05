import { defineRailway, image, project, service } from "railway/iac";

// The healthcheck path answers 404, so the service never becomes healthy.
export default defineRailway(() =>
  project("unhealthy", {
    resources: [
      service("web", {
        source: image("nginx:1.27-alpine"),
        healthcheck: "/does-not-exist",
        healthcheckTimeout: 6,
        env: { PORT: "80" },
      }),
    ],
  }),
);
