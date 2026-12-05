import { defineRailway, image, project, service } from "railway/iac";

// The service exits non-zero every time it starts.
export default defineRailway(() =>
  project("crash-loop", {
    resources: [service("crash", { source: image("busybox:1.36"), start: "echo 'fatal: cannot open config'; exit 3" })],
  }),
);
