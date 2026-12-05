import { defineRailway } from "railway/iac";

// The program throws while it is evaluated.
export default defineRailway(() => {
  throw new Error("boom from the config file");
});
