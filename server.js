const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
app.use(express.static(path.join(__dirname, "public")));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

const io = new Server(server);
const rooms = new Map();

function freshGame() {
  const points = Array.from({ length: 24 }, () => ({ w: 0, b: 0 }));
  points[0].w = 15;
  points[12].b = 15;
  return {
    points, off: { w: 0, b: 0 }, turn: "w",
    turnsPlayed: { w: 0, b: 0 }, headMovesThisTurn: 0,
    dice: [], used: [], rolled: false, bonusRoll: false,
    winner: null, message: "Белые начинают. Бросьте кубики."
  };
}

function publicRoom(room) {
  return {
    code: room.code,
    players: room.players.map(p => ({ name: p.name, side: p.side, connected: p.connected })),
    game: room.game
  };
}
function emitRoom(room) { io.to(room.code).emit("room:update", publicRoom(room)); }
function homePositions(side) {
  return side === "w" ? [18, 19, 20, 21, 22, 23] : [6, 7, 8, 9, 10, 11];
}
function allHome(g, side) {
  const home = new Set(homePositions(side));
  return g.points.every((p, i) => p[side] === 0 || home.has(i));
}
function distanceToOff(side, from) {
  return side === "w" ? 24 - from : from - 5;
}
function canBearOff(g, side, from, die) {
  if (!allHome(g, side) || !homePositions(side).includes(from)) return false;
  const distance = distanceToOff(side, from);
  if (die === distance) return true;
  if (die < distance) return false;
  // Overshoot is allowed only when no checker is farther from the exit.
  if (side === "w") {
    for (let i = 18; i < from; i++) if (g.points[i][side] > 0) return false;
  } else {
    for (let i = from + 1; i <= 11; i++) if (g.points[i][side] > 0) return false;
  }
  return true;
}
function moveIsLegal(g, side, from, die) {
  if (!Number.isInteger(from) || from < 0 || from > 23 || g.points[from][side] < 1) return false;
  const head = side === "w" ? 0 : 12;
  if (from === head) {
    const limit = g.turnsPlayed[side] === 0 ? 2 : 1;
    if (g.headMovesThisTurn >= limit) return false;
  }
  const to = from + (side === "w" ? die : -die);
  if (to < 0 || to > 23) return canBearOff(g, side, from, die);
  return g.points[to][side === "w" ? "b" : "w"] === 0;
}
function hasAnyLegalMove(g, side) {
  for (let d = 0; d < g.dice.length; d++) {
    if (g.used[d]) continue;
    for (let from = 0; from < 24; from++) {
      if (moveIsLegal(g, side, from, g.dice[d])) return true;
    }
  }
  return false;
}
function finishTurn(room) {
  const g = room.game;
  g.turnsPlayed[g.turn]++;
  g.turn = g.turn === "w" ? "b" : "w";
  g.rolled = false; g.dice = []; g.used = [];
  g.bonusRoll = false; g.headMovesThisTurn = 0;
  g.message = g.turn === "w" ? "Ход белых. Бросьте кубики." : "Ход чёрных. Бросьте кубики.";
}
function continueOrFinish(room) {
  const g = room.game;
  if (g.off[g.turn] === 15) {
    g.winner = g.turn;
    g.message = g.turn === "w" ? "Белые победили! Все 15 шашек сняты." : "Чёрные победили! Все 15 шашек сняты.";
    return;
  }
  if (hasAnyLegalMove(g, g.turn)) return;
  if (g.bonusRoll) {
    g.rolled = false; g.dice = []; g.used = []; g.bonusRoll = false;
    g.message += " Все возможные перемещения сделаны. Дополнительный бросок!";
  } else {
    finishTurn(room);
  }
}
function roomFor(socket) {
  return [...rooms.values()].find(r => r.players.some(p => p.id === socket.id));
}

