import { defineRailway, image, project, service } from "railway/iac";

// The pre-deploy command exits 7. The service must not start.
export default defineRailway(() =>
  project("failing-predeploy", {
    resources: [
      service("job", {
        source: image("busybox:1.36"),
        preDeploy: "echo running migrations; echo 'migration 3 failed' >&2; exit 7",
        start: "sleep 600",
      }),
    ],
  }),
);
