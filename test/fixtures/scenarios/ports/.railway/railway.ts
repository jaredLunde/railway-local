import { defineRailway, image, project, redis, service } from "railway/iac";

// Redis wants host port 6379. The test holds that port first.
export default defineRailway(() => {
  const cache = redis("cache");
  return project("ports", {
    resources: [
      cache,
      service("reader", { source: image("busybox:1.36"), start: "sleep 600", env: { PUBLIC: cache.env.REDIS_PUBLIC_URL } }),
    ],
  });
});
