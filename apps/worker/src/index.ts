import { APP_NAME } from "@ai-chat-app/shared";
import { Hono } from "hono";

export const app = new Hono();

app.get("/health", (c) => {
  return c.json({
    status: "ok",
    service: `${APP_NAME}-worker`,
  });
});

export default app;
