import { defineRailway, project, service } from "railway/iac";

// The build fails. `up` must stop there, say which service, and start nothing.
export default defineRailway(() => project("failing-build", { resources: [service("app", { root: "app" })] }));
