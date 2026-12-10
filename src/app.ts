import express, { type NextFunction, type Request, type Response } from "express";
import { topupsRouter } from "./topups";
import { transfersRouter } from "./transfers";
import { usersRouter } from "./users";
import { webhooksRouter } from "./webhooks";

export const app = express();

app.use(webhooksRouter);

app.use(express.json({ limit: "100kb" }));

app.use(usersRouter);
app.use(transfersRouter);
app.use(topupsRouter);

app.use((req, res) => {
  res.status(404).json({
    code: "NOT_FOUND",
    error: `No route for ${req.method} ${JSON.stringify(req.originalUrl)}`,
  });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const isJsonParseError =
    typeof error === "object" && error !== null && "type" in error && error.type === "entity.parse.failed";
  if (isJsonParseError) {
    res.status(400).json({ code: "INVALID_JSON", error: "Request body is not valid JSON" });
    return;
  }

  console.error(error);
  res.status(500).json({ code: "INTERNAL_ERROR", error: "Internal server error" });
});
