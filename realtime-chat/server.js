const path = require("path");
const fs = require("fs");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "super-secret-change-me";

// --- DB setup ---
const db = new Database("chat.db");

// users table
db.prepare(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    passwordHash TEXT NOT NULL
  );
`).run();

// messages table (room can be "general" or "dm:<lowId>-<highId>")
db.prepare(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room TEXT NOT NULL,
    senderId INTEGER NOT NULL,
    content TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'text', -- 'text' | 'file'
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`).run();

// --- Helpers ---
function authMiddleware(req, res, next) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
}

function dmRoom(a, b) {
  const [x, y] = [Number(a), Number(b)].sort((p, q) => p - q);
  return `dm:${x}-${y}`;
}

// --- Express middleware ---
app.use(express.json());
app.use("/uploads", express.static(path.join(__dirname, "uploads")));
app.use(express.static(path.join(__dirname, "public"))); // serve frontend

// --- Auth APIs ---
app.post("/api/register", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "Missing fields" });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const stmt = db.prepare("INSERT INTO users (username, passwordHash) VALUES (?, ?)");
    const info = stmt.run(username.trim(), hash);
    return res.json({ ok: true, userId: info.lastInsertRowid });
  } catch (e) {
    if (String(e).includes("UNIQUE")) {
      return res.status(409).json({ error: "Username already taken" });
    }
    return res.status(500).json({ error: "Registration failed" });
  }
});

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "Missing fields" });
  const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username.trim());
  if (!user) return res.status(401).json({ error: "Invalid credentials" });
  const ok = bcrypt.compareSync(password, user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Invalid credentials" });
  const token = jwt.sign({ userId: user.id, username: user.username }, JWT_SECRET, { expiresIn: "7d" });
  res.json({ token, user: { id: user.id, username: user.username } });
});

// list users (for DM list)
app.get("/api/users", authMiddleware, (req, res) => {
  const rows = db.prepare("SELECT id, username FROM users ORDER BY username").all();
  res.json(rows);
});

// get last N messages of a room (chat history)
app.get("/api/history", authMiddleware, (req, res) => {
  const { room, limit = 50 } = req.query;
  if (!room) return res.status(400).json({ error: "room is required" });
  const rows = db.prepare(
    "SELECT m.id, m.room, m.content, m.type, m.createdAt, u.id as senderId, u.username as senderName \
     FROM messages m JOIN users u ON u.id = m.senderId \
     WHERE room = ? ORDER BY m.id DESC LIMIT ?"
  ).all(room, Number(limit));
  res.json(rows.reverse());
});

// --- File uploads (optional feature) ---
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, "uploads")),
  filename: (req, file, cb) => {
    const unique = Date.now() + "-" + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    cb(null, unique + ext);
  },
});
const upload = multer({ storage });

app.post("/api/upload", authMiddleware, upload.single("file"), (req, res) => {
  res.json({
    ok: true,
    url: `/uploads/${req.file.filename}`,
    originalName: req.file.originalname,
  });
});

// --- Presence tracking ---
const onlineUsers = new Map(); // userId -> { username, sockets: Set<socketId> }

function broadcastPresence() {
  const presence = Array.from(onlineUsers.entries()).map(([id, v]) => ({
    userId: Number(id),
    username: v.username,
    online: v.sockets.size > 0
  }));
  io.emit("presence", presence);
}

// --- Socket.IO auth + events ---
io.use((socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (!token) return next(new Error("No token"));
  try {
    socket.user = jwt.verify(token, JWT_SECRET); // { userId, username }
    next();
  } catch {
    next(new Error("Invalid token"));
  }
});

io.on("connection", (socket) => {
  const { userId, username } = socket.user;

  // track presence
  if (!onlineUsers.has(userId)) onlineUsers.set(userId, { username, sockets: new Set() });
  onlineUsers.get(userId).sockets.add(socket.id);
  broadcastPresence();

  // join default room
  socket.join("general");
  socket.emit("joined", { room: "general" });

  // join any room
  socket.on("joinRoom", async (room) => {
    socket.join(room);
    socket.emit("joined", { room });
  });

  // start DM (create a deterministic room name)
  socket.on("startDM", ({ otherUserId }) => {
    const room = dmRoom(userId, otherUserId);
    socket.join(room);
    socket.emit("joinedDM", { room, with: otherUserId });
  });

  // send message
  socket.on("sendMessage", ({ room, content, type = "text" }) => {
    if (!room || !content) return;
    const insert = db.prepare("INSERT INTO messages (room, senderId, content, type) VALUES (?, ?, ?, ?)");
    const info = insert.run(room, userId, content, type);
    const msg = {
      id: info.lastInsertRowid,
      room,
      content,
      type,
      createdAt: new Date().toISOString(),
      senderId: userId,
      senderName: username,
    };
    io.to(room).emit("message", msg);
  });

  socket.on("disconnect", () => {
    const rec = onlineUsers.get(userId);
    if (rec) {
      rec.sockets.delete(socket.id);
      if (rec.sockets.size === 0) {
        // user fully offline
      }
    }
    broadcastPresence();
  });
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
