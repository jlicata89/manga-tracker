import { buildApp } from "./app";
const app = await buildApp();
await app.listen({ port: 3001, host: "0.0.0.0" });
process.once("SIGTERM", () => app.close());
process.once("SIGINT", () => app.close());
