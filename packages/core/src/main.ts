import { Db } from "./database.ts";
import { recoverRuns } from "./chat.ts";
import { tickDirect } from "./direct.ts";
import { requiredSecret, secret } from "./credentials.ts";
import { modelSelection } from "./model.ts";
import { Runner } from "./runner.ts";
import { dispatchDue } from "./schedules.ts";
import { app } from "./server.ts";
import { telegramFromEnv } from "./telegram.ts";
import { VirtualClient } from "./tools.ts";

const apiToken = requiredSecret("KICK_API_TOKEN");
const browserToken = secret("KICK_BROWSER_TOKEN");
const bridgeToken = requiredSecret("KICK_BRIDGE_TOKEN");
const virtualToken = requiredSecret("KICK_VIRTUAL_TOKEN");
const tokens = browserToken
  ? [apiToken, browserToken, bridgeToken, virtualToken]
  : [apiToken, bridgeToken, virtualToken];
if (new Set(tokens).size !== tokens.length || tokens.some((value) => value.length < 24)) {
  throw new Error("Configure distinct Kick tokens of at least 24 characters");
}

const db = new Db(process.env.KICK_DATABASE ?? ".kick/kick.db");
const models = modelSelection(db);
const virtual = new VirtualClient(process.env.KICK_VIRTUAL_URL ?? "http://127.0.0.1:4312", virtualToken);
const telegram = telegramFromEnv(db, (input) => models.driver()(input));
const runner = new Runner(db, models, virtual, telegram?.draftFor.bind(telegram));
const server = app({
  db,
  virtual,
  apiToken,
  bridgeToken,
  browserToken,
  models,
});

server.listen(Number(process.env.KICK_WORKER_PORT ?? 4311), process.env.KICK_WORKER_BIND ?? "127.0.0.1", () => {
  recoverRuns(db);
  dispatchDue(db, true);
  tickDirect(db);
  telegram?.start();
  setInterval(() => {
    try {
      runner.tick();
    } catch (error) {
      console.error("Runner tick failed", error);
    }
  }, 160);
  setInterval(() => {
    try {
      dispatchDue(db);
      tickDirect(db);
    } catch (error) {
      console.error("Background dispatch failed", error);
    }
  }, 500);
});
