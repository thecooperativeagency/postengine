import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { startMissedSlotRescheduler } from "./missed-slot-reschedule";
import { startPublishPoller } from "./zernio-publisher";
import { DATABASE_PATH, storage } from "./storage";
import { dashboardAuthProblems, requireDashboardPassword, setDashboardDealerships } from "./dashboard-auth";
import { getPublicMediaDir, PUBLIC_MEDIA_ROUTE_PREFIX } from "./public-media";
import { handleAdminImport } from "./admin-import";
import { driveScanEnabled, publishEnabled } from "./publish-switch";
import { optionalEnvUnset, productionEnvProblems } from "./required-env";
import { driveConfigWarning } from "./drive-scanner";
import fs from "fs";
// Load .env manually
import { readFileSync } from "fs";
try {
  const envFile = readFileSync(new URL('../.env', import.meta.url), 'utf-8');
  for (const line of envFile.split('\n')) {
    const [key, ...vals] = line.split('=');
    if (key && vals.length && !process.env[key.trim()]) {
      process.env[key.trim()] = vals.join('=').trim();
    }
  }
} catch {}

const app = express();
app.set("trust proxy", 1);
const httpServer = createServer(app);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.get("/api/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "postengine" });
});

// Before body parsers so a multi-gigabyte tar.gz is not buffered.
app.post("/api/admin/import", (req, res) => {
  void handleAdminImport(req, res);
});

app.use(
  express.json({
    limit: "40mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));
app.use(PUBLIC_MEDIA_ROUTE_PREFIX, (req, res, next) => {
  const dir = getPublicMediaDir();
  fs.mkdirSync(dir, { recursive: true });
  express.static(dir, { index: false, dotfiles: "deny", fallthrough: false })(req, res, next);
});
// Hub link target. Cloudflare Access guards this one path, so a visit here signs the owner in
// (CF_Authorization cookie) and the dashboard then skips the PIN. Everyone else is unaffected.
app.get("/sso", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.redirect(302, "/");
});
app.use((req, res, next) => {
  requireDashboardPassword(req, res, next).catch(next);
});

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  setDashboardDealerships(storage.getDealerships());
  const problems = [...productionEnvProblems(), ...dashboardAuthProblems()];
  if (problems.length) {
    console.error(`Refusing to start. Missing or invalid production settings: ${problems.join(", ")}`);
    process.exit(1);
  }
  const optional = optionalEnvUnset();
  if (optional.length) {
    console.error(`Optional settings not set: ${optional.join(", ")}`);
  }
  if (!process.env.TELEGRAM_BOT_TOKEN?.trim() || !process.env.TELEGRAM_CHAT_ID?.trim()) {
    console.error("Telegram notifications are off");
  }
  if (!publishEnabled()) {
    console.error("Publishing is off (PUBLISH_ENABLED is not true). The 60s publish loop will not run.");
  }
  if (!driveScanEnabled()) {
    console.error("Drive scan is off (DRIVE_SCAN_ENABLED is not true). POST /api/drive/scan will not ingest.");
  }
  const driveWarning = driveConfigWarning();
  if (driveWarning) console.error(driveWarning);

  await registerRoutes(httpServer, app);

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    console.error("Internal Server Error:", err);

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ message });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0", // Listen on all interfaces including Tailscale
    },
    () => {
      log(`serving on port ${port}`);
      log(`using sqlite database at ${DATABASE_PATH}`, "storage");
      startMissedSlotRescheduler();
      startPublishPoller(); // Start Zernio publish poller
    },
  );
})();
