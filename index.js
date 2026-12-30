import passkeyRoutes from './routes/passkeys.js';
import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import { syncSchema } from "./db/schema.js";
import authRoutes from "./routes/auth.js";
import transactionRoutes from "./routes/transactions.js";
import accountRoutes from "./routes/accounts.js";
import loanRoutes from "./routes/loans.js";
import categoryRoutes from "./routes/categories.js";
import savingsGoalsRoutes from "./routes/savings-goals.js";
import statsRoutes from "./routes/stats.js";
import settingsRoutes from "./routes/settings.js";
import budgetsRoutes from "./routes/budgets.js";
import aiRoutes from "./routes/ai.js";
import adminRoutes from "./routes/admin.js";
import paymentsRoutes from "./routes/payments.js";
import couponsRoutes from "./routes/coupons.js";
import backupRoutes from "./routes/backup.js";
import { initRecurrenceCron } from "./workers/recurrenceCron.js";
import { initBackupCron } from "./workers/backupCron.js";

const app = express();
const PORT = process.env.PORT || 3002;

// Standard security headers (HSTS, X-Content-Type-Options, hides X-Powered-By, etc).
// CSP is left at helmet's default — this is a pure JSON API with no HTML views, so
// it has no effect on how the frontend renders, but costs nothing to include.
app.use(helmet());
app.use(compression());

// Render (and most PaaS hosts) sit behind a reverse proxy, so req.ip is the
// proxy's address unless we trust the first hop's X-Forwarded-For. Needed for
// per-IP rate limiting (routes/auth.js) to key off the real client, not the LB.
app.set('trust proxy', 1);

// Restrict cross-origin API access to known frontends. Requests with no Origin
// header (mobile TWA/webview shells, server-to-server calls, curl) are allowed
// through since CORS only governs browser-initiated cross-origin fetch/XHR.
const allowedOrigins = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || 'http://localhost:5173')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
}));
app.use(express.json({
  limit: "50mb",
  // Retained for webhook signature verification (routes/payments.js), which needs
  // the exact bytes Razorpay sent, not the re-serialized parsed object.
  verify: (req, res, buf) => { req.rawBody = buf; },
}));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// Health check
app.get("/api/health", async (req, res) => {
  const start = Date.now();
  let dbStatus = "unknown";
  let dbLatency = null;
  try {
    const { query } = await import("./db/index.js");
    await query("SELECT 1");
    dbStatus = "connected";
    dbLatency = `${Date.now() - start}ms`;
  } catch (err) {
    dbStatus = "unavailable";
  }
  res.status(dbStatus === "connected" ? 200 : 503).json({
    ok: dbStatus === "connected",
    message: "Finlyfe API is running",
    database: dbStatus,
    database_latency: dbLatency
  });
});

// Mount Routes
app.use("/api/auth", authRoutes);
app.use("/api/passkeys",passkeyRoutes);
app.use("/api/transactions", transactionRoutes);
app.use("/api/accounts", accountRoutes);
app.use("/api/loans", loanRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/savings-goals", savingsGoalsRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/budgets", budgetsRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/payments", paymentsRoutes);
app.use("/api/coupons", couponsRoutes);
app.use("/api/backup", backupRoutes);

// Start Server
async function startServer() {
  try {
    // Only attempt DB sync if DATABASE_URL is present
    if (process.env.DATABASE_URL) {
      await syncSchema();
      // Start background workers
      initRecurrenceCron();
      initBackupCron();
    } else {
      console.warn("⚠️ DATABASE_URL is not set. Database is not connected.");
    }

    app.listen(PORT, () => {
      console.log(`🚀 Finalyfe-Backend running on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
}

startServer();
