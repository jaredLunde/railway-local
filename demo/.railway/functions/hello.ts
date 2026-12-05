// Source of the `hello` function. Railway runs it with Bun on the function
// image; the file is base64-encoded into the service's start command.
export default {
  fetch: () =>
    Response.json({
      message: "hello from a Railway Function",
      service: process.env.RAILWAY_SERVICE_NAME,
      privateDomain: process.env.RAILWAY_PRIVATE_DOMAIN,
      at: new Date().toISOString(),
    }),
};