io.on("connection", socket => {
  socket.on("room:create", ({ name } = {}, cb) => {
    let code;
    do { code = crypto.randomBytes(3).toString("hex").toUpperCase(); } while (rooms.has(code));
    const room = {
      code,
      players: [{ id: socket.id, name: String(name || "Игрок 1").slice(0, 24), side: "w", connected: true }],
      game: freshGame()
    };
    rooms.set(code, room); socket.join(code);
    cb?.({ ok: true, room: publicRoom(room) });
  });

  socket.on("room:join", ({ code, name } = {}, cb) => {
    code = String(code || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return cb?.({ ok: false, error: "Комната не найдена." });
    if (room.players.length >= 2) return cb?.({ ok: false, error: "В комнате уже два игрока." });
    room.players.push({ id: socket.id, name: String(name || "Игрок 2").slice(0, 24), side: "b", connected: true });
    socket.join(code);
    room.game.message = "Оба игрока подключены. Ход белых.";
    emitRoom(room); cb?.({ ok: true, room: publicRoom(room) });
  });

  socket.on("chat:send", ({ text } = {}, cb) => {
    const room = roomFor(socket);
    if (!room) return cb?.({ ok: false, error: "Сначала войдите в комнату." });
    const player = room.players.find(p => p.id === socket.id);
    const message = String(text || "").trim().slice(0, 300);
    if (!message) return cb?.({ ok: false, error: "Введите сообщение." });
    io.to(room.code).emit("chat:message", { name: player.name, side: player.side, text: message, at: Date.now() });
    cb?.({ ok: true });
  });

  socket.on("game:roll", cb => {
    const room = roomFor(socket);
    if (!room) return cb?.({ ok: false, error: "Сначала войдите в комнату." });
    const player = room.players.find(p => p.id === socket.id), g = room.game;
    if (room.players.length !== 2) return cb?.({ ok: false, error: "Ожидаем второго игрока." });
    if (player.side !== g.turn || g.rolled || g.winner) return cb?.({ ok: false, error: "Сейчас нельзя бросать кубики." });
    const a = 1 + Math.floor(Math.random() * 6), b = 1 + Math.floor(Math.random() * 6);
    g.dice = a === b ? [a, a, a, a] : [a, b];
    g.used = g.dice.map(() => false);
    g.rolled = true;
    g.bonusRoll = a === b || (a === 6 && b === 1) || (a === 1 && b === 6);
    g.message = (a === 6 && b === 1) || (a === 1 && b === 6)
      ? "Выпало 6:1 — два перемещения и дополнительный бросок!"
      : a === b ? "Куш! Четыре перемещения и дополнительный бросок."
      : "Выберите кубик и шашку.";
    if (!hasAnyLegalMove(g, g.turn)) continueOrFinish(room);
    emitRoom(room); cb?.({ ok: true });
  });

  socket.on("game:move", ({ from, to, diceIndex } = {}, cb) => {
    const room = roomFor(socket);
    if (!room) return cb?.({ ok: false, error: "Комната не найдена." });
    const player = room.players.find(p => p.id === socket.id), g = room.game, side = g.turn;
    if (player.side !== side || !g.rolled || g.winner) return cb?.({ ok: false, error: "Сейчас не ваш ход." });
    if (!Number.isInteger(from) || from < 0 || from > 23) return cb?.({ ok: false, error: "Неверный пункт отправления." });
    if (!Number.isInteger(diceIndex) || diceIndex < 0 || diceIndex >= g.dice.length || g.used[diceIndex]) return cb?.({ ok: false, error: "Выберите доступный кубик." });
    const die = g.dice[diceIndex], rawTo = from + (side === "w" ? die : -die);
    const bearingOff = to === "off";
    if (bearingOff) {
      if (!canBearOff(g, side, from, die)) return cb?.({ ok: false, error: "Снимать шашки можно, когда все 15 находятся в домашней зоне." });
      g.points[from][side]--; g.off[side]++;
    } else {
      if (!Number.isInteger(to) || to < 0 || to > 23 || rawTo !== to) return cb?.({ ok: false, error: "Расстояние не соответствует кубику." });
      if (!moveIsLegal(g, side, from, die)) return cb?.({ ok: false, error: "Такой ход сейчас запрещён правилами." });
      g.points[from][side]--; g.points[to][side]++;
    }
    if ((side === "w" && from === 0) || (side === "b" && from === 12)) g.headMovesThisTurn++;
    g.used[diceIndex] = true;
    g.message = bearingOff
      ? `${side === "w" ? "Белые" : "Чёрные"} сняли шашку с пункта ${from + 1}.`
      : `Ход ${side === "w" ? "белых" : "чёрных"}: ${from + 1} → ${to + 1}.`;
    continueOrFinish(room);
    emitRoom(room); cb?.({ ok: true });
  });

  socket.on("game:endTurn", cb => {
    const room = roomFor(socket);
    if (!room) return cb?.({ ok: false, error: "Комната не найдена." });
    const player = room.players.find(p => p.id === socket.id), g = room.game;
    if (player.side !== g.turn || !g.rolled || g.winner) return cb?.({ ok: false, error: "Сейчас нельзя завершить ход." });
    if (hasAnyLegalMove(g, g.turn)) return cb?.({ ok: false, error: "Сначала сделайте все возможные перемещения." });
    continueOrFinish(room);
    emitRoom(room); cb?.({ ok: true });
  });

  socket.on("disconnect", () => {
    for (const room of rooms.values()) {
      const p = room.players.find(p => p.id === socket.id);
      if (p) { p.connected = false; room.game.message = `${p.name} отключился. Можно вернуться по коду ${room.code}.`; emitRoom(room); }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Нарды 6:1 listening on " + PORT));
