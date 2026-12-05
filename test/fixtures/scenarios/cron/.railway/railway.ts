import { defineRailway, image, project, service } from "railway/iac";

// A cron service on the shortest schedule cron allows, and one that fails.
export default defineRailway(() =>
  project("cron", {
    resources: [
      service("tick", {
        source: image("busybox:1.36"),
        start: "echo tick at $(date -u +%H:%M:%S)",
        deploy: { cronSchedule: "* * * * *", restartPolicyType: "NEVER" },
      }),
      service("fails", {
        source: image("busybox:1.36"),
        start: "echo about to fail; exit 5",
        deploy: { cronSchedule: "0 0 1 1 *", restartPolicyType: "NEVER" },
      }),
    ],
  }),
);
