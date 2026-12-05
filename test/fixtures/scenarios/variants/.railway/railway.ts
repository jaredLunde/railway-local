import { defineRailway, image, project, service } from "railway/iac";

// One file, different shapes per environment, to test what `up` does when a
// service leaves the file or a service is meant to run once.
export default defineRailway(ctx => {
  const keeper = service("keeper", { source: image("busybox:1.36"), start: "sleep 600" });
  const extra = service("extra", { source: image("busybox:1.36"), start: "sleep 600" });
  const once = service("once", {
    source: image("busybox:1.36"),
    start: "echo did the work once",
    deploy: { restartPolicyType: "NEVER" },
  });
  const resources = ctx.isEnvironment("two") ? [keeper, extra] : ctx.isEnvironment("once") ? [keeper, once] : [keeper];
  return project("variants", { resources });
});
