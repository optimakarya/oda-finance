require("dotenv").config();
const path = require("path");
const express = require("express");
const cookieParser = require("cookie-parser");
const { initPool, closePool, getDbStatus } = require("./db/pool");
const { migrateAndSeed } = require("./db/migrate");

async function createApp() {
  await initPool();
  await migrateAndSeed();

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use(express.json({
    limit: "10mb",
    verify: (req, res, buf) => {
      req.rawBody = buf ? buf.toString("utf8") : "";
    }
  }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  // Production security headers
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (req.secure) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });

  // Lightweight public health check for Docker / Load Balancer / Uptime monitor
  app.get("/health", (req, res) => {
    const db = getDbStatus();
    res.json({
      ok: Boolean(db.connected),
      dbMode: db.mode,
      uptimeSeconds: Math.round(process.uptime())
    });
  });

  const apiRouter = require("./routes/api");
  app.post("/webhook", apiRouter.handleInboundCodWebhook);
  app.post("/webhook/mengantar", apiRouter.handleInboundCodWebhook);
  app.use("/api", apiRouter);
  app.use(express.static(path.resolve(__dirname, "../public"), {
    etag: true,
    maxAge: 0,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache")
  }));
  app.get(/^\/(?!api).*/, (req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.resolve(__dirname, "../public/index.html"));
  });
  return app;
}

if (require.main === module) {
  createApp()
    .then((app) => {
      const host = process.env.HOST || "0.0.0.0";
      const port = Number(process.env.PORT) || 4100;
      const server = app.listen(port, host, () => {
        const db = getDbStatus();
        const displayHost = host === "0.0.0.0" ? "localhost" : host;
        console.log(`\n✅ ODA Finance Dashboard berjalan di http://${displayHost}:${port}`);
        console.log(`   Database : ${db.mode} (${db.host}/${db.database})`);
        console.log(`   Mode     : ${process.env.NODE_ENV || "development"}`);

        if (process.env.NODE_ENV === "production") {
          const jwtSecret = process.env.JWT_SECRET || "";
          if (!jwtSecret || jwtSecret.length < 24 || jwtSecret.includes("ganti_dengan") || jwtSecret.includes("change_me")) {
            console.warn("⚠️  [SECURITY] JWT_SECRET belum diganti atau terlalu pendek (<24 karakter)! Segera atur di .env.");
          }
          if (db.mode !== "postgresql") {
            console.warn("⚠️  [DATABASE] Berjalan dalam mode in-memory di production! Isi DATABASE_URL agar data permanen.");
          }
        }
      });

      server.on("error", (err) => {
        if (err && err.code === "EADDRINUSE") {
          console.error(`❌ Port ${port} sudah digunakan proses lain (EADDRINUSE). Hentikan proses lama pada port ${port} lalu jalankan ulang.`);
        } else {
          console.error("❌ HTTP server error:", err);
        }
        closePool().finally(() => process.exit(1));
      });

      let shuttingDown = false;
      const gracefulShutdown = async (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n🛑 Menerima ${signal}, menutup server dengan aman...`);
        const forceTimer = setTimeout(() => process.exit(1), 10000);
        forceTimer.unref();
        server.close(async () => {
          await closePool();
          console.log("✅ Server & koneksi database ditutup bersih.");
          process.exit(0);
        });
        if (typeof server.closeIdleConnections === "function") {
          server.closeIdleConnections();
        }
      };

      process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
      process.on("SIGINT", () => gracefulShutdown("SIGINT"));
    })
    .catch((err) => {
      console.error("Gagal menjalankan server:", err);
      process.exit(1);
    });
}

module.exports = { createApp };
