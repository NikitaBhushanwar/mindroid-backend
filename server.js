require("dotenv").config();

const fs = require("fs");
const path = require("path");
const pdf = require("pdf-poppler");

const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const multer = require("multer");
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const cloudinary = require("./cloudinary");

const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const app = express();

app.use(cors());
app.use(express.json());

// ================= DB =================
const pool = new Pool({
  user: "nikita",
  host: "localhost",
  database: "mindroid",
  password: "nikita123",
  port: 5432,
});

// ================= CLOUDINARY =================
const storage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => {
    let type = req.body.type;

    // 🔥 FIX: ensure pdf goes to magazines folder
    if (!type && file.fieldname === "pdf") {
      type = "magazines";
    }

    return {
      folder: `mindroid/${type || "misc"}`,
      allowed_formats: ["jpg", "png", "webp", "jpeg", "pdf"],
      public_id: file.originalname.split(".")[0],
    };
  },
});

const upload = multer({ storage });

// ================= ROUTES =================

app.get("/", (req, res) => {
  res.send("Server working");
});

// ---------- GET APIs ----------

app.get("/api/events", async (req, res) => {
  const result = await pool.query(
    "SELECT * FROM events ORDER BY sort_order"
  );
  res.json(result.rows);
});

app.get("/api/carousel", async (req, res) => {
  const result = await pool.query(
    "SELECT * FROM carousel WHERE is_active = true ORDER BY sort_order"
  );
  res.json(result.rows);
});

app.get("/api/magazines", async (req, res) => {
  const result = await pool.query(
    "SELECT * FROM magazines WHERE is_active = true ORDER BY id DESC"
  );
  res.json(result.rows);
});

// ---------- IMAGE UPLOAD (EVENTS + CAROUSEL) ----------

app.post("/api/upload", upload.array("images", 100), async (req, res) => {
  try {
    const { type, caption, ratio, description } = req.body;

    // EVENTS
    if (type === "events") {
      for (let i = 0; i < req.files.length; i++) {
        await pool.query(
          "INSERT INTO events (src, caption, ratio, sort_order) VALUES ($1,$2,$3,$4)",
          [req.files[i].path, caption, ratio, i + 1]
        );
      }
    }

    // CAROUSEL
    if (type === "carousel") {
      for (let i = 0; i < req.files.length; i++) {
        await pool.query(
          "INSERT INTO carousel (image_url, description, sort_order, is_active) VALUES ($1,$2,$3,$4)",
          [req.files[i].path, description, i + 1, true]
        );
      }
    }

    res.json({ success: true });

  } catch (err) {
    console.error(err);
    res.status(500).send("Upload failed");
  }
});

// ---------- PDF → WEBP MAGAZINE UPLOAD ----------

app.post("/api/upload-magazine", upload.single("pdf"), async (req, res) => {
  try {
    const { title, month, year, tabs } = req.body;

    const parsedTabs = JSON.parse(tabs || "[]");

    const pdfPath = req.file.path;

    const outputDir = path.join(__dirname, "temp");

    // 🔥 CLEAN TEMP FOLDER FIRST
    fs.readdirSync(outputDir).forEach(file => {
      fs.unlinkSync(path.join(outputDir, file));
    });

    // 🔥 CONVERT PDF → PNG
    const opts = {
      format: "png",
      out_dir: outputDir,
      out_prefix: "page",
      page: null,
    };

    await pdf.convert(pdfPath, opts);

    // 🔥 GET FILES + SORT CORRECTLY
    const files = fs.readdirSync(outputDir)
      .filter(file => file.startsWith("page"))
      .sort((a, b) => {
        const numA = parseInt(a.match(/\d+/)[0]);
        const numB = parseInt(b.match(/\d+/)[0]);
        return numA - numB;
      });

    const imageUrls = [];

    // 🔥 UPLOAD TO CLOUDINARY (WEBP)
    for (let file of files) {
      const result = await cloudinary.uploader.upload(
        path.join(outputDir, file),
        {
          folder: "mindroid/magazines",
          format: "webp",
          quality: "auto",
        }
      );

      imageUrls.push(result.secure_url);
    }

    const coverUrl = imageUrls[0];

    // 🔥 SAVE IN DB
    await pool.query(
      `INSERT INTO magazines 
      (title, month, year, cover, pages, tabs, sort_order, is_active)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        title,
        month,
        year,
        coverUrl,
        JSON.stringify(imageUrls),
        JSON.stringify(parsedTabs),
        1,
        true,
      ]
    );

    // 🔥 CLEAN TEMP AFTER USE
    files.forEach(file => {
      fs.unlinkSync(path.join(outputDir, file));
    });

    res.json({ success: true });

  } catch (err) {
    console.error(err);
    res.status(500).send("PDF upload failed");
  }
});

// ---------- LOGIN ----------

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body;

    if (username !== process.env.ADMIN_USERNAME) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const isMatch = bcrypt.compareSync(
      password,
      process.env.ADMIN_PASSWORD
    );

    if (!isMatch) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const token = jwt.sign(
      { role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: "2h" }
    );

    res.json({ token });

  } catch (err) {
    console.error(err);
    res.status(500).send("Login failed");
  }
});

// ---------- DELETE ----------

app.delete("/api/delete/:type/:id", async (req, res) => {
  try {
    const { type, id } = req.params;

    let table = "";
    let column = "";

    if (type === "events") {
      table = "events";
      column = "src";
    }

    if (type === "carousel") {
      table = "carousel";
      column = "image_url";
    }

    if (type === "magazines") {
      table = "magazines";
      column = "cover";
    }

    const result = await pool.query(
      `SELECT ${column} FROM ${table} WHERE id = $1`,
      [id]
    );

    const imageUrl = result.rows[0][column];

    const parts = imageUrl.split("/");
    const fileName = parts[parts.length - 1];
    const publicId = `${type}/${fileName.split(".")[0]}`;

    await cloudinary.uploader.destroy(`mindroid/${publicId}`);

    await pool.query(`DELETE FROM ${table} WHERE id = $1`, [id]);

    res.json({ success: true });

  } catch (err) {
    console.error(err);
    res.status(500).send("Delete failed");
  }
});

// ================= START =================

app.listen(5050, () => {
  console.log("Server running on http://localhost:5050");
});