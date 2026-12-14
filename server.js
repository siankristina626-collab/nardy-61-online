
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);

app.use(express.static(path.join(__dirname, "public")));
app.get("/", (req, res) => res.sendFile(__dirname + "/index.html"));

const io = new Server(server);
const rooms = new Map();

function freshGame() {
  const points = Array.from({length:24},()=>({w:0,b:0}));
  points[0].w=15; points[12].b=15;
  return {points, turn:"w", dice:[], used:[], rolled:false, bonusRoll:false, winner:null, message:"Белые начинают. Бросьте кубики."};
}
function publicRoom(room) {
  return {code:room.code, players:room.players.map(p=>({name:p.name, side:p.side, connected:p.connected})), game:room.game};
}
function emitRoom(room) { io.to(room.code).emit("room:update", publicRoom(room)); }
function finishTurn(room) {
  const g=room.game;
  g.rolled=false; g.dice=[]; g.used=[];
  g.turn=g.turn==="w"?"b":"w";
  g.bonusRoll=false;
  g.message=g.turn==="w"?"Ход белых. Бросьте кубики.":"Ход чёрных. Бросьте кубики.";
}
io.on("connection", socket=>{
  socket.on("room:create", ({name}, cb)=>{
    let code; do {code=crypto.randomBytes(3).toString("hex").toUpperCase()} while(rooms.has(code));
    const room={code, players:[{id:socket.id,name:(name||"Игрок 1").slice(0,24),side:"w",connected:true}],game:freshGame()};
    rooms.set(code,room); socket.join(code); cb?.({ok:true,room:publicRoom(room)});
  });
  socket.on("room:join", ({code,name}, cb)=>{
    code=(code||"").trim().toUpperCase(); const room=rooms.get(code);
    if(!room) return cb?.({ok:false,error:"Комната не найдена."});
    if(room.players.length>=2) return cb?.({ok:false,error:"В комнате уже два игрока."});
    room.players.push({id:socket.id,name:(name||"Игрок 2").slice(0,24),side:"b",connected:true});
    socket.join(code); room.game.message="Оба игрока подключены. Ход белых.";
    emitRoom(room); cb?.({ok:true,room:publicRoom(room)});
  });
  socket.on("game:roll", cb=>{
    const room=[...rooms.values()].find(r=>r.players.some(p=>p.id===socket.id));
    if(!room) return cb?.({ok:false,error:"Сначала войдите в комнату."});
    const p=room.players.find(p=>p.id===socket.id),g=room.game;
    if(room.players.length!==2) return cb?.({ok:false,error:"Ожидаем второго игрока."});
    if(p.side!==g.turn || g.rolled || g.winner) return cb?.({ok:false,error:"Сейчас нельзя бросать кубики."});
    const a=1+Math.floor(Math.random()*6),b=1+Math.floor(Math.random()*6);
    g.dice=a===b?[a,a,a,a]:[a,b];
    g.used=g.dice.map(()=>false);g.rolled=true;
    g.bonusRoll=(a===b)||(a===6&&b===1)||(a===1&&b===6);
    g.message=(a===6&&b===1)||(a===1&&b===6)?"Выпало 6:1 — два перемещения и дополнительный бросок!":a===b?"Куш! Четыре перемещения и дополнительный бросок.":"Выберите кубик и шашку.";
    emitRoom(room); cb?.({ok:true});
  });
  socket.on("game:move", ({from,to,diceIndex}, cb)=>{
    const room=[...rooms.values()].find(r=>r.players.some(p=>p.id===socket.id));
    if(!room) return cb?.({ok:false,error:"Комната не найдена."});
    const p=room.players.find(p=>p.id===socket.id),g=room.game,side=g.turn;
    if(p.side!==side||!g.rolled||g.winner) return cb?.({ok:false,error:"Сейчас не ваш ход."});
    if(!Number.isInteger(from)||!Number.isInteger(to)||from<0||from>23||to<0||to>23) return cb?.({ok:false,error:"Неверный пункт."});
    if(!Number.isInteger(diceIndex)||g.used[diceIndex]||g.dice[diceIndex]===undefined) return cb?.({ok:false,error:"Выберите доступный кубик."});
    const die=g.dice[diceIndex],expected=(from+(side==="w"?die:-die)+24)%24;
    if(expected!==to) return cb?.({ok:false,error:"Расстояние не соответствует кубику."});
    if(g.points[from][side]<1) return cb?.({ok:false,error:"На пункте нет вашей шашки."});
    if(g.points[to][side==="w"?"b":"w"]>0) return cb?.({ok:false,error:"Нельзя вставать на занятый пункт соперника."});
    g.points[from][side]--;g.points[to][side]++;
    g.used[diceIndex]=true;
    g.message=`Ход ${side==="w"?"белых":"чёрных"}: ${from+1} → ${to+1}.`;
    if(g.used.every(Boolean)){
      if(g.bonusRoll){g.rolled=false;g.dice=[];g.used=[];g.bonusRoll=false;g.message+=" Дополнительный бросок!"; }
      else finishTurn(room);
    }
    emitRoom(room); cb?.({ok:true});
  });
  socket.on("game:endTurn", cb=>{
    const room=[...rooms.values()].find(r=>r.players.some(p=>p.id===socket.id));
    if(!room) return cb?.({ok:false,error:"Комната не найдена."});
    const p=room.players.find(p=>p.id===socket.id),g=room.game;
    if(p.side!==g.turn||!g.rolled) return cb?.({ok:false,error:"Сейчас нельзя завершить ход."});
    finishTurn(room);emitRoom(room);cb?.({ok:true});
  });
  socket.on("disconnect",()=>{
    for(const room of rooms.values()){
      const p=room.players.find(p=>p.id===socket.id);
      if(p){p.connected=false;room.game.message=`${p.name} отключился. Можно вернуться по коду ${room.code}.`;emitRoom(room);}
    }
  });
});
const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log("Нарды 6:1 listening on "+PORT));
