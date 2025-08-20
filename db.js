// db.js
import sql from "mssql";
import dotenv from "dotenv";
dotenv.config();

const dbConfig = {
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  server: process.env.DB_SERVER,
  database: process.env.DB_NAME,
  port: parseInt(process.env.DB_PORT || "1433", 10),
  options: { encrypt: false, trustServerCertificate: true },
};

const pool = new sql.ConnectionPool(dbConfig);
const poolConnect = pool.connect()
  .then(() => console.log("✅ Connected to SQL Server"))
  .catch((err) => console.error("❌ DB connection failed:", err.message));

export { sql, pool, poolConnect };
