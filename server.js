'use strict';
/*
 * FPS — サーバー (依存ゼロ Node.js)
 * サーバー権威: 移動・命中・HP・勝敗はすべてここで計算する。
 * クライアントは入力と射撃方向だけを送り、ダメージ申告は信用しない。
 * 通信: SSE (約20Hzスナップショット) + HTTP POST。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const FAST = process.env.RIVALS_FAST === '1';
const TEST_MODE = process.env.RIVALS_TEST === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');

// フェーズ時間 (ms)。RIVALS_FAST=1 でテスト用に短縮。
const T = FAST
  ? { vote: 800, countdown: 400, roundEnd: 600 }
  : { vote: 8000, countdown: 3000, roundEnd: 3000 };
const WIN_SCORE = 5;
const TICK_MS = 50; // 20Hz

// ---------------------------------------------------------------- 武器
// interval / reload はミリ秒。spread はラジアン。range はメートル。
const WEAPONS = {
  // primary
  ar:      { id: 'ar', name: 'アサルトライフル', slot: 'primary', damage: 13, interval: 110, mag: 20, reserve: 80, reload: 1600, range: 70, spread: 0.012, pellets: 1, auto: true, desc: 'バランスの良いフルオート。近〜中距離で安定。' },
  burst:   { id: 'burst', name: 'バーストライフル', slot: 'primary', damage: 12, interval: 480, mag: 21, reserve: 84, reload: 1700, range: 75, spread: 0.007, pellets: 1, auto: false, burst: 3, burstInterval: 70, desc: '3点バースト。中距離で頭を狙うと強い。' },
  shotgun: { id: 'shotgun', name: 'ショットガン', slot: 'primary', damage: 9, interval: 900, mag: 6, reserve: 24, reload: 2200, range: 20, spread: 0.055, pellets: 8, auto: false, desc: '9ダメージ×8ペレット。至近距離で一撃級。' },
  sniper:  { id: 'sniper', name: 'スナイパーライフル', slot: 'primary', damage: 70, interval: 1400, mag: 5, reserve: 20, reload: 2300, range: 130, spread: 0.0, pellets: 1, auto: false, scope: true, scoped: true, desc: '70ダメージ。スコープで遠距離を抜く。ヘッドショットは即死級。' },
  bow:     { id: 'bow', name: '弓', slot: 'primary', damage: 80, interval: 500, mag: 1, reserve: 30, reload: 650, range: 90, spread: 0.002, pellets: 1, auto: false, projectile: 'arrow', charge: true, desc: '溜め撃ち。溜めるほど威力と矢速が上がる (最大80)。' },
  // secondary
  handgun: { id: 'handgun', name: 'ハンドガン', slot: 'secondary', damage: 16, interval: 260, mag: 12, reserve: 60, reload: 1200, range: 55, spread: 0.01, pellets: 1, auto: false, desc: '扱いやすいセミオート拳銃。' },
  uzi:     { id: 'uzi', name: 'ウージー', slot: 'secondary', damage: 8, interval: 65, mag: 32, reserve: 128, reload: 1500, range: 42, spread: 0.032, pellets: 1, auto: true, desc: '超高速連射。近距離で溶かすがブレる。' },
  revolver:{ id: 'revolver', name: 'リボルバー', slot: 'secondary', damage: 38, interval: 550, mag: 6, reserve: 30, reload: 2000, range: 65, spread: 0.004, pellets: 1, auto: false, desc: '38ダメージの高威力拳銃。ヘッドショットで68。' },
  // melee (弾薬無限: mag/reserve は 999 表示)
  fists:   { id: 'fists', name: '拳', slot: 'melee', damage: 18, interval: 450, mag: 999, reserve: 999, reload: 0, range: 2.3, spread: 0, pellets: 1, auto: false, melee: true, desc: '素手パンチ。軽くて速い。' },
  katana:  { id: 'katana', name: '刀', slot: 'melee', damage: 45, interval: 620, mag: 999, reserve: 999, reload: 0, range: 2.9, spread: 0, pellets: 1, auto: false, melee: true, dashAttack: true, desc: '45ダメージ＋ダッシュ斬りで一気に詰める。' },
  knife:   { id: 'knife', name: 'ナイフ', slot: 'melee', damage: 26, interval: 320, mag: 999, reserve: 999, reload: 0, range: 2.3, spread: 0, pellets: 1, auto: false, melee: true, fastSwitch: true, desc: '速い切りつけ。武器切替も速い。' },
  // utility
  grenade: { id: 'grenade', name: 'グレネード', slot: 'utility', damage: 75, interval: 800, mag: 1, reserve: 2, reload: 1200, range: 40, spread: 0, pellets: 1, auto: false, projectile: 'grenade', radius: 5.5, desc: '範囲爆発。遮蔽裏の敵をあぶり出す。' },
  medkit:  { id: 'medkit', name: '回復キット', slot: 'utility', damage: 0, interval: 900, mag: 2, reserve: 0, reload: 0, range: 0, spread: 0, pellets: 1, auto: false, heal: 50, desc: 'HPを50回復する。2回まで。' },
  flash:   { id: 'flash', name: 'フラッシュ', slot: 'utility', damage: 0, interval: 800, mag: 1, reserve: 2, reload: 1200, range: 40, spread: 0, pellets: 1, auto: false, projectile: 'flash', radius: 18, desc: '閃光で敵の視界を奪う。見ていた敵ほど長く効く。' },
};
const SLOTS = ['primary', 'secondary', 'melee', 'utility'];
const DEFAULT_LOADOUT = { primary: 'ar', secondary: 'handgun', melee: 'fists', utility: 'grenade' };

// ---------------------------------------------------------------- マップ
// obstacles: 中心 x,z / 底面 y / サイズ w,h,d。ramps: 中心 x,z、dir 方向へ高くなる。
// すべて x 方向に左右対称 (青=西, 赤=東)。スポーン青 yaw=-PI/2 (東向き), 赤 yaw=PI/2 (西向き)。
function sym(list) { // x を反転した対を自動生成 (x=0 のものは1つだけ)
  const out = [];
  for (const o of list) {
    out.push(o);
    if (o.x !== 0) out.push(Object.assign({}, o, { x: -o.x }));
  }
  return out;
}
function symRamps(list) {
  const out = [];
  for (const r of list) {
    out.push(r);
    if (r.x !== 0) {
      const flip = { '+x': '-x', '-x': '+x', '+z': '+z', '-z': '-z' }[r.dir];
      out.push(Object.assign({}, r, { x: -r.x, dir: flip }));
    }
  }
  return out;
}
const SPAWN_BLUE = [{ x: -18, z: 0, yaw: -Math.PI / 2 }, { x: -18, z: -6, yaw: -Math.PI / 2 }, { x: -18, z: 6, yaw: -Math.PI / 2 }];
const SPAWN_RED = [{ x: 18, z: 0, yaw: Math.PI / 2 }, { x: 18, z: -6, yaw: Math.PI / 2 }, { x: 18, z: 6, yaw: Math.PI / 2 }];

const MAPS = [
  {
    id: 'arena', name: 'アリーナ', desc: '中央の高台と柱のある王道アリーナ。坂から高台へ登れる。',
    width: 44, depth: 34, sky: '#8fd8f2', ground: '#7a8b6f',
    obstacles: sym([
      { x: 0, y: 0, z: 0, w: 3, h: 3.2, d: 3, color: '#5b6b7a' },          // 中央の柱 (視線切り)
      { x: 0, y: 0, z: -11, w: 10, h: 2.0, d: 4, color: '#6b7a5b' },      // 北の高台ブロック
      { x: 0, y: 0, z: 11, w: 10, h: 2.0, d: 4, color: '#6b7a5b' },       // 南の高台ブロック
      { x: -9, y: 0, z: 0, w: 2, h: 2.4, d: 6, color: '#8a6f4d' },        // 中央寄りの壁
      { x: -13, y: 0, z: -9, w: 3, h: 1.2, d: 3, color: '#a08b5f' },      // 低い遮蔽 (しゃがみ用)
      { x: -13, y: 0, z: 9, w: 3, h: 1.2, d: 3, color: '#a08b5f' },
      { x: -6, y: 0, z: -6, w: 1.6, h: 3.0, d: 1.6, color: '#5b6b7a' },    // 柱
      { x: -6, y: 0, z: 6, w: 1.6, h: 3.0, d: 1.6, color: '#5b6b7a' },
      { x: -16, y: 0, z: -3, w: 2.4, h: 1.4, d: 2.4, color: '#a08b5f' },   // スポーン近くの遮蔽
      { x: -16, y: 0, z: 3, w: 2.4, h: 1.4, d: 2.4, color: '#a08b5f' },
    ]),
    ramps: symRamps([
      { x: -7.5, z: -11, w: 5, d: 4, h: 2.0, dir: '+x', color: '#93a37e' }, // 北高台への坂 (西側)
      { x: -7.5, z: 11, w: 5, d: 4, h: 2.0, dir: '+x', color: '#93a37e' },  // 南高台への坂
    ]),
    spawns: { blue: SPAWN_BLUE, red: SPAWN_RED },
  },
  {
    id: 'warehouse', name: '倉庫', desc: 'コンテナと棚が並ぶ屋内風マップ。近距離戦が熱い。',
    width: 44, depth: 34, sky: '#3a4152', ground: '#565d66',
    obstacles: sym([
      { x: 0, y: 0, z: 0, w: 6, h: 2.6, d: 2.4, color: '#b5542c' },       // 中央コンテナ
      { x: 0, y: 2.6, z: 0, w: 4, h: 2.4, d: 1.2, color: '#2c6eb5' },     // 積み上げコンテナ (脇を通れる)
      { x: -8, y: 0, z: -8, w: 7, h: 2.6, d: 2.4, color: '#2c6eb5' },
      { x: -8, y: 0, z: 8, w: 7, h: 2.6, d: 2.4, color: '#3f9e57' },
      { x: -11.5, y: 0, z: 0, w: 2.4, h: 2.6, d: 6, color: '#b5a02c' },   // 坂の手前の壁 (脇から回れる)
      { x: -14, y: 0, z: -5, w: 2, h: 1.2, d: 5, color: '#8a6f4d' },       // 棚 (低い)
      { x: -14, y: 0, z: 5, w: 2, h: 1.2, d: 5, color: '#8a6f4d' },
      { x: -4, y: 0, z: -13, w: 5, h: 1.2, d: 2, color: '#8a6f4d' },
      { x: -4, y: 0, z: 13, w: 5, h: 1.2, d: 2, color: '#8a6f4d' },
      { x: -17, y: 0, z: -11, w: 3, h: 2.6, d: 3, color: '#7a4db5' },
      { x: -17, y: 0, z: 11, w: 3, h: 2.6, d: 3, color: '#7a4db5' },
    ]),
    ramps: symRamps([
      { x: -5.5, z: 0, w: 5, d: 2.4, h: 2.6, dir: '+x', color: '#6e7680' }, // 中央コンテナ上への坂
      { x: -8, z: -4.5, w: 2.4, d: 5, h: 2.6, dir: '-z', color: '#6e7680' },// 北コンテナ上への坂
      { x: -8, z: 4.5, w: 2.4, d: 5, h: 2.6, dir: '+z', color: '#6e7680' }, // 南コンテナ上への坂
    ]),
    spawns: { blue: SPAWN_BLUE, red: SPAWN_RED },
  },
  {
    id: 'bridge', name: '橋', desc: '中央の橋と両岸の高台。スナイパーが輝く長射線マップ。',
    width: 48, depth: 34, sky: '#f2c98f', ground: '#6f7f8b',
    obstacles: sym([
      { x: 0, y: 0, z: 0, w: 16, h: 1.6, d: 5, color: '#8b93a0' },        // 橋 (中央の高い通路)
      { x: 0, y: 1.6, z: -2.2, w: 16, h: 1.0, d: 0.6, color: '#5b6b7a' }, // 橋の欄干 北
      { x: 0, y: 1.6, z: 2.2, w: 16, h: 1.0, d: 0.6, color: '#5b6b7a' },  // 橋の欄干 南
      { x: -14, y: 0, z: -10, w: 6, h: 2.4, d: 5, color: '#7a8b6f' },     // 岸の高台
      { x: -14, y: 0, z: 10, w: 6, h: 2.4, d: 5, color: '#7a8b6f' },
      { x: -10, y: 0, z: 0, w: 2, h: 2.8, d: 2, color: '#5b6b7a' },       // 橋の入口の柱
      { x: -6, y: 0, z: -8, w: 3, h: 1.2, d: 3, color: '#a08b5f' },
      { x: -6, y: 0, z: 8, w: 3, h: 1.2, d: 3, color: '#a08b5f' },
      { x: -19, y: 0, z: -4, w: 2.4, h: 1.4, d: 2.4, color: '#a08b5f' },
      { x: -19, y: 0, z: 4, w: 2.4, h: 1.4, d: 2.4, color: '#a08b5f' },
    ]),
    ramps: symRamps([
      { x: -10.5, z: 0, w: 5, d: 5, h: 1.6, dir: '+x', color: '#a8b2bd' }, // 橋への坂 (柱と重ならない位置は下で調整)
      { x: -14, z: -5, w: 5, d: 5, h: 2.4, dir: '-z', color: '#93a37e' },  // 北高台への坂
      { x: -14, z: 5, w: 5, d: 5, h: 2.4, dir: '+z', color: '#93a37e' },   // 南高台への坂
    ]),
    spawns: { blue: [{ x: -20, z: 0, yaw: -Math.PI / 2 }, { x: -20, z: -6, yaw: -Math.PI / 2 }, { x: -20, z: 6, yaw: -Math.PI / 2 }],
              red: [{ x: 20, z: 0, yaw: Math.PI / 2 }, { x: 20, z: -6, yaw: Math.PI / 2 }, { x: 20, z: 6, yaw: Math.PI / 2 }] },
  },
];
// 橋マップ: 入口の柱は坂の脇にずらす (坂 x -13..-8 と重なるため z を外す)
for (const o of MAPS[2].obstacles) {
  if (Math.abs(o.x) === 10 && o.z === 0) { o.z = o.x < 0 ? -4.2 : 4.2; }
  if (o.x === 10 && o.z === 4.2) o.z = -4.2; // 対称にそろえる
}
const MAP_BY_ID = Object.fromEntries(MAPS.map((m) => [m.id, m]));

// ---------------------------------------------------------------- 幾何ヘルパー
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rand = (a, b) => a + Math.random() * (b - a);
// yaw=0 で -Z 方向。forward = (-sinYaw, -cosYaw)
function dirFromYawPitch(yaw, pitch) {
  const cp = Math.cos(pitch);
  return { x: -Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
}
function yawToFace(dx, dz) { return Math.atan2(-dx, -dz); }

// レイ vs AABB (中心 cx,cz / 底面 y0 / サイズ w,h,d)。当たれば距離 t、なければ Infinity。
function rayAABB(ox, oy, oz, dx, dy, dz, cx, y0, cz, w, h, d) {
  const minx = cx - w / 2, maxx = cx + w / 2;
  const miny = y0, maxy = y0 + h;
  const minz = cz - d / 2, maxz = cz + d / 2;
  let tmin = 0, tmax = Infinity;
  const axes = [[ox, dx, minx, maxx], [oy, dy, miny, maxy], [oz, dz, minz, maxz]];
  for (const [o, dir, mn, mx] of axes) {
    if (Math.abs(dir) < 1e-9) {
      if (o < mn || o > mx) return Infinity;
    } else {
      let t1 = (mn - o) / dir, t2 = (mx - o) / dir;
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return Infinity;
    }
  }
  return tmin;
}

function rampHeightAt(ramp, x, z) {
  if (Math.abs(x - ramp.x) > ramp.w / 2 || Math.abs(z - ramp.z) > ramp.d / 2) return null;
  let t;
  if (ramp.dir === '+x') t = (x - (ramp.x - ramp.w / 2)) / ramp.w;
  else if (ramp.dir === '-x') t = ((ramp.x + ramp.w / 2) - x) / ramp.w;
  else if (ramp.dir === '+z') t = (z - (ramp.z - ramp.d / 2)) / ramp.d;
  else t = ((ramp.z + ramp.d / 2) - z) / ramp.d; // '-z'
  return clamp(t, 0, 1) * ramp.h;
}

// (x,z) で足元 y 付近にある支持面の高さ。障害物の天面・坂・地面。
function supportHeight(map, x, z, feetY) {
  let best = 0;
  for (const r of map.ramps) {
    const h = rampHeightAt(r, x, z);
    if (h !== null && h <= feetY + 0.65 && h > best) best = h;
  }
  for (const o of map.obstacles) {
    if (Math.abs(x - o.x) <= o.w / 2 && Math.abs(z - o.z) <= o.d / 2) {
      const top = o.y + o.h;
      if (top <= feetY + 0.65 && top > best) best = top;
    }
  }
  return best;
}

// プレイヤー (半径0.35) がその位置で障害物にめり込むか。坂の急な段差も壁として扱う。
const PLAYER_R = 0.35;
const PLAYER_H = 1.8;
function collides(map, x, z, feetY) {
  for (const o of map.obstacles) {
    if (feetY >= o.y + o.h - 0.55) continue;       // 天面付近なら登れる
    if (feetY + PLAYER_H <= o.y + 0.1) continue;   // 頭が底面より下なら下をくぐれる
    if (Math.abs(x - o.x) < o.w / 2 + PLAYER_R && Math.abs(z - o.z) < o.d / 2 + PLAYER_R) return true;
  }
  for (const r of map.ramps) {
    const h = rampHeightAt(r, x, z);
    if (h !== null && h - feetY > 0.65) return true; // 坂の高い側面からは登れない
  }
  return false;
}

// 視線が遮蔽物で切れるか (距離 maxDist 以内)
function losBlocked(map, ox, oy, oz, dx, dy, dz, maxDist) {
  for (const o of map.obstacles) {
    const t = rayAABB(ox, oy, oz, dx, dy, dz, o.x, o.y, o.z, o.w, o.h, o.d);
    if (t < maxDist) return t;
  }
  return Infinity;
}
function hasLOS(map, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 0.001) return true;
  return losBlocked(map, a.x, a.y, a.z, dx / dist, dy / dist, dz / dist, dist) === Infinity;
}

// ---------------------------------------------------------------- 部屋・プレイヤー
const rooms = new Map();
let nextPlayerSeq = 1;
let nextProjectileSeq = 1;
const CPU_NAMES = ['CPU・そら', 'CPU・はる', 'CPU・ゆき', 'CPU・あき', 'CPU・なつ', 'CPU・ふゆ'];

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!rooms.has(code)) return code;
  }
}
function freshAmmo(loadout) {
  const ammo = {};
  for (const slot of SLOTS) {
    const w = WEAPONS[loadout[slot]];
    ammo[slot] = { mag: w.mag, reserve: w.reserve };
  }
  return ammo;
}
function makePlayer(name, team, isCPU) {
  const loadout = Object.assign({}, DEFAULT_LOADOUT);
  if (isCPU) { // CPUは少しばらけた構成
    const primaries = ['ar', 'burst', 'shotgun', 'uzi' in WEAPONS ? 'ar' : 'ar', 'sniper', 'bow'];
    loadout.primary = primaries[Math.floor(Math.random() * primaries.length)];
    loadout.secondary = ['handgun', 'uzi', 'revolver'][Math.floor(Math.random() * 3)];
    loadout.melee = ['fists', 'katana', 'knife'][Math.floor(Math.random() * 3)];
    loadout.utility = ['grenade', 'flash', 'medkit'][Math.floor(Math.random() * 3)];
  }
  return {
    id: 'p' + (nextPlayerSeq++),
    token: isCPU ? null : crypto.randomBytes(16).toString('hex'),
    name: String(name || 'プレイヤー').slice(0, 16) || 'プレイヤー',
    team, isCPU: !!isCPU, ready: !!isCPU,
    x: team === 'blue' ? -18 : 18, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
    yaw: team === 'blue' ? -Math.PI / 2 : Math.PI / 2, pitch: 0,
    hp: 100, alive: true, kills: 0, deaths: 0,
    loadout, currentSlot: 'primary', ammo: freshAmmo(loadout),
    input: { forward: 0, strafe: 0, jump: false, crouch: false, dash: false },
    crouching: false, sliding: false, slideDirX: 0, slideDirZ: 0, slideSpeed: 0, slideUntil: 0,
    grounded: true, prevCrouch: false,
    impulseX: 0, impulseZ: 0,
    lastShotAt: 0, switchReadyAt: 0, reloading: false, reloadEndsAt: 0, reloadSlot: null,
    burstLeft: 0, burstNextAt: 0, burstYaw: 0, burstPitch: 0,
    flashUntil: 0,
    // CPU用
    cpuSkill: rand(0.55, 0.9), cpuStrafeDir: 1, cpuStrafeUntil: 0,
    cpuNextJumpAt: 0, cpuNextSlideAt: 0, cpuSlideUntil: 0, cpuNextUtilityAt: 0, cpuReactUntil: 0, cpuSeenTargetId: null,
  };
}
function eyeHeight(p) { return (p.crouching || p.sliding) ? 1.15 : 1.62; }
function eyePos(p) { return { x: p.x, y: p.y + eyeHeight(p), z: p.z }; }

function pushEvent(room, type, data) {
  room.events.push(Object.assign({ seq: room.nextEventSeq++, type }, data || {}));
  if (room.events.length > 120) room.events.splice(0, room.events.length - 120);
}

function snapshot(room) {
  const now = Date.now();
  const votes = {};
  for (const m of MAPS) votes[m.id] = 0;
  for (const v of Object.values(room.votes)) if (votes[v] !== undefined) votes[v]++;
  return {
    code: room.code, mode: room.mode, cpuFill: room.cpuFill, phase: room.phase,
    hostId: room.hostId, mapId: room.mapId,
    scores: { blue: room.scores.blue, red: room.scores.red },
    round: room.round, winner: room.winner, votes,
    phaseEndsAt: room.phaseEndsAt, serverTime: now,
    players: room.players.map((p) => ({
      id: p.id, name: p.name, team: p.team, isCPU: p.isCPU, ready: p.ready,
      x: round3(p.x), y: round3(p.y), z: round3(p.z), yaw: round3(p.yaw), pitch: round3(p.pitch),
      hp: Math.max(0, Math.round(p.hp)), alive: p.alive, kills: p.kills, deaths: p.deaths,
      loadout: Object.assign({}, p.loadout), currentSlot: p.currentSlot,
      currentWeapon: p.loadout[p.currentSlot],
      ammo: JSON.parse(JSON.stringify(p.ammo)),
      crouching: p.crouching, sliding: p.sliding,
      flashRemaining: Math.max(0, Math.round((p.flashUntil - now) / 100) / 10),
      reloading: p.reloading,
    })),
    projectiles: room.projectiles.map((pr) => ({
      id: pr.id, kind: pr.kind, x: round3(pr.x), y: round3(pr.y), z: round3(pr.z), team: pr.team,
    })),
    events: room.events.slice(-60),
  };
}
function round3(v) { return Math.round(v * 1000) / 1000; }

function createRoom(name, mode, cpuFill) {
  const room = {
    code: makeRoomCode(),
    mode: [1, 2, 3].includes(mode) ? mode : 1,
    cpuFill: cpuFill !== false,
    phase: 'lobby', hostId: null, mapId: MAPS[0].id,
    scores: { blue: 0, red: 0 }, round: 1, winner: null,
    votes: {}, phaseEndsAt: null,
    players: [], projectiles: [], events: [], nextEventSeq: 1,
    createdAt: Date.now(),
  };
  const host = makePlayer(name, 'blue', false);
  room.hostId = host.id;
  room.players.push(host);
  rooms.set(room.code, room);
  return { room, player: host };
}
function teamCounts(room, humansOnly) {
  const c = { blue: 0, red: 0 };
  for (const p of room.players) if (!humansOnly || !p.isCPU) c[p.team]++;
  return c;
}
function joinRoom(room, name) {
  if (room.phase !== 'lobby' && room.phase !== 'finished') return { error: '試合中のため参加できません' };
  const humans = room.players.filter((p) => !p.isCPU);
  if (humans.length >= 6) return { error: '部屋が満員です' };
  const c = teamCounts(room, true);
  const team = c.blue <= c.red ? 'blue' : 'red';
  const player = makePlayer(name, team, false);
  room.players.push(player);
  pushEvent(room, 'banner', { text: player.name + ' が参加しました' });
  return { player };
}

// CPUを mode 人数まで各チームに補完 (既存CPUは作り直す)
function fillCPUs(room) {
  room.players = room.players.filter((p) => !p.isCPU);
  if (!room.cpuFill) return;
  let nameIdx = 0;
  for (const team of ['blue', 'red']) {
    const count = room.players.filter((p) => p.team === team).length;
    for (let i = count; i < room.mode; i++) {
      room.players.push(makePlayer(CPU_NAMES[nameIdx++ % CPU_NAMES.length], team, true));
    }
  }
}
function removeCPUs(room) { room.players = room.players.filter((p) => !p.isCPU); }

// ---------------------------------------------------------------- フェーズ遷移
function startVote(room) {
  room.phase = 'vote';
  room.votes = {};
  room.winner = null;
  room.phaseEndsAt = Date.now() + T.vote;
  for (const p of room.players) {
    if (p.isCPU) room.votes[p.id] = MAPS[Math.floor(Math.random() * MAPS.length)].id;
  }
  pushEvent(room, 'banner', { text: 'マップ投票' });
  checkVoteEarlyEnd(room);
}
function checkVoteEarlyEnd(room) {
  if (room.phase !== 'vote') return;
  const humans = room.players.filter((p) => !p.isCPU);
  if (humans.length > 0 && humans.every((p) => room.votes[p.id])) finishVote(room);
}
function finishVote(room) {
  const counts = {};
  for (const m of MAPS) counts[m.id] = 0;
  for (const v of Object.values(room.votes)) if (counts[v] !== undefined) counts[v]++;
  const max = Math.max(...Object.values(counts));
  const top = MAPS.filter((m) => counts[m.id] === max);
  room.mapId = top[Math.floor(Math.random() * top.length)].id; // 同票はランダム
  startCountdown(room);
}
function resetRound(room) {
  const map = MAP_BY_ID[room.mapId];
  room.projectiles = [];
  const idx = { blue: 0, red: 0 };
  for (const p of room.players) {
    const spawn = map.spawns[p.team][idx[p.team]++ % map.spawns[p.team].length];
    p.x = spawn.x; p.y = 0; p.z = spawn.z; p.yaw = spawn.yaw; p.pitch = 0;
    p.vx = 0; p.vy = 0; p.vz = 0; p.impulseX = 0; p.impulseZ = 0;
    p.hp = 100; p.alive = true;
    p.ammo = freshAmmo(p.loadout);
    p.currentSlot = 'primary';
    p.reloading = false; p.burstLeft = 0; p.sliding = false; p.crouching = false;
    p.flashUntil = 0; p.grounded = true;
    p.input = { forward: 0, strafe: 0, jump: false, crouch: false, dash: false };
    p.cpuSeenTargetId = null;
  }
}
function startCountdown(room) {
  room.phase = 'countdown';
  room.winner = null;
  resetRound(room);
  room.phaseEndsAt = Date.now() + T.countdown;
  pushEvent(room, 'banner', { text: 'ラウンド ' + room.round });
}
function startPlaying(room) {
  room.phase = 'playing';
  room.phaseEndsAt = null;
  pushEvent(room, 'banner', { text: 'ファイト！' });
}
function endRound(room, winnerTeam) {
  room.scores[winnerTeam]++;
  room.winner = winnerTeam;
  pushEvent(room, 'roundEnd', { winner: winnerTeam });
  if (room.scores[winnerTeam] >= WIN_SCORE) {
    room.phase = 'finished';
    room.phaseEndsAt = null;
    pushEvent(room, 'matchEnd', { winner: winnerTeam });
    pushEvent(room, 'banner', { text: (winnerTeam === 'blue' ? '青' : '赤') + 'チームの勝利！' });
  } else {
    room.phase = 'roundEnd';
    room.phaseEndsAt = Date.now() + T.roundEnd;
    pushEvent(room, 'banner', { text: (winnerTeam === 'blue' ? '青' : '赤') + 'チームがラウンド獲得' });
  }
}
function checkRoundEnd(room) {
  if (room.phase !== 'playing') return;
  const alive = { blue: 0, red: 0 };
  const total = { blue: 0, red: 0 };
  for (const p of room.players) { total[p.team]++; if (p.alive) alive[p.team]++; }
  if (total.blue > 0 && alive.blue === 0 && alive.red > 0) endRound(room, 'red');
  else if (total.red > 0 && alive.red === 0 && alive.blue > 0) endRound(room, 'blue');
  else if (alive.blue === 0 && alive.red === 0 && total.blue + total.red > 0) {
    // 同時全滅: スコアなしで次ラウンドへ
    room.phase = 'roundEnd'; room.winner = null;
    room.phaseEndsAt = Date.now() + T.roundEnd;
    pushEvent(room, 'roundEnd', { winner: null });
    pushEvent(room, 'banner', { text: '引き分け' });
  }
}
function backToLobby(room) {
  removeCPUs(room);
  room.phase = 'lobby';
  room.scores = { blue: 0, red: 0 };
  room.round = 1; room.winner = null; room.votes = {}; room.phaseEndsAt = null;
  room.projectiles = [];
  for (const p of room.players) {
    p.ready = false; p.hp = 100; p.alive = true; p.kills = 0; p.deaths = 0;
    p.ammo = freshAmmo(p.loadout); p.currentSlot = 'primary'; p.reloading = false;
  }
  pushEvent(room, 'banner', { text: 'ロビーに戻りました' });
}

// ---------------------------------------------------------------- 戦闘
function applyDamage(room, target, amount, attacker, weaponId, hitPos, headshot) {
  if (!target.alive || room.phase !== 'playing' || amount <= 0) return;
  target.hp -= amount;
  const fromYaw = attacker ? yawToFace(attacker.x - target.x, attacker.z - target.z) : target.yaw;
  pushEvent(room, 'damage', {
    targetId: target.id, fromId: attacker ? attacker.id : null,
    damage: Math.round(amount), dirYaw: round3(fromYaw),
  });
  if (hitPos) {
    pushEvent(room, 'hit', {
      playerId: attacker ? attacker.id : null, targetId: target.id,
      damage: Math.round(amount), headshot: !!headshot,
      x: round3(hitPos.x), y: round3(hitPos.y), z: round3(hitPos.z),
    });
  }
  if (target.hp <= 0) {
    target.hp = 0; target.alive = false; target.deaths++;
    target.sliding = false; target.burstLeft = 0;
    if (attacker && attacker.team !== target.team) attacker.kills++;
    pushEvent(room, 'kill', {
      killerId: attacker ? attacker.id : null, targetId: target.id, weaponId: weaponId || null,
    });
    checkRoundEnd(room);
  }
}

// 1発分のレイキャスト。遮蔽物・地面・敵の頭/胴のうち一番近いものに当たる。
function fireRay(room, shooter, weapon, yaw, pitch, damageScale) {
  const map = MAP_BY_ID[room.mapId];
  const origin = eyePos(shooter);
  // 散布
  const sy = yaw + (Math.random() + Math.random() - 1) * weapon.spread;
  const sp = pitch + (Math.random() + Math.random() - 1) * weapon.spread;
  const dir = dirFromYawPitch(sy, sp);
  let bestT = weapon.range;
  let hitPlayer = null, headshot = false;
  // 遮蔽物
  const obsT = losBlocked(map, origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, weapon.range);
  if (obsT < bestT) bestT = obsT;
  // 地面
  if (dir.y < -1e-6) {
    const t = -origin.y / dir.y;
    if (t > 0 && t < bestT) bestT = t;
  }
  // 敵 (頭: 上部ボックス / 胴: 下部ボックス)
  for (const p of room.players) {
    if (p === shooter || !p.alive || p.team === shooter.team) continue;
    const crouchDrop = (p.crouching || p.sliding) ? 0.45 : 0;
    const headY = p.y + 1.42 - crouchDrop;
    const tHead = rayAABB(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, p.x, headY, p.z, 0.52, 0.46, 0.52);
    const tBody = rayAABB(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, p.x, p.y, p.z, 0.84, 1.42 - crouchDrop, 0.84);
    let t = Math.min(tHead, tBody);
    if (t < bestT) { bestT = t; hitPlayer = p; headshot = tHead <= tBody; }
  }
  const to = {
    x: origin.x + dir.x * bestT, y: origin.y + dir.y * bestT, z: origin.z + dir.z * bestT,
  };
  pushEvent(room, 'shot', {
    playerId: shooter.id, weaponId: weapon.id,
    from: { x: round3(origin.x), y: round3(origin.y), z: round3(origin.z) },
    to: { x: round3(to.x), y: round3(to.y), z: round3(to.z) },
  });
  if (hitPlayer) {
    // 距離減衰: range の半分から先で最大50%まで落ちる (近接は減衰なし)
    let dmg = weapon.damage * (damageScale || 1);
    if (!weapon.melee && bestT > weapon.range * 0.5) {
      dmg *= 1 - 0.5 * ((bestT - weapon.range * 0.5) / (weapon.range * 0.5));
    }
    if (headshot && !weapon.melee) dmg *= 1.8;
    applyDamage(room, hitPlayer, dmg, shooter, weapon.id, to, headshot);
  }
  return { hit: !!hitPlayer, dist: bestT };
}

function spawnProjectile(room, shooter, weapon, yaw, pitch, charge) {
  const origin = eyePos(shooter);
  const dir = dirFromYawPitch(yaw, pitch);
  let speed, damage = weapon.damage, gravity;
  if (weapon.projectile === 'arrow') {
    const c = clamp(charge || 0, 0, 1);
    speed = 26 + 38 * c;
    damage = 30 + 50 * c; // 溜めで 30〜80
    gravity = 10;
  } else if (weapon.projectile === 'grenade') { speed = 19; gravity = 18; }
  else { speed = 19; gravity = 18; } // flash
  const pr = {
    id: 'pr' + (nextProjectileSeq++), kind: weapon.projectile,
    x: origin.x + dir.x * 0.5, y: origin.y + dir.y * 0.5, z: origin.z + dir.z * 0.5,
    vx: dir.x * speed, vy: dir.y * speed + (weapon.projectile === 'arrow' ? 0 : 2.2), vz: dir.z * speed,
    team: shooter.team, ownerId: shooter.id, weaponId: weapon.id,
    damage, gravity, fuseAt: Date.now() + (weapon.projectile === 'arrow' ? 5000 : 1600),
  };
  room.projectiles.push(pr);
  pushEvent(room, 'shot', {
    playerId: shooter.id, weaponId: weapon.id,
    from: { x: round3(origin.x), y: round3(origin.y), z: round3(origin.z) },
    to: { x: round3(pr.x + dir.x * 3), y: round3(pr.y + dir.y * 3), z: round3(pr.z + dir.z * 3) },
  });
}

function explode(room, pr) {
  const map = MAP_BY_ID[room.mapId];
  const owner = room.players.find((p) => p.id === pr.ownerId) || null;
  if (pr.kind === 'grenade') {
    pushEvent(room, 'explosion', { x: round3(pr.x), y: round3(pr.y), z: round3(pr.z) });
    const radius = WEAPONS.grenade.radius;
    for (const p of room.players) {
      if (!p.alive) continue;
      if (owner && p.team === owner.team && p !== owner) continue; // 味方には当たらない (自分は当たる)
      const center = { x: p.x, y: p.y + 0.9, z: p.z };
      const dist = Math.hypot(center.x - pr.x, center.y - pr.y, center.z - pr.z);
      if (dist > radius) continue;
      if (!hasLOS(map, { x: pr.x, y: pr.y, z: pr.z }, center)) continue; // 遮蔽裏は無傷
      let dmg = pr.damage * (1 - 0.75 * (dist / radius));
      if (p === owner) dmg *= 0.5;
      applyDamage(room, p, dmg, owner, 'grenade', center, false);
    }
  } else if (pr.kind === 'flash') {
    pushEvent(room, 'explosion', { x: round3(pr.x), y: round3(pr.y), z: round3(pr.z), flash: true });
    const now = Date.now();
    for (const p of room.players) {
      if (!p.alive) continue;
      const eye = eyePos(p);
      const dx = pr.x - eye.x, dy = pr.y - eye.y, dz = pr.z - eye.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > WEAPONS.flash.radius) continue;
      if (!hasLOS(map, eye, { x: pr.x, y: pr.y, z: pr.z })) continue;
      const facing = dirFromYawPitch(p.yaw, p.pitch);
      const dot = dist > 0.001 ? (facing.x * dx + facing.y * dy + facing.z * dz) / dist : 1;
      if (dot < 0.15) continue; // 見ていなければ効かない
      const duration = 2800 * dot * (1 - dist / (WEAPONS.flash.radius * 1.4));
      if (duration > 150) {
        p.flashUntil = Math.max(p.flashUntil, now + duration);
        pushEvent(room, 'flash', { targetId: p.id });
      }
    }
  }
}

function startReload(room, p) {
  const slot = p.currentSlot;
  const weapon = WEAPONS[p.loadout[slot]];
  const ammo = p.ammo[slot];
  if (weapon.melee || p.reloading) return false;
  if (ammo.mag >= weapon.mag || ammo.reserve <= 0) return false;
  p.reloading = true;
  p.reloadSlot = slot;
  p.reloadEndsAt = Date.now() + weapon.reload;
  return true;
}
function finishReload(p) {
  const slot = p.reloadSlot;
  if (!slot) { p.reloading = false; return; }
  const weapon = WEAPONS[p.loadout[slot]];
  const ammo = p.ammo[slot];
  const need = weapon.mag - ammo.mag;
  const take = Math.min(need, ammo.reserve);
  ammo.mag += take; ammo.reserve -= take;
  p.reloading = false; p.reloadSlot = null;
}

// 射撃の入口 (人間・CPU共通)。戻り値 true=撃てた
function tryFire(room, p, yaw, pitch, charge) {
  const now = Date.now();
  if (room.phase !== 'playing' || !p.alive) return false;
  if (now < p.switchReadyAt || p.reloading) return false;
  const slot = p.currentSlot;
  const weapon = WEAPONS[p.loadout[slot]];
  if (now - p.lastShotAt < weapon.interval) return false;
  const ammo = p.ammo[slot];
  if (!weapon.melee && ammo.mag <= 0) { startReload(room, p); return false; }

  // 回復キット
  if (weapon.heal) {
    if (p.hp >= 100) return false;
    ammo.mag--;
    p.lastShotAt = now;
    const amount = Math.min(weapon.heal, 100 - p.hp);
    p.hp += amount;
    pushEvent(room, 'heal', { playerId: p.id, amount: Math.round(amount) });
    return true;
  }

  p.lastShotAt = now;
  if (!weapon.melee) ammo.mag--;

  if (weapon.projectile) {
    spawnProjectile(room, p, weapon, yaw, pitch, charge);
  } else if (weapon.burst) {
    fireRay(room, p, weapon, yaw, pitch, 1);
    p.burstLeft = weapon.burst - 1;
    p.burstNextAt = now + weapon.burstInterval;
    p.burstYaw = yaw; p.burstPitch = pitch;
  } else {
    for (let i = 0; i < weapon.pellets; i++) fireRay(room, p, weapon, yaw, pitch, 1);
  }
  // 刀のダッシュ攻撃: 前方へ踏み込む
  if (weapon.dashAttack) {
    const f = dirFromYawPitch(yaw, 0);
    p.impulseX += f.x * 9; p.impulseZ += f.z * 9;
  }
  if (!weapon.melee && ammo.mag <= 0 && ammo.reserve > 0) startReload(room, p);
  return true;
}

function switchSlot(p, slot) {
  if (!SLOTS.includes(slot) || p.currentSlot === slot) return false;
  p.currentSlot = slot;
  p.reloading = false; p.reloadSlot = null; p.burstLeft = 0;
  const weapon = WEAPONS[p.loadout[slot]];
  p.switchReadyAt = Date.now() + (weapon.fastSwitch ? 140 : 260);
  return true;
}

// 投射物の更新
function updateProjectiles(room, dt) {
  const map = MAP_BY_ID[room.mapId];
  const now = Date.now();
  const keep = [];
  for (const pr of room.projectiles) {
    pr.vy -= pr.gravity * dt;
    pr.x += pr.vx * dt; pr.y += pr.vy * dt; pr.z += pr.vz * dt;
    let dead = false;
    // 敵に直撃
    for (const p of room.players) {
      if (!p.alive || p.team === pr.team) continue;
      if (Math.abs(pr.x - p.x) < 0.45 && Math.abs(pr.z - p.z) < 0.45 &&
          pr.y > p.y - 0.1 && pr.y < p.y + 1.9) {
        const owner = room.players.find((q) => q.id === pr.ownerId) || null;
        if (pr.kind === 'arrow') {
          const headshot = pr.y > p.y + 1.42;
          applyDamage(room, p, pr.damage * (headshot ? 1.8 : 1), owner, 'bow',
            { x: pr.x, y: pr.y, z: pr.z }, headshot);
        } else {
          explode(room, pr);
        }
        dead = true;
        break;
      }
    }
    if (!dead) {
      // 遮蔽物・地面・境界
      let hitWorld = pr.y <= 0.05 ||
        Math.abs(pr.x) > map.width / 2 || Math.abs(pr.z) > map.depth / 2;
      if (!hitWorld) {
        for (const o of map.obstacles) {
          if (Math.abs(pr.x - o.x) <= o.w / 2 && Math.abs(pr.z - o.z) <= o.d / 2 &&
              pr.y >= o.y && pr.y <= o.y + o.h) { hitWorld = true; break; }
        }
      }
      if (hitWorld) {
        if (pr.kind === 'grenade' || pr.kind === 'flash') explode(room, pr);
        dead = true;
      } else if (now >= pr.fuseAt) {
        if (pr.kind === 'grenade' || pr.kind === 'flash') explode(room, pr);
        dead = true;
      }
    }
    if (!dead) keep.push(pr);
  }
  room.projectiles = keep;
}

// ---------------------------------------------------------------- 移動 (サーバー計算)
function updateMovement(room, p, dt) {
  const map = MAP_BY_ID[room.mapId];
  const now = Date.now();
  const inp = p.input;
  const fwd = { x: -Math.sin(p.yaw), z: -Math.cos(p.yaw) };
  const right = { x: Math.cos(p.yaw), z: -Math.sin(p.yaw) };
  let wishX = fwd.x * inp.forward + right.x * inp.strafe;
  let wishZ = fwd.z * inp.forward + right.z * inp.strafe;
  const wishLen = Math.hypot(wishX, wishZ);
  if (wishLen > 1) { wishX /= wishLen; wishZ /= wishLen; }
  const speedNow = Math.hypot(p.vx, p.vz);

  // スライディング開始: 走行中にしゃがみ
  if (p.grounded && !p.sliding && inp.crouch && !p.prevCrouch && speedNow > 4.2) {
    p.sliding = true;
    const len = speedNow || 1;
    p.slideDirX = p.vx / len; p.slideDirZ = p.vz / len;
    p.slideSpeed = Math.max(speedNow + 3.5, 9.5);
    p.slideUntil = now + 950;
  }
  if (p.sliding && (now >= p.slideUntil || !inp.crouch || p.slideSpeed < 2.5)) {
    if (!(p.grounded && inp.crouch && p.slideSpeed >= 2.5 && now < p.slideUntil + 400)) {
      p.sliding = false;
    } else if (now >= p.slideUntil) {
      p.slideUntil = now + 200; // 坂で加速中なら少し延長
    }
  }
  p.crouching = !p.sliding && inp.crouch && p.grounded;
  p.prevCrouch = inp.crouch;

  if (p.sliding) {
    // 坂で加速 / 平地で減速。入力で少し方向を変えられる。
    const ahead = supportHeight(map, p.x + p.slideDirX * 0.8, p.z + p.slideDirZ * 0.8, p.y + 2);
    const behind = supportHeight(map, p.x - p.slideDirX * 0.8, p.z - p.slideDirZ * 0.8, p.y + 2);
    p.slideSpeed += (behind - ahead) * 16 * dt; // 下りで加速
    p.slideSpeed -= 5.5 * dt;
    p.slideSpeed = clamp(p.slideSpeed, 0, 16);
    if (wishLen > 0.1) {
      p.slideDirX += wishX * 0.9 * dt; p.slideDirZ += wishZ * 0.9 * dt;
      const l = Math.hypot(p.slideDirX, p.slideDirZ) || 1;
      p.slideDirX /= l; p.slideDirZ /= l;
    }
    p.vx = p.slideDirX * p.slideSpeed;
    p.vz = p.slideDirZ * p.slideSpeed;
  } else {
    let maxSpeed = 6.0;
    if (inp.dash && inp.forward > 0) maxSpeed = 8.6;      // Shiftダッシュ
    if (p.crouching) maxSpeed = 3.0;
    const accel = p.grounded ? 42 : 9;                     // 空中制御は弱め
    const tx = wishX * maxSpeed, tz = wishZ * maxSpeed;
    p.vx += clamp(tx - p.vx, -accel * dt, accel * dt);
    p.vz += clamp(tz - p.vz, -accel * dt, accel * dt);
  }

  // ジャンプ (スライド中は勢いを保って跳ぶ)
  if (inp.jump && p.grounded) {
    p.vy = 8.4;
    p.grounded = false;
    if (p.sliding) {
      p.vx = p.slideDirX * (p.slideSpeed + 1.5);
      p.vz = p.slideDirZ * (p.slideSpeed + 1.5);
      p.sliding = false;
    }
  }

  // 水平移動 (軸ごとに衝突判定して壁ずり)
  const moveX = (p.vx + p.impulseX) * dt;
  const moveZ = (p.vz + p.impulseZ) * dt;
  const halfW = map.width / 2 - PLAYER_R, halfD = map.depth / 2 - PLAYER_R;
  let nx = clamp(p.x + moveX, -halfW, halfW);
  if (!collides(map, nx, p.z, p.y)) p.x = nx; else p.vx = 0;
  let nz = clamp(p.z + moveZ, -halfD, halfD);
  if (!collides(map, p.x, nz, p.y)) p.z = nz; else p.vz = 0;
  // 踏み込みインパルスは減衰
  const decay = Math.exp(-7 * dt);
  p.impulseX *= decay; p.impulseZ *= decay;

  // 垂直移動・重力・着地
  const support = supportHeight(map, p.x, p.z, p.y);
  if (p.grounded && p.vy <= 0) {
    if (support >= p.y - 0.55) {
      p.y = support; p.vy = 0; // 坂・段差に吸着 (下り坂でも浮かない)
    } else {
      p.grounded = false; p.vy = 0; // 崖から落ちる
    }
  }
  if (!p.grounded) {
    p.vy -= 24 * dt;
    p.y += p.vy * dt;
    const sup2 = supportHeight(map, p.x, p.z, Math.max(p.y, support));
    if (p.vy <= 0 && p.y <= sup2) {
      p.y = sup2; p.vy = 0; p.grounded = true;
    }
    if (p.y < 0) { p.y = 0; p.vy = 0; p.grounded = true; }
  }
}

// ---------------------------------------------------------------- CPU AI
function cpuThink(room, p, dt) {
  const map = MAP_BY_ID[room.mapId];
  const now = Date.now();
  const enemies = room.players.filter((q) => q.alive && q.team !== p.team);
  p.input = { forward: 0, strafe: 0, jump: false, crouch: false, dash: false };
  if (enemies.length === 0) return;
  // 最寄り敵
  let target = enemies[0], bestDist = Infinity;
  for (const e of enemies) {
    const d = Math.hypot(e.x - p.x, e.z - p.z);
    if (d < bestDist) { bestDist = d; target = e; }
  }
  const dx = target.x - p.x, dz = target.z - p.z;
  const dist = Math.max(0.001, Math.hypot(dx, dz));
  const eye = eyePos(p);
  const targetChest = { x: target.x, y: target.y + 1.1, z: target.z };
  const visible = hasLOS(map, eye, targetChest);

  // 反応時間: 新しく見えた敵には少し遅れて撃つ
  if (visible && p.cpuSeenTargetId !== target.id) {
    p.cpuSeenTargetId = target.id;
    p.cpuReactUntil = now + rand(220, 520) / p.cpuSkill;
  }
  if (!visible) p.cpuSeenTargetId = null;

  // 向き: 見えていれば敵、見えなければ敵方向へ進む
  const aimYaw = yawToFace(dx, dz);
  let yawDiff = aimYaw - p.yaw;
  while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
  while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
  p.yaw += clamp(yawDiff, -7 * dt, 7 * dt);
  p.pitch = clamp(Math.atan2(targetChest.y - eye.y, dist), -0.6, 0.6);

  // 武器ごとの理想距離
  const weapon = WEAPONS[p.loadout[p.currentSlot]];
  let ideal = 11;
  if (weapon.id === 'sniper' || weapon.id === 'bow') ideal = 19;
  else if (weapon.id === 'shotgun' || weapon.melee) ideal = 1.6;
  else if (weapon.id === 'uzi') ideal = 6;
  else if (p.currentSlot === 'utility') ideal = 10;

  // 移動: 理想距離まで詰める/離れる。射程内ではストレイフ。
  let wishWorldX = 0, wishWorldZ = 0;
  if (!visible || dist > ideal + 1.5) {
    wishWorldX = dx / dist; wishWorldZ = dz / dist;
    p.input.dash = dist > 9;
  } else if (dist < ideal - 2.5 && !weapon.melee) {
    wishWorldX = -dx / dist; wishWorldZ = -dz / dist;
  }
  if (visible && dist <= ideal + 3) {
    if (now > p.cpuStrafeUntil) {
      p.cpuStrafeDir = Math.random() < 0.5 ? -1 : 1;
      p.cpuStrafeUntil = now + rand(500, 1300);
    }
    wishWorldX += (-dz / dist) * p.cpuStrafeDir * 0.85;
    wishWorldZ += (dx / dist) * p.cpuStrafeDir * 0.85;
  }
  // 壁にぶつかったら横へ回り込む
  const probeX = p.x + wishWorldX * 1.1, probeZ = p.z + wishWorldZ * 1.1;
  if ((wishWorldX || wishWorldZ) && collides(map, probeX, probeZ, p.y)) {
    const px = -wishWorldZ * p.cpuStrafeDir, pz = wishWorldX * p.cpuStrafeDir;
    wishWorldX = px; wishWorldZ = pz;
    if (p.grounded && Math.random() < 0.3) p.input.jump = true;
  }
  // ワールド方向 -> ローカル入力
  const fwd = { x: -Math.sin(p.yaw), z: -Math.cos(p.yaw) };
  const right = { x: Math.cos(p.yaw), z: -Math.sin(p.yaw) };
  const wl = Math.hypot(wishWorldX, wishWorldZ);
  if (wl > 0.05) {
    wishWorldX /= wl; wishWorldZ /= wl;
    p.input.forward = clamp(wishWorldX * fwd.x + wishWorldZ * fwd.z, -1, 1);
    p.input.strafe = clamp(wishWorldX * right.x + wishWorldZ * right.z, -1, 1);
  }
  // たまにジャンプ / スライド
  if (p.grounded && now > p.cpuNextJumpAt && Math.random() < 0.012) {
    p.input.jump = true;
    p.cpuNextJumpAt = now + rand(1500, 4000);
  }
  if (p.grounded && now > p.cpuNextSlideAt && dist > 5 && Math.random() < 0.01) {
    p.cpuSlideUntil = now + 700;
    p.cpuNextSlideAt = now + rand(2500, 6000);
  }
  if (now < p.cpuSlideUntil) { // スライド中はしゃがみを押し続ける
    p.input.dash = true; p.input.forward = 1; p.input.crouch = true;
  }

  // 回復: HPが低くて回復キット持ちなら使う
  if (p.hp < 45 && p.loadout.utility === 'medkit' && p.ammo.utility.mag > 0 && p.currentSlot !== 'utility') {
    switchSlot(p, 'utility');
    return;
  }
  if (p.currentSlot === 'utility' && weapon.heal) {
    if (tryFire(room, p, p.yaw, p.pitch, 0)) switchSlot(p, 'primary');
    else if (p.hp >= 100 || p.ammo.utility.mag <= 0) switchSlot(p, 'primary');
    return;
  }
  // グレネード/フラッシュをたまに投げる
  if (now > p.cpuNextUtilityAt && visible && dist > 7 && dist < 17 &&
      (p.loadout.utility === 'grenade' || p.loadout.utility === 'flash') &&
      p.ammo.utility.mag > 0 && Math.random() < 0.008) {
    p.cpuNextUtilityAt = now + rand(6000, 12000);
    switchSlot(p, 'utility');
    setTimeout(() => {
      if (room.phase === 'playing' && p.alive && p.currentSlot === 'utility') {
        tryFire(room, p, p.yaw, p.pitch + 0.28, 0);
        switchSlot(p, 'primary');
      }
    }, 320);
    return;
  }
  if (p.currentSlot === 'utility') { switchSlot(p, 'primary'); return; }

  // 弾切れ: 予備があればリロード、なければサブへ
  const ammo = p.ammo[p.currentSlot];
  if (!weapon.melee && ammo.mag <= 0) {
    if (ammo.reserve > 0) { startReload(room, p); }
    else if (p.currentSlot === 'primary' && p.ammo.secondary.mag > 0) switchSlot(p, 'secondary');
    else if (p.currentSlot !== 'melee') switchSlot(p, 'melee');
    return;
  }
  // 近距離なら近接へ切り替えることも
  if (dist < 1.9 && p.currentSlot !== 'melee' && Math.random() < 0.02) {
    switchSlot(p, 'melee');
    return;
  }
  if (p.currentSlot === 'melee' && dist > 4) { switchSlot(p, 'primary'); return; }

  // 射撃: 視線が通り、射程内で、反応時間が過ぎたら。命中率にばらつき。
  if (visible && now >= p.cpuReactUntil && dist <= weapon.range * 0.95) {
    const err = (1.15 - p.cpuSkill) * 0.045 * (target.sliding ? 1.7 : 1);
    const aimErrYaw = (Math.random() + Math.random() - 1) * err;
    const aimErrPitch = (Math.random() + Math.random() - 1) * err * 0.7;
    // 頭を狙うことがある
    const headAim = Math.random() < 0.25 * p.cpuSkill;
    const pitch = Math.atan2((target.y + (headAim ? 1.6 : 1.05)) - eye.y, dist);
    tryFire(room, p, aimYaw + aimErrYaw, pitch + aimErrPitch, weapon.charge ? rand(0.6, 1) : 0);
  }
}

// ---------------------------------------------------------------- メインループ
function tickRoom(room, dt) {
  const now = Date.now();
  // フェーズ時間切れ
  if (room.phaseEndsAt && now >= room.phaseEndsAt) {
    if (room.phase === 'vote') finishVote(room);
    else if (room.phase === 'countdown') startPlaying(room);
    else if (room.phase === 'roundEnd') { room.round++; startCountdown(room); }
  }
  // リロード完了・バースト継続
  for (const p of room.players) {
    if (p.reloading && now >= p.reloadEndsAt) finishReload(p);
    if (p.burstLeft > 0 && now >= p.burstNextAt && room.phase === 'playing' && p.alive) {
      const weapon = WEAPONS[p.loadout[p.currentSlot]];
      const ammo = p.ammo[p.currentSlot];
      if (weapon.burst && ammo.mag > 0) {
        ammo.mag--;
        fireRay(room, p, weapon, p.burstYaw, p.burstPitch, 1);
        p.burstLeft--;
        p.burstNextAt = now + weapon.burstInterval;
        if (ammo.mag <= 0 && ammo.reserve > 0) startReload(room, p);
      } else {
        p.burstLeft = 0;
      }
    }
  }
  if (room.phase === 'playing') {
    for (const p of room.players) {
      if (!p.alive) continue;
      if (p.isCPU) cpuThink(room, p, dt);
      updateMovement(room, p, dt);
    }
    updateProjectiles(room, dt);
  }
}
setInterval(() => {
  const dt = TICK_MS / 1000;
  for (const room of rooms.values()) {
    try { tickRoom(room, dt); } catch (e) { console.error('tick error', room.code, e); }
  }
  // 空部屋の掃除 (人間ゼロ)
  for (const [code, room] of rooms) {
    if (!room.players.some((p) => !p.isCPU)) rooms.delete(code);
  }
}, TICK_MS);

// ---------------------------------------------------------------- アクション処理
function handleAction(room, player, body) {
  const type = body.type;
  const isHost = player.id === room.hostId;
  switch (type) {
    case 'ready': {
      if (room.phase !== 'lobby') return { error: 'ロビーでのみ変更できます' };
      player.ready = !!body.ready;
      return {};
    }
    case 'mode': {
      if (!isHost) return { error: 'ホストのみ変更できます' };
      if (room.phase !== 'lobby') return { error: 'ロビーでのみ変更できます' };
      if (![1, 2, 3].includes(body.mode)) return { error: 'モードが不正です' };
      room.mode = body.mode;
      return {};
    }
    case 'cpu': {
      if (!isHost) return { error: 'ホストのみ変更できます' };
      if (room.phase !== 'lobby') return { error: 'ロビーでのみ変更できます' };
      room.cpuFill = !!body.cpuFill;
      return {};
    }
    case 'start': {
      if (!isHost) return { error: 'ホストのみ開始できます' };
      if (room.phase !== 'lobby') return { error: 'すでに開始しています' };
      const c = teamCounts(room, true);
      if (c.blue > room.mode || c.red > room.mode) {
        return { error: '人数に対してモードが小さいです。モードを大きくしてください' };
      }
      if (!room.cpuFill && (c.blue === 0 || c.red === 0)) {
        return { error: 'CPU補完OFFでは両チームに人が必要です' };
      }
      fillCPUs(room);
      room.scores = { blue: 0, red: 0 };
      room.round = 1;
      for (const p of room.players) { p.kills = 0; p.deaths = 0; }
      startVote(room);
      return {};
    }
    case 'vote': {
      if (room.phase !== 'vote') return { error: '投票中ではありません' };
      if (!MAP_BY_ID[body.mapId]) return { error: 'マップが不正です' };
      room.votes[player.id] = body.mapId;
      checkVoteEarlyEnd(room);
      return {};
    }
    case 'loadout': {
      if (!['lobby', 'vote', 'countdown', 'roundEnd', 'finished'].includes(room.phase)) {
        return { error: '対戦中はロードアウトを変更できません' };
      }
      const lo = body.loadout || {};
      const next = Object.assign({}, player.loadout);
      for (const slot of SLOTS) {
        if (lo[slot] === undefined) continue;
        const w = WEAPONS[lo[slot]];
        if (!w) return { error: '武器が不正です: ' + lo[slot] };
        if (w.slot !== slot) return { error: w.name + ' は ' + slot + ' には装備できません' };
        next[slot] = lo[slot];
      }
      player.loadout = next;
      player.ammo = freshAmmo(next);
      player.reloading = false;
      return {};
    }
    case 'input': {
      const inp = body.input || {};
      player.input = {
        forward: clamp(Number(inp.forward) || 0, -1, 1),
        strafe: clamp(Number(inp.strafe) || 0, -1, 1),
        jump: !!inp.jump, crouch: !!inp.crouch, dash: !!inp.dash,
      };
      if (typeof body.yaw === 'number') player.yaw = body.yaw;
      if (typeof body.pitch === 'number') player.pitch = clamp(body.pitch, -1.45, 1.45);
      return {};
    }
    case 'fire': {
      if (typeof body.yaw === 'number') player.yaw = body.yaw;
      if (typeof body.pitch === 'number') player.pitch = clamp(body.pitch, -1.45, 1.45);
      const fired = tryFire(room, player, player.yaw, player.pitch, clamp(Number(body.charge) || 0, 0, 1));
      return { fired };
    }
    case 'reload': {
      if (room.phase === 'playing') startReload(room, player);
      return {};
    }
    case 'switch': {
      if (!SLOTS.includes(body.slot)) return { error: 'スロットが不正です' };
      switchSlot(player, body.slot);
      return {};
    }
    case 'rematch': {
      if (room.phase !== 'finished' && room.phase !== 'roundEnd') {
        return { error: '試合終了後に再戦できます' };
      }
      // 人数がモードに合わない場合 (途中参加など) はCPUを詰め直す
      fillCPUs(room);
      room.scores = { blue: 0, red: 0 };
      room.round = 1;
      for (const p of room.players) { p.kills = 0; p.deaths = 0; }
      startVote(room);
      return {};
    }
    case 'lobby': {
      if (room.phase === 'lobby') return {};
      backToLobby(room);
      return {};
    }
    case 'leave': {
      room.players = room.players.filter((p) => p.id !== player.id);
      if (room.hostId === player.id) {
        const nextHost = room.players.find((p) => !p.isCPU);
        room.hostId = nextHost ? nextHost.id : null;
      }
      pushEvent(room, 'banner', { text: player.name + ' が退出しました' });
      if (!room.players.some((p) => !p.isCPU)) rooms.delete(room.code);
      else checkRoundEnd(room);
      return { left: true };
    }
    default:
      return { error: '不明なアクションです: ' + type };
  }
}

// ---------------------------------------------------------------- HTTP
function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 65536) req.destroy();
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}
function authPlayer(room, playerId, token) {
  if (!room || !playerId || !token) return null;
  const p = room.players.find((q) => q.id === playerId && !q.isCPU);
  return p && p.token === token ? p : null;
}

const FALLBACK_HTML = '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">' +
  '<title>FPS</title></head><body style="font-family:sans-serif;background:#11151c;color:#eaf6f8">' +
  '<h1>FPS</h1><p>クライアント準備中です。サーバーは起動しています。</p></body></html>';

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/') {
      const indexPath = path.join(PUBLIC_DIR, 'index.html');
      let html = FALLBACK_HTML;
      try { html = fs.readFileSync(indexPath, 'utf8'); } catch { /* 未完成なら仮ページ */ }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204); res.end(); return;
    }
    // public 配下の静的ファイル (index.html 以外が増えた場合用)
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
      if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
        res.writeHead(200, { 'Content-Type': (types[path.extname(filePath)] || 'application/octet-stream') + '; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(filePath));
        return;
      }
      sendJSON(res, 404, { ok: false, error: 'not found' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      sendJSON(res, 200, { ok: true });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/config') {
      sendJSON(res, 200, { weapons: WEAPONS, maps: MAPS, modes: [1, 2, 3] });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/state') {
      const room = rooms.get(String(url.searchParams.get('room') || '').toUpperCase());
      if (!room) { sendJSON(res, 404, { ok: false, error: '部屋が見つかりません' }); return; }
      sendJSON(res, 200, { snapshot: snapshot(room) });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      const room = rooms.get(String(url.searchParams.get('room') || '').toUpperCase());
      const player = authPlayer(room, url.searchParams.get('playerId'), url.searchParams.get('token'));
      if (!room || !player) { sendJSON(res, 401, { ok: false, error: '認証に失敗しました' }); return; }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const send = () => {
        if (!rooms.has(room.code)) return;
        res.write('data: ' + JSON.stringify(snapshot(room)) + '\n\n');
      };
      send();
      const timer = setInterval(send, TICK_MS); // 約20Hz
      req.on('close', () => clearInterval(timer));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await readBody(req);
      if (!body || !String(body.name || '').trim()) { sendJSON(res, 400, { ok: false, error: '名前が必要です' }); return; }
      const { room, player } = createRoom(body.name, body.mode, body.cpuFill);
      sendJSON(res, 200, { roomCode: room.code, playerId: player.id, token: player.token, snapshot: snapshot(room) });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/rooms/join') {
      const body = await readBody(req);
      if (!body || !String(body.name || '').trim()) { sendJSON(res, 400, { ok: false, error: '名前が必要です' }); return; }
      const room = rooms.get(String(body.code || '').toUpperCase());
      if (!room) { sendJSON(res, 404, { ok: false, error: '部屋が見つかりません' }); return; }
      const result = joinRoom(room, body.name);
      if (result.error) { sendJSON(res, 400, { ok: false, error: result.error }); return; }
      sendJSON(res, 200, { roomCode: room.code, playerId: result.player.id, token: result.player.token, snapshot: snapshot(room) });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/action') {
      const body = await readBody(req);
      if (!body) { sendJSON(res, 400, { ok: false, error: 'JSONが不正です' }); return; }
      const room = rooms.get(String(body.roomCode || '').toUpperCase());
      const player = authPlayer(room, body.playerId, body.token);
      if (!room || !player) { sendJSON(res, 401, { ok: false, error: '認証に失敗しました' }); return; }
      const result = handleAction(room, player, body);
      if (result.error) { sendJSON(res, 200, { ok: false, error: result.error, snapshot: snapshot(room) }); return; }
      const out = { ok: true };
      if (result.fired !== undefined) out.fired = result.fired;
      if (rooms.has(room.code)) out.snapshot = snapshot(room);
      sendJSON(res, 200, out);
      return;
    }
    if (req.method === 'POST' && pathname === '/api/test') {
      if (!TEST_MODE) { sendJSON(res, 404, { ok: false, error: 'not found' }); return; }
      const body = await readBody(req);
      const room = body && rooms.get(String(body.roomCode || '').toUpperCase());
      if (!room) { sendJSON(res, 404, { ok: false, error: '部屋が見つかりません' }); return; }
      const p = room.players.find((q) => q.id === body.playerId);
      if (body.action === 'teleport' && p) {
        if (typeof body.x === 'number') p.x = body.x;
        if (typeof body.y === 'number') p.y = body.y;
        if (typeof body.z === 'number') p.z = body.z;
        if (typeof body.yaw === 'number') p.yaw = body.yaw;
        p.vx = 0; p.vy = 0; p.vz = 0; p.grounded = p.y <= 0;
      } else if (body.action === 'setHp' && p) {
        p.hp = clamp(Number(body.hp) || 0, 0, 100);
        p.alive = p.hp > 0;
      } else if (body.action === 'setScore' && body.scores) {
        if (typeof body.scores.blue === 'number') room.scores.blue = body.scores.blue;
        if (typeof body.scores.red === 'number') room.scores.red = body.scores.red;
      } else {
        sendJSON(res, 400, { ok: false, error: 'テストアクションが不正です' });
        return;
      }
      sendJSON(res, 200, { ok: true, snapshot: snapshot(room) });
      return;
    }

    sendJSON(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJSON(res, 500, { ok: false, error: 'サーバーエラー' });
  }
});

server.listen(PORT, () => {
  console.log('fps server listening on http://localhost:' + PORT +
    (FAST ? ' (FAST)' : '') + (TEST_MODE ? ' (TEST)' : ''));
});
