// server.js
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import multer from "multer";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { sql, pool, poolConnect } from "./db.js";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import mammoth from "mammoth";

dotenv.config();
const app = express();
app.use(cors());
app.use(express.json());

// ensure uploads dir
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);

const upload = multer({ dest: uploadsDir });

/**
 * Extract structured fields from resume text
 */
function extractFields(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  // Candidate name → assume first line if looks like a name
  let name = null;
  if (lines.length > 0) {
    const firstLine = lines[0];
    if (!/email|phone|contact|curriculum vitae|resume/i.test(firstLine)) {
      name = firstLine.replace(/[^A-Za-z\s.]/g, "").trim();
      if (name.length < 2) name = null;
    }
  }

  // Email + phone
  const emailMatch = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const phoneMatch = text.match(/\+?\d[\d\s()-]{7,}/);

  // Education
  const educationMatches =
    text.match(
      /(Bachelor|Master|B\.?Tech|M\.?Tech|MBA|Ph\.?D|B\.?Sc|M\.?Sc|Diploma|Senior Secondary|Higher Secondary|Class\s?XII|Class\s?X|High School)[^\n]{0,100}/gi
    ) || [];

  // Skills
  let skills = null;
  const skillsSection = text.match(/skills?\s*[:\-]?\s*([\s\S]{0,400})/i);
  if (skillsSection) {
    skills = skillsSection[1]
      .split(/,|\n|•|-/)
      .map(s => s.trim())
      .filter(s => s && s.length < 40) // avoid junk sentences
      .join(", ");
  }

  // --- Experience Extraction ---
  let experienceMonths = 0;

  // Patterns like "2 years", "6 months"
  const expYearMatches = [...text.matchAll(/(\d+)\s+years?/gi)];
  expYearMatches.forEach(m => {
    experienceMonths += parseInt(m[1], 10) * 12;
  });
  const expMonthMatches = [...text.matchAll(/(\d+)\s+months?/gi)];
  expMonthMatches.forEach(m => {
    experienceMonths += parseInt(m[1], 10);
  });

  // Date ranges "Jan 2022 – Jun 2023"
  const dateRangeRegex = /([A-Za-z]{3,9})\s+(\d{4})\s*[-–]\s*([A-Za-z]{3,9})\s+(\d{4})/g;
  const months = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
  };
  let match;
  while ((match = dateRangeRegex.exec(text)) !== null) {
    const start = new Date(parseInt(match[2], 10), months[match[1].slice(0,3).toLowerCase()]);
    const end = new Date(parseInt(match[4], 10), months[match[3].slice(0,3).toLowerCase()]);
    const diffMonths = (end.getFullYear() - start.getFullYear()) * 12 +
                       (end.getMonth() - start.getMonth());
    if (diffMonths > 0) experienceMonths += diffMonths;
  }

  let experience = null;
  if (experienceMonths > 0) {
    if (experienceMonths >= 12) {
      experience = `${Math.floor(experienceMonths / 12)} yrs ${experienceMonths % 12} mos`;
    } else {
      experience = `${experienceMonths} mos`;
    }
  }

  return {
    name: name || null,
    email: emailMatch ? emailMatch[0] : null,
    phone: phoneMatch ? phoneMatch[0] : null,
    education: educationMatches.join(" | ") || null,
    skills: skills || null,
    experience
  };
}

/**
 * Read text content from uploaded file
 */
async function readFileText(filePath, mimetype) {
  const ext = path.extname(filePath).toLowerCase();
  if (mimetype === "application/pdf" || ext === ".pdf") {
    const buf = fs.readFileSync(filePath);
    const data = await pdfParse(buf);
    return data.text || "";
  }
  if (
    mimetype ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    ext === ".docx"
  ) {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value || "";
  }
  return fs.readFileSync(filePath, "utf8").toString();
}

app.get("/health", (_req, res) => res.json({ ok: true }));

// create table if not exists
async function ensureTable() {
  await poolConnect;
  const tableSql = `IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='Users' AND xtype='U')
    CREATE TABLE Users(
      Id INT IDENTITY(1,1) PRIMARY KEY,
      Name NVARCHAR(200) NULL,
      Email NVARCHAR(200) NULL,
      Phone NVARCHAR(50) NULL,
      Education NVARCHAR(MAX) NULL,
      Skills NVARCHAR(MAX) NULL,
      Experience NVARCHAR(100) NULL,
      RawText NVARCHAR(MAX) NULL,
      UploadedFileName NVARCHAR(255) NULL,
      UploadedAt DATETIME2 DEFAULT SYSUTCDATETIME()
    )`;
  await pool.request().query(tableSql);
}
ensureTable().catch((err) => console.error("ensureTable error", err));

/**
 * Upload + Parse + Store resume
 */
app.post("/api/submitResume", upload.single("resume"), async (req, res) => {
  try {
    await poolConnect;
    const file = req.file;
    if (!file) return res.status(400).json({ message: "No file uploaded" });

    const text = await readFileText(file.path, file.mimetype);
    const fields = extractFields(text);

    const q = `INSERT INTO Users
      (Name, Email, Phone, Education, Skills, Experience, RawText, UploadedFileName)
      OUTPUT inserted.Id
      VALUES (@Name, @Email, @Phone, @Education, @Skills, @Experience, @RawText, @UploadedFileName)`;

    const reqSql = pool.request();
    reqSql.input("Name", sql.NVarChar(200), fields.name);
    reqSql.input("Email", sql.NVarChar(200), fields.email);
    reqSql.input("Phone", sql.NVarChar(50), fields.phone);
    reqSql.input("Education", sql.NVarChar(sql.MAX), fields.education);
    reqSql.input("Skills", sql.NVarChar(sql.MAX), fields.skills);
    reqSql.input("Experience", sql.NVarChar(100), fields.experience);
    reqSql.input("RawText", sql.NVarChar(sql.MAX), text);
    reqSql.input("UploadedFileName", sql.NVarChar(255), file.originalname);

    const result = await reqSql.query(q);

    // cleanup temp file
    fs.unlink(file.path, () => {});

    return res.json({
      message: "Resume parsed and saved",
      id: result.recordset[0].Id,
      parsed: fields,
    });
  } catch (err) {
    console.error("submitResume error", err);
    return res.status(500).json({
      message: "Failed to parse/store resume",
      error: err.message,
    });
  }
});

/**
 * Search resumes
 */
app.get("/api/search", async (req, res) => {
  try {
    await poolConnect;
    const q = (req.query.q || "").toString().trim();
    if (!q) return res.json([]);
    const like = `%${q}%`;
    const r = await pool
      .request()
      .input("q1", sql.NVarChar(400), like)
      .input("q2", sql.NVarChar(400), like)
      .input("q3", sql.NVarChar(400), like)
      .query(
        `SELECT TOP 50 
           Name as name, 
           Email as email, 
           Phone as phone, 
           Education as education, 
           Skills as skills,
           Experience as experience
         FROM Users 
         WHERE (Name LIKE @q1 OR Education LIKE @q2 OR Skills LIKE @q3 OR Email LIKE @q1 OR Phone LIKE @q1) 
         ORDER BY UploadedAt DESC`
      );
    res.json(r.recordset);
  } catch (err) {
    console.error("search error", err);
    res.status(500).json({ message: "Search failed", error: String(err) });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log("✅ Server listening on " + PORT));
