import { defineRailway, image, mysql, project, service } from "railway/iac";

// Covers what the demo project does not: MySQL, a plain image service on a
// custom domain, a Dockerfile build, and a variable with dollar signs that
// Compose must not interpolate.
export default defineRailway(() => {
  const sql = mysql("mysql");

  const site = service("site", {
    source: image("nginx:1.27-alpine"),
    domains: [{ domain: "site.example.com", port: 80 }],
  });

  const probe = service("probe", {
    root: "probe",
    env: {
      MYSQL_URL: sql.env.MYSQL_URL,
      SITE_URL: "http://${{site.RAILWAY_PRIVATE_DOMAIN}}:80",
      PRICE: "costs $5, not ${HOME}",
    },
  });

  return project("fixture-stack", { resources: [site, probe, sql] });
});
