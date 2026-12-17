'use strict';
/* FPS 自動テスト: サーバーを子プロセス起動して fetch で検証する。 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = 34567;
const BASE = 'http://127.0.0.1:' + PORT;
let pass = 0, fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else {
    fail++; failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, pathname, body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTMLなど */ }
  return { status: res.status, json, text };
}
async function state(code) {
  const r = await req('GET', '/api/state?room=' + code);
  return r.json && r.json.snapshot;
}
async function waitPhase(code, phases, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  let snap = null;
  while (Date.now() < deadline) {
    snap = await state(code);
    if (snap && phases.includes(snap.phase)) return snap;
    await sleep(90);
  }
  return snap;
}
function playerOf(snap, id) { return snap.players.find((p) => p.id === id); }

async function main() {
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT), RIVALS_FAST: '1', RIVALS_TEST: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });
  try {
    // 起動待ち
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try {
        const r = await req('GET', '/api/health');
        up = r.status === 200 && r.json && r.json.ok === true;
      } catch { await sleep(100); }
    }
    check('health', up, serverLog.trim().split('\n').pop());

    // config
    const cfg = (await req('GET', '/api/config')).json;
    const weaponIds = Object.keys(cfg.weapons || {});
    check('config: 武器14種以上', weaponIds.length >= 14, weaponIds.length + '種');
    check('config: マップ3つ', Array.isArray(cfg.maps) && cfg.maps.length === 3);
    check('config: モード [1,2,3]', JSON.stringify(cfg.modes) === '[1,2,3]');
    const slots = new Set(weaponIds.map((id) => cfg.weapons[id].slot));
    check('config: 4スロットそろう', ['primary', 'secondary', 'melee', 'utility'].every((s) => slots.has(s)));
    check('config: ARは13dmg/110ms/mag20',
      cfg.weapons.ar.damage === 13 && cfg.weapons.ar.interval === 110 && cfg.weapons.ar.mag === 20);
    check('config: スポーン各3・青は東向き',
      cfg.maps.every((m) => m.spawns.blue.length === 3 && m.spawns.red.length === 3 &&
        Math.abs(m.spawns.blue[0].yaw + Math.PI / 2) < 0.01 && Math.abs(m.spawns.red[0].yaw - Math.PI / 2) < 0.01));

    // CPU補完OFFで相手なしは開始不可
    const solo = (await req('POST', '/api/rooms', { name: 'ソロ', mode: 1, cpuFill: false })).json;
    const soloStart = await req('POST', '/api/action',
      { roomCode: solo.roomCode, playerId: solo.playerId, token: solo.token, type: 'start' });
    check('CPU補完OFF・相手なしでは開始不可', soloStart.json.ok === false, JSON.stringify(soloStart.json));
    await req('POST', '/api/action',
      { roomCode: solo.roomCode, playerId: solo.playerId, token: solo.token, type: 'leave' });

    // 部屋作成・参加
    const a = (await req('POST', '/api/rooms', { name: 'あきら', mode: 1, cpuFill: false })).json;
    check('部屋作成 (コード6文字)', typeof a.roomCode === 'string' && a.roomCode.length === 6 && !!a.token);
    const b = (await req('POST', '/api/rooms/join', { code: a.roomCode, name: 'ゆうき' })).json;
    check('部屋参加', !!b.playerId && b.roomCode === a.roomCode);
    let snap = await state(a.roomCode);
    const pa = playerOf(snap, a.playerId), pb = playerOf(snap, b.playerId);
    check('チーム自動振り分け (青/赤)', pa.team !== pb.team, pa.team + '/' + pb.team);
    const actA = (body) => req('POST', '/api/action',
      Object.assign({ roomCode: a.roomCode, playerId: a.playerId, token: a.token }, body));
    const actB = (body) => req('POST', '/api/action',
      Object.assign({ roomCode: a.roomCode, playerId: b.playerId, token: b.token }, body));
    const testApi = (body) => req('POST', '/api/test', Object.assign({ roomCode: a.roomCode }, body));

    // モード設定
    let r = await actA({ type: 'mode', mode: 2 });
    check('モード設定 2v2', r.json.ok && r.json.snapshot.mode === 2);
    r = await actA({ type: 'mode', mode: 1 });
    check('モード設定 1v1へ戻す', r.json.ok && r.json.snapshot.mode === 1);
    r = await actB({ type: 'mode', mode: 3 });
    check('非ホストはモード変更不可', r.json.ok === false);

    // ロードアウト変更と不正拒否
    r = await actA({ type: 'loadout', loadout: { primary: 'sniper', secondary: 'revolver', melee: 'katana', utility: 'medkit' } });
    check('ロードアウト変更', r.json.ok && playerOf(r.json.snapshot, a.playerId).loadout.primary === 'sniper');
    r = await actA({ type: 'loadout', loadout: { primary: 'handgun' } });
    check('slotに合わない武器は拒否', r.json.ok === false);
    r = await actA({ type: 'loadout', loadout: { primary: 'ar', secondary: 'handgun', melee: 'fists', utility: 'grenade' } });
    check('ロードアウトを戻す', r.json.ok && playerOf(r.json.snapshot, a.playerId).loadout.primary === 'ar');

    // 開始 -> 投票 -> countdown -> playing
    await actA({ type: 'ready', ready: true });
    await actB({ type: 'ready', ready: true });
    r = await actA({ type: 'start' });
    check('開始で投票フェーズ', r.json.ok && r.json.snapshot.phase === 'vote', r.json.snapshot && r.json.snapshot.phase);
    await actA({ type: 'vote', mapId: 'arena' });
    r = await actB({ type: 'vote', mapId: 'arena' });
    check('全員投票で早期終了しアリーナ決定',
      r.json.snapshot.mapId === 'arena' && ['countdown', 'playing'].includes(r.json.snapshot.phase),
      r.json.snapshot.phase + '/' + r.json.snapshot.mapId);
    snap = await waitPhase(a.roomCode, ['playing']);
    check('countdownを経てplaying', snap && snap.phase === 'playing', snap && snap.phase);

    // 遮蔽物で弾が止まる (中央の柱 x=0 を挟む)
    await testApi({ action: 'teleport', playerId: a.playerId, x: -4, y: 0, z: 0, yaw: -Math.PI / 2 });
    await testApi({ action: 'teleport', playerId: b.playerId, x: 4, y: 0, z: 0, yaw: Math.PI / 2 });
    await actA({ type: 'fire', yaw: -Math.PI / 2, pitch: 0 });
    snap = await state(a.roomCode);
    check('遮蔽物で弾が止まる (HP不変)', playerOf(snap, b.playerId).hp === 100,
      'hp=' + playerOf(snap, b.playerId).hp);

    // 射撃命中でHP減少 (遮蔽のないレーン z=8)
    await sleep(180);
    await testApi({ action: 'teleport', playerId: a.playerId, x: -4, y: 0, z: 8, yaw: -Math.PI / 2 });
    await testApi({ action: 'teleport', playerId: b.playerId, x: 2, y: 0, z: 8, yaw: Math.PI / 2 });
    await actA({ type: 'fire', yaw: -Math.PI / 2, pitch: 0 });
    snap = await state(a.roomCode);
    check('射撃命中でHP減少', playerOf(snap, b.playerId).hp < 100, 'hp=' + playerOf(snap, b.playerId).hp);
    check('shot/hitイベントがseq付きで出る',
      snap.events.some((e) => e.type === 'shot' && typeof e.seq === 'number') &&
      snap.events.some((e) => e.type === 'hit'));

    // ラウンド終了とスコア
    await testApi({ action: 'setHp', playerId: b.playerId, hp: 10 });
    await sleep(180);
    await actA({ type: 'fire', yaw: -Math.PI / 2, pitch: 0 });
    snap = await state(a.roomCode);
    check('全滅でラウンド終了・スコア加算',
      ['roundEnd', 'finished'].includes(snap.phase) && snap.scores.blue === 1 && snap.winner === 'blue',
      snap.phase + ' ' + JSON.stringify(snap.scores));
    check('キル/デス集計', playerOf(snap, a.playerId).kills === 1 && playerOf(snap, b.playerId).deaths === 1);

    // 次ラウンド -> setScore -> 先取5でfinished
    snap = await waitPhase(a.roomCode, ['playing']);
    check('次ラウンド開始 (全員復活)', snap && snap.phase === 'playing' &&
      snap.players.every((p) => p.alive && p.hp === 100));
    await testApi({ action: 'setScore', scores: { blue: 4, red: 0 } });
    await testApi({ action: 'teleport', playerId: a.playerId, x: -4, y: 0, z: 8, yaw: -Math.PI / 2 });
    await testApi({ action: 'teleport', playerId: b.playerId, x: 2, y: 0, z: 8, yaw: Math.PI / 2 });
    await testApi({ action: 'setHp', playerId: b.playerId, hp: 10 });
    await sleep(180);
    await actA({ type: 'fire', yaw: -Math.PI / 2, pitch: 0 });
    snap = await state(a.roomCode);
    check('先取5でfinished', snap.phase === 'finished' && snap.scores.blue === 5 && snap.winner === 'blue',
      snap.phase + ' ' + JSON.stringify(snap.scores));

    // rematch -> vote、lobbyへ戻る
    r = await actA({ type: 'rematch' });
    check('rematchでスコアリセットして投票へ',
      r.json.ok && r.json.snapshot.phase === 'vote' &&
      r.json.snapshot.scores.blue === 0 && r.json.snapshot.scores.red === 0,
      r.json.snapshot && r.json.snapshot.phase);
    r = await actA({ type: 'lobby' });
    check('lobbyでロビーへ戻る', r.json.ok && r.json.snapshot.phase === 'lobby');

    // CPU補完人数とCPUが動くこと・人間の移動
    const c = (await req('POST', '/api/rooms', { name: 'ホスト', mode: 2, cpuFill: true })).json;
    const actC = (body) => req('POST', '/api/action',
      Object.assign({ roomCode: c.roomCode, playerId: c.playerId, token: c.token }, body));
    r = await actC({ type: 'start' });
    check('CPU補完: 開始で投票へ', r.json.ok && r.json.snapshot.phase === 'vote');
    snap = r.json.snapshot;
    const cpuCount = snap.players.filter((p) => p.isCPU).length;
    const blueCount = snap.players.filter((p) => p.team === 'blue').length;
    const redCount = snap.players.filter((p) => p.team === 'red').length;
    check('CPU補完人数 (2v2=計4人・CPU3人)', snap.players.length === 4 && cpuCount === 3 && blueCount === 2 && redCount === 2,
      'players=' + snap.players.length + ' cpu=' + cpuCount);
    await actC({ type: 'vote', mapId: 'warehouse' }); // CPU票で別マップになることもある
    snap = await waitPhase(c.roomCode, ['playing']);
    check('CPU戦がplayingになる', snap && snap.phase === 'playing', snap && snap.phase + '/' + snap.mapId);
    const cpuBefore = snap.players.filter((p) => p.isCPU).map((p) => ({ id: p.id, x: p.x, z: p.z }));
    const hostBefore = playerOf(snap, c.playerId);
    await actC({ type: 'input', input: { forward: 1, strafe: 0, jump: false, crouch: false, dash: true }, yaw: -Math.PI / 2, pitch: 0 });
    await sleep(1100);
    snap = await state(c.roomCode);
    const cpuMoved = cpuBefore.some((before) => {
      const now = playerOf(snap, before.id);
      return now && Math.hypot(now.x - before.x, now.z - before.z) > 0.8;
    });
    check('CPUが動く', cpuMoved);
    const hostNow = playerOf(snap, c.playerId);
    check('人間入力でサーバー移動 (東へ進む)', hostNow.x > hostBefore.x + 1,
      hostBefore.x + ' -> ' + hostNow.x);

    // SSEでスナップショットが届く
    let sseOk = false;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch(BASE + '/api/events?room=' + c.roomCode +
        '&playerId=' + c.playerId + '&token=' + c.token, { signal: ctrl.signal });
      const reader = res.body.getReader();
      const { value } = await reader.read();
      const text = new TextDecoder().decode(value || new Uint8Array());
      sseOk = res.status === 200 && text.startsWith('data: ') && text.includes('"phase"');
      clearTimeout(timer);
      ctrl.abort();
    } catch { /* sseOk=falseのまま */ }
    check('SSEスナップショット受信', sseOk);

    // トップページ
    const top = await req('GET', '/');
    check('トップページ取得', top.status === 200 && top.text.includes('<html'), 'status=' + top.status);

    // public/index.html があればインラインJS構文チェック
    const indexPath = path.join(__dirname, 'public', 'index.html');
    if (fs.existsSync(indexPath)) {
      const html = fs.readFileSync(indexPath, 'utf8');
      const scripts = [];
      const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
      let m;
      while ((m = re.exec(html)) !== null) {
        if (/\bsrc\s*=/.test(m[1])) continue;
        if (m[2].trim()) scripts.push(m[2]);
      }
      let syntaxOk = true, syntaxErr = '';
      for (const code of scripts) {
        try { new Function(code); } catch (e) { syntaxOk = false; syntaxErr = e.message; }
      }
      check('index.html インラインJS構文 (' + scripts.length + '本)', syntaxOk, syntaxErr);

      // 敵ラベル: 名前は出さず、HPバーは壁越しで隠す遮蔽判定があること
      check('敵の名前ラベルは非表示', html.includes('.plabel.enemy .pn{display:none}') &&
        html.includes("var labelName=ally?p.name:''"));
      const segStart = html.indexOf('function segmentHitsBox');
      const segEnd = html.indexOf('function enemyHpVisible');
      let segOk = false, segErr = '';
      try {
        const segmentHitsBox = new Function(
          html.slice(segStart, segEnd) + '; return segmentHitsBox;')();
        const wall = { x: 0, y: 0, z: 0, w: 6, h: 3, d: 1 };
        segOk =
          segmentHitsBox(0, 1.6, 8, 0, 1.5, -8, wall) === true &&   // 壁越しは遮蔽
          segmentHitsBox(8, 1.6, 8, 8, 1.5, -8, wall) === false &&  // 壁の横は見える
          segmentHitsBox(0, 4.5, 8, 0, 4.4, -8, wall) === false &&  // 壁の上は見える
          segmentHitsBox(0, 1.6, 0, 0, 1.5, -8, wall) === false;   // カメラが壁内なら無視
      } catch (e) { segErr = e.message; }
      check('遮蔽判定 segmentHitsBox (壁越し/横/上/壁内)', segOk, segErr);
      check('敵HPは視線が通るときだけ表示', html.includes('if(!ally&&!enemyHpVisible(m))'));

      // モバイル: 射撃ボタンのドラッグで視点移動、タッチID分離
      check('射撃ボタンドラッグで視点移動',
        html.includes("bindBtn('btnFire',firePress,fireRelease,applyLook)"));
      check('タッチIDごとに操作分離 (スティック/視点/ボタン)',
        html.includes('findTouch(e.changedTouches,stickId)') &&
        html.includes('findTouch(e.changedTouches,lookId)') &&
        html.includes('findTouch(e.changedTouches,activeId)'));
    } else {
      console.log('  SKIP index.html 構文チェック (未作成)');
    }
  } finally {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      sleep(3000).then(() => child.kill('SIGKILL')),
    ]);
  }

  console.log('\n結果: PASS ' + pass + ' / FAIL ' + fail);
  if (fail > 0) {
    console.log('失敗項目:\n- ' + failures.join('\n- '));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('テスト実行エラー:', e);
  process.exit(1);
});
