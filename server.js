const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const path = require('path');
const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(__dirname));
app.get('/', (_, res) => res.sendFile(path.join(__dirname, 'index.html')));
const rooms = new Map();

// White moves toward increasing point indexes; black moves toward decreasing indexes.
const HOME = { w: [18,19,20,21,22,23], b: [6,7,8,9,10,11] };
const HEAD = { w: 0, b: 12 };
const EXIT_DISTANCE = (side, p) => side === 'w' ? 24 - p : p - 5;
const homePointForDie = (side, die) => side === 'w' ? (24 - die) : (5 + die);
function freshGame() {
  const points = Array.from({length:24}, () => ({w:0,b:0}));
  points[0].w = 15; points[12].b = 15;
  return { points, off:{w:0,b:0}, turn:'w', turnsPlayed:{w:0,b:0}, headMovesThisTurn:0,
    dice:[], used:[], rolled:false, bonusRoll:false, winner:null, message:'Светлые начинают. Бросьте кубики.' };
}
function publicRoom(r) { return {code:r.code, players:r.players.map(({name,side,connected})=>({name,side,connected})), game:r.game}; }
function emitRoom(r) { io.to(r.code).emit('room:update', publicRoom(r)); }
function playerFor(s) { for (const r of rooms.values()) { const p=r.players.find(x=>x.id===s.id); if(p) return {r,p}; } return null; }
function allHome(g, side) { const h=new Set(HOME[side]); return g.points.every((p,i)=>!p[side] || h.has(i)); }
function protectedHomePoint(side, p) { return HOME[side][0] === p || HOME[side][5] === p; }
function consecutiveBlocks(g, side) {
  // Count contiguous points occupied by the opponent, in the opponent's travel direction.
  const enemy = side === 'w' ? 'b' : 'w';
  const arr = g.points.map(p => p[enemy] > 0);
  let best=0, run=0;
  for(let i=0;i<24;i++){ run=arr[i]?run+1:0; best=Math.max(best,run); }
  return best;
}
function hasCheckerInHome(g, side) { return HOME[side].some(i=>g.points[i][side]>0); }
function blockRuleAllows(g, mover, to) {
  const opponent = mover === 'w' ? 'b' : 'w';
  // The opponent may never enter the two protected edge points of this player's home.
  if (HOME[opponent].includes(to) && (to === HOME[opponent][0] || to === HOME[opponent][5])) return false;
  const next = g.points.map(p=>({...p}));
  next[to][mover]++;
  const temp={...g,points:next};
  // A player with no checker in their own home may not be blocked by 6+ consecutive opponent points.
  if (!hasCheckerInHome(g, opponent)) {
    const enemy=mover;
    let run=0;
    for(let i=0;i<24;i++){run=next[i][enemy]>0?run+1:0;if(run>=6)return false;}
  }
  return true;
}
function legalTargets(g, side, from, die) {
  if (!Number.isInteger(from)||from<0||from>23||g.points[from][side]<1) return [];
  if (from===HEAD[side] && g.headMovesThisTurn>=2) return [];
  const enemy=side==='w'?'b':'w';
  const dir=side==='w'?1:-1;
  const out=[];
  const normal=from+dir*die;
  if(normal>=0&&normal<24&&g.points[normal][enemy]===0&&blockRuleAllows(g,side,normal)) out.push({to:normal,kind:'normal'});
  // Special direct entry to the corresponding home point for any die 1 or 6.
  if((die===1||die===6) && HOME[side].includes(homePointForDie(side,die))) {
    const home=homePointForDie(side,die);
    if(home!==from && g.points[home][enemy]===0 && blockRuleAllows(g,side,home)) out.push({to:home,kind:'home'});
  }
  if(allHome(g,side) && HOME[side].includes(from)) {
    const dist=EXIT_DISTANCE(side,from);
    let can=die===dist;
    if(die>dist) {
      const farther=HOME[side].filter(p=>EXIT_DISTANCE(side,p)>dist);
      can=farther.every(p=>g.points[p][side]===0);
    }
    if(can) out.push({to:'off',kind:'off'});
  }
  return out;
}
function availableMoves(g,side) {
  const moves=[];
  g.dice.forEach((die,di)=>{if(g.used[di])return; for(let from=0;from<24;from++) for(const t of legalTargets(g,side,from,die)) moves.push({from,to:t.to,diceIndex:di,die,kind:t.kind});});
  return moves;
}
function finishTurn(r) { const g=r.game; g.turnsPlayed[g.turn]++;g.turn=g.turn==='w'?'b':'w';g.rolled=false;g.dice=[];g.used=[];g.bonusRoll=false;g.headMovesThisTurn=0;g.message=g.turn==='w'?'Ход светлых. Бросьте кубики.':'Ход тёмных. Бросьте кубики.'; }
function settle(r) {
  const g=r.game;
  if(g.off[g.turn]>=15){g.winner=g.turn;g.message=g.turn==='w'?'Светлые победили!':'Тёмные победили!';return;}
  if(availableMoves(g,g.turn).length) return;
  if(g.bonusRoll){g.rolled=false;g.dice=[];g.used=[];g.message+=' Все доступные ходы сделаны — дополнительный бросок!';}
  else finishTurn(r);
}
function requireRoom(s,cb){const x=playerFor(s);if(!x){cb?.({ok:false,error:'Сначала войдите в комнату.'});return null;}return x;}
io.on('connection', socket=>{
  socket.on('room:create',(data={},cb)=>{let code;do{code=crypto.randomBytes(3).toString('hex').toUpperCase();}while(rooms.has(code));const r={code,players:[{id:socket.id,name:String(data.name||'Игрок').slice(0,24),side:'w',connected:true}],game:freshGame()};rooms.set(code,r);socket.join(code);cb?.({ok:true,side:'w',room:publicRoom(r)});});
  socket.on('room:join',(data={},cb)=>{const code=String(data.code||'').trim().toUpperCase(),r=rooms.get(code);if(!r)return cb?.({ok:false,error:'Комната не найдена.'});if(r.players.length>=2)return cb?.({ok:false,error:'В комнате уже два игрока.'});r.players.push({id:socket.id,name:String(data.name||'Игрок').slice(0,24),side:'b',connected:true});socket.join(code);r.game.message='Оба игрока подключены. Ход светлых.';emitRoom(r);cb?.({ok:true,side:'b',room:publicRoom(r)});});
  socket.on('game:roll',cb=>{const x=requireRoom(socket,cb);if(!x)return;const {r,p}=x,g=r.game;if(r.players.length!==2)return cb?.({ok:false,error:'Ожидаем второго игрока.'});if(p.side!==g.turn||g.rolled||g.winner)return cb?.({ok:false,error:'Сейчас нельзя бросать кубики.'});const a=1+Math.floor(Math.random()*6),b=1+Math.floor(Math.random()*6);g.dice=a===b?[a,a,a,a]:[a,b];g.used=g.dice.map(()=>false);g.rolled=true;g.bonusRoll=a===b||((a===6&&b===1)||(a===1&&b===6));g.message=a===b?'Куш! Четыре перемещения и дополнительный бросок.':g.bonusRoll?'6–1! Два отдельных перемещения и дополнительный бросок.':'Выберите свою шашку — доступные пункты подсвечены.';settle(r);emitRoom(r);cb?.({ok:true});});
  socket.on('game:moves',cb=>{const x=requireRoom(socket,cb);if(!x)return;cb?.({ok:true,moves:availableMoves(x.r.game,x.p.side)});});
  socket.on('game:move',(data={},cb)=>{const x=requireRoom(socket,cb);if(!x)return;const {r,p}=x,g=r.game,side=p.side; if(side!==g.turn||!g.rolled||g.winner)return cb?.({ok:false,error:'Сейчас не ваш ход.'});const from=Number(data.from),to=data.to;const moves=availableMoves(g,side).filter(m=>m.from===from&&(String(m.to)===String(to))&&(data.diceIndex==null||m.diceIndex===Number(data.diceIndex)));if(!moves.length)return cb?.({ok:false,error:'Такой ход запрещён правилами.'});const m=moves[0];g.points[from][side]--;if(m.to==='off')g.off[side]++;else g.points[m.to][side]++;if(from===HEAD[side])g.headMovesThisTurn++;g.used[m.diceIndex]=true;g.message=m.to==='off'?'Шашка снята с доски.':m.kind==='home'?'Шашка сразу заведена в последний сектор.':'Ход выполнен.';settle(r);emitRoom(r);cb?.({ok:true});});
  socket.on('game:endTurn',cb=>{const x=requireRoom(socket,cb);if(!x)return;const {r,p}=x,g=r.game;if(p.side!==g.turn||!g.rolled||g.winner)return cb?.({ok:false,error:'Сейчас нельзя завершить ход.'});if(availableMoves(g,g.turn).length)return cb?.({ok:false,error:'Сначала используйте все доступные перемещения.'});settle(r);emitRoom(r);cb?.({ok:true});});
  socket.on('chat:send',(data={},cb)=>{const x=requireRoom(socket,cb);if(!x)return;const t=String(data.text||'').trim().slice(0,300);if(!t)return cb?.({ok:false,error:'Введите сообщение.'});io.to(x.r.code).emit('chat:message',{name:x.p.name,side:x.p.side,text:t,at:Date.now()});cb?.({ok:true});});
  socket.on('disconnect',()=>{for(const r of rooms.values()){const p=r.players.find(z=>z.id===socket.id);if(p){p.connected=false;r.game.message=p.name+' отключился. Можно вернуться по коду '+r.code+'.';emitRoom(r);}}});
});
const PORT=process.env.PORT||3000;server.listen(PORT,()=>console.log('Нарды 6:1 listening on '+PORT));
