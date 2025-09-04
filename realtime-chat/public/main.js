let token = localStorage.getItem("token") || null;
let me = JSON.parse(localStorage.getItem("me") || "null");
let socket = null;
let currentRoom = "general";
let allUsers = [];

const $ = (q) => document.querySelector(q);
const $$ = (q) => Array.from(document.querySelectorAll(q));

const authBox = $("#auth");
const chatBox = $("#chat");
const authMsg = $("#authMsg");

const usernameEl = $("#username");
const passwordEl = $("#password");
const signupBtn = $("#signupBtn");
const loginBtn = $("#loginBtn");

const meName = $("#meName");
const roomsList = $("#rooms");
const usersList = $("#users");
const roomNameInput = $("#roomName");
const joinRoomBtn = $("#joinRoomBtn");

const currentRoomEl = $("#currentRoom");
const messagesEl = $("#messages");
const messageInput = $("#messageInput");
const sendBtn = $("#sendBtn");
const fileInput = $("#fileInput");

const notifyToggle = $("#notifyToggle");
let notificationsOn = false;

// --- UI helpers ---
function showAuth() { authBox.style.display = "block"; chatBox.style.display = "none"; }
function showChat() { authBox.style.display = "none"; chatBox.style.display = "grid"; }

function addMessage(msg) {
  const meClass = (msg.senderId === me.id) ? "me" : "";
  const div = document.createElement("div");
  div.className = `message ${meClass}`;
  const time = new Date(msg.createdAt || Date.now()).toLocaleTimeString();
  const contentHtml = msg.type === "file"
    ? `<a href="${msg.content}" target="_blank" rel="noopener">📎 ${msg.content.split("/").pop()}</a>`
    : escapeHtml(msg.content);

  div.innerHTML = `
    <div class="meta">${msg.senderName} • ${time}</div>
    <div class="bubble">${contentHtml}</div>
  `;
  messagesEl.appendChild(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;

  if (notificationsOn && document.hidden && msg.senderId !== me.id) {
    try { new Notification(`${msg.senderName} (${msg.room})`, { body: msg.type === "file" ? "Sent a file" : msg.content }); } catch {}
  }
}
function escapeHtml(s) { return s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function setRoom(room) {
  currentRoom = room;
  currentRoomEl.textContent = room;
  messagesEl.innerHTML = "";
  // fetch history
  fetch(`/api/history?room=${encodeURIComponent(room)}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
    .then(r => r.json())
    .then(data => data.forEach(addMessage))
    .catch(() => {});
}

// --- Auth actions ---
signupBtn.onclick = async () => {
  authMsg.textContent = "";
  const username = usernameEl.value.trim();
  const password = passwordEl.value.trim();
  if (!username || !password) return authMsg.textContent = "Enter username & password";

  const res = await fetch("/api/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json();
  if (!res.ok) return authMsg.textContent = data.error || "Signup failed";
  authMsg.textContent = "Signup successful! Now login.";
};

loginBtn.onclick = async () => {
  authMsg.textContent = "";
  const username = usernameEl.value.trim();
  const password = passwordEl.value.trim();
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json();
  if (!res.ok) return authMsg.textContent = data.error || "Login failed";

  token = data.token; me = data.user;
  localStorage.setItem("token", token);
  localStorage.setItem("me", JSON.stringify(me));

  meName.textContent = me.username;
  showChat();
  await loadUsers();
  connectSocket();
};

// load users list (for DM)
async function loadUsers() {
  const res = await fetch("/api/users", {
    headers: { Authorization: `Bearer ${token}` },
  });
  allUsers = await res.json();
  renderUsers(allUsers);
}

function renderUsers(list, presence=[]) {
  const onlineIds = new Set(presence.filter(p => p.online).map(p => p.userId));
  usersList.innerHTML = "";
  list.forEach(u => {
    if (u.id === me.id) return; // skip me
    const li = document.createElement("li");
    const dot = onlineIds.has(u.id) ? "🟢" : "⚪";
    li.innerHTML = `<span>${dot} ${u.username}</span><button data-id="${u.id}">DM</button>`;
    li.querySelector("button").onclick = () => startDM(u.id, u.username);
    usersList.appendChild(li);
  });
}

joinRoomBtn.onclick = () => {
  const room = roomNameInput.value.trim();
  if (!room) return;
  socket.emit("joinRoom", room);
};
roomsList.onclick = (e) => {
  if (e.target.tagName === "LI") {
    const room = e.target.dataset.room;
    setRoom(room);
  }
};

sendBtn.onclick = sendMessage;
messageInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendMessage();
});

async function sendMessage() {
  const text = messageInput.value.trim();
  if (text) {
    socket.emit("sendMessage", { room: currentRoom, content: text, type: "text" });
    messageInput.value = "";
  }
  if (fileInput.files?.length) {
    const file = fileInput.files[0];
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch("/api/upload", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: fd
    });
    const data = await res.json();
    if (data.ok) {
      socket.emit("sendMessage", { room: currentRoom, content: data.url, type: "file" });
    }
    fileInput.value = "";
  }
}

function startDM(otherId, name) {
  socket.emit("startDM", { otherUserId: otherId });
  // room name is unknown until server confirms; but deterministic, so:
  const room = dmRoom(me.id, otherId);
  setRoom(room);
}

function dmRoom(a, b) {
  const [x,y] = [Number(a), Number(b)].sort((p,q)=>p-q);
  return `dm:${x}-${y}`;
}

function connectSocket() {
  socket = io({ auth: { token } });

  socket.on("connect_error", (err) => {
    alert("Socket error: " + err.message);
  });

  socket.on("joined", ({ room }) => {
    // update rooms list UI
    addRoom(room);
    setRoom(room);
  });

  socket.on("joinedDM", ({ room }) => {
    addRoom(room);
    setRoom(room);
  });

  socket.on("message", (msg) => {
    if (msg.room === currentRoom) addMessage(msg);
  });

  socket.on("presence", (presence) => {
    // update users with presence indicator
    renderUsers(allUsers, presence);
  });
}

function addRoom(room) {
  const exists = Array.from(roomsList.children).find(li => li.dataset.room === room);
  if (exists) return;
  const li = document.createElement("li");
  li.dataset.room = room;
  li.textContent = room;
  roomsList.appendChild(li);
}

// Notifications
notifyToggle.onchange = async () => {
  if (notifyToggle.checked) {
    try {
      const perm = await Notification.requestPermission();
      notificationsOn = perm === "granted";
    } catch {
      notificationsOn = false;
    }
    if (!notificationsOn) notifyToggle.checked = false;
  } else notificationsOn = false;
};

// Auto-login if token exists
if (token && me) {
  meName.textContent = me.username;
  showChat();
  loadUsers().then(connectSocket);
} else {
  showAuth();
}
