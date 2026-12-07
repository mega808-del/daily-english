/* 매일영어 · Daily English 3000
   단일 파일 앱 로직 · localStorage 저장 · speechSynthesis 재생 */
(function () {
  'use strict';

  var DATA = window.DE_DATA;
  var view = document.getElementById('view');
  var toastEl = document.getElementById('toast');
  var modalHost = document.getElementById('modalHost');
  if (!DATA || !view) return;

  var LS = 'dailyenglish.v1';
  var LSPIN = 'dailyenglish.pin.v1';
  var LSUNLOCK = 'dailyenglish.unlocked.v1';
  var TOTAL = DATA.total || 3000;

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ============================================================
     1. 데이터 색인
     ============================================================ */
  var GROUPS = [], ITEMS = [], BYID = {}, STAGES = {}, PARTS = {};
  DATA.parts.forEach(function (part) {
    PARTS[part.id] = part;
    part.groups.forEach(function (g) {
      g.partId = part.id;
      g.items = [];
      g.stageList = [];
      GROUPS.push(g);
      g.stages.forEach(function (st) {
        st.group = g;
        st.partId = part.id;
        STAGES[st.id] = st;
        g.stageList.push(st);
        st.items.forEach(function (it) {
          it.group = g;
          it.gid = g.id;
          it.gtitle = g.title;
          it.gsub = g.sub;
          it.stageId = st.id;
          it.stageNo = st.no;
          it.partId = part.id;
          it.no = Number(String(it.id).slice(-2)) || 1;
          it.hay = (it.en + ' ' + it.ko + ' ' + g.title + ' ' + g.sub).toLowerCase();
          ITEMS.push(it);
          BYID[it.id] = it;
          g.items.push(it);
        });
      });
    });
  });

  var FIRST_STAGE = GROUPS.length ? GROUPS[0].stageList[0] : null;

  function groupOf(st) { return st.group; }
  function partOf(g) { return PARTS[g.partId]; }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /* ============================================================
     2. 저장
     ============================================================ */
  function defaultProgress() {
    return { done: {}, star: {}, last: null, rate: 0.8, hideKo: false, part: 'p1' };
  }
  var progress = (function () {
    try {
      var raw = JSON.parse(localStorage.getItem(LS) || 'null');
      if (!raw || typeof raw !== 'object') return defaultProgress();
      var p = defaultProgress();
      if (raw.done && typeof raw.done === 'object') p.done = raw.done;
      if (raw.star && typeof raw.star === 'object') p.star = raw.star;
      if (raw.last && raw.last.stageId && STAGES[raw.last.stageId]) p.last = raw.last;
      if (typeof raw.rate === 'number' && [0.5, 0.8, 1].indexOf(raw.rate) >= 0) p.rate = raw.rate;
      if (typeof raw.hideKo === 'boolean') p.hideKo = raw.hideKo;
      if (raw.part === 'p1' || raw.part === 'p2') p.part = raw.part;
      return p;
    } catch (e) { return defaultProgress(); }
  })();

  var saveTimer = null;
  function save(now) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (now) {
      try { localStorage.setItem(LS, JSON.stringify(progress)); } catch (e) {}
      return;
    }
    saveTimer = setTimeout(function () {
      saveTimer = null;
      try { localStorage.setItem(LS, JSON.stringify(progress)); } catch (e) {}
    }, 120);
  }

  /* ============================================================
     3. PIN 잠금
     ============================================================ */
  function djb2(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16);
  }
  function hashPin(pin, salt) {
    var a = djb2(salt + '|' + pin + '|' + salt);
    var b = djb2(pin.split('').reverse().join('') + '::' + salt);
    return a + '-' + b;
  }
  function newSalt() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3); }

  var pin = (function () {
    try {
      var raw = JSON.parse(localStorage.getItem(LSPIN) || 'null');
      if (raw && raw.hash && raw.salt) return { salt: raw.salt, hash: raw.hash, enabled: raw.enabled !== false };
    } catch (e) {}
    var salt = newSalt();
    var p = { salt: salt, hash: hashPin('0101', salt), enabled: true };
    try { localStorage.setItem(LSPIN, JSON.stringify(p)); } catch (e) {}
    return p;
  })();
  function savePin() { try { localStorage.setItem(LSPIN, JSON.stringify(pin)); } catch (e) {} }
  function isUnlocked() { try { return localStorage.getItem(LSUNLOCK) === '1'; } catch (e) { return false; } }
  function setUnlocked(v) {
    try {
      if (v) localStorage.setItem(LSUNLOCK, '1');
      else localStorage.removeItem(LSUNLOCK);
    } catch (e) {}
  }
  function needsLock() { return !!pin.enabled && !isUnlocked(); }

  /* ============================================================
     4. 음성 재생
     ------------------------------------------------------------
     안드로이드 크롬에서도 끝까지 들리도록 정리한 방식.
     · 첫 발화는 클릭 이벤트 안에서 곧바로 speak() 한다 (사용자 제스처 유지).
     · 문장 사이에서는 cancel() 을 부르지 않는다 (다음 발화가 묻히는 원인).
     · 발화 객체를 전역에 붙들어 둔다 (GC 로 onend 가 사라지는 문제 방지).
     · onstart·끝 감시 타이머, 멈춤 상태면 resume(), 오류 시 한 번 다시 시도.
     ============================================================ */
  var synth = window.speechSynthesis || null;
  var voices = [];
  var SETTLE_MS = 120;        /* cancel() → speak() 사이 여유 */
  var START_WAIT_MS = 2500;   /* onstart 가 이 시간 안에 안 오면 다시 시도 */
  var END_GUARD_MS = 2000;    /* onend 가 안 올 때 다시 확인하는 간격 */
  var KEEPALIVE_MS = 5000;    /* 재생 중 멈춤 상태를 풀어 주는 주기 */

  function refreshVoices() {
    if (!synth || typeof synth.getVoices !== 'function') return;
    try { voices = synth.getVoices() || []; } catch (e) { voices = []; }
  }
  refreshVoices();
  if (synth) {
    if (typeof synth.addEventListener === 'function') synth.addEventListener('voiceschanged', refreshVoices);
    else synth.onvoiceschanged = refreshVoices;
    setTimeout(refreshVoices, 700);
  }

  var voiceCache = null;
  function voiceList() {
    if (!synth) return [];
    try {
      if (typeof synth.getVoices === 'function') {
        var l = synth.getVoices();
        if (l && l.length) { voices = l; return l; }
      }
    } catch (e) {}
    return voices || [];
  }
  function pickVoice() {
    var list = voiceList();
    if (!list.length) return null;
    if (voiceCache) {
      for (var j = 0; j < list.length; j++) {
        if (list[j] === voiceCache ||
            (list[j].name === voiceCache.name && list[j].lang === voiceCache.lang)) return voiceCache;
      }
      voiceCache = null;
    }
    var en = [];
    for (var i = 0; i < list.length; i++) if (/^en([-_]|$)/i.test(list[i].lang || '')) en.push(list[i]);
    if (!en.length) return null;
    /* 기기 내장 음성(localService)을 우선한다. 안드로이드에서 네트워크 음성은 조용히 실패하기도 한다. */
    function score(v) {
      var s = 0, lang = String(v.lang || '').toLowerCase(), name = String(v.name || '').toLowerCase();
      if (lang.indexOf('en-us') === 0) s += 40;
      else if (lang.indexOf('en-gb') === 0) s += 24;
      if (v.localService) s += 30; else s -= 15;
      if (name.indexOf('google us english') >= 0) s += 18;
      if (name.indexOf('samsung') >= 0) s += 8;
      if (name.indexOf('google') >= 0) s += 4;
      if (name.indexOf('female') >= 0) s += 2;
      return s;
    }
    en.sort(function (a, b) { return score(b) - score(a); });
    voiceCache = en[0];
    return voiceCache;
  }

  var player = { on: false, token: 0, utt: null, busy: false, blocked: 0 };

  function speechAvailable() { return !!synth && typeof SpeechSynthesisUtterance === 'function'; }
  function synthBusy() {
    try { return !!(synth && (synth.speaking || synth.pending)); } catch (e) { return false; }
  }
  function cancelSpeech() {
    if (!synth) return;
    try { synth.cancel(); } catch (e) {}
    /* pause 상태에서 cancel 하면 paused 가 계속 true 로 남는다 */
    try { if (synth.paused) synth.resume(); } catch (e) {}
  }
  function playBtn() { return $('#reviewPlay') || $('#playAll'); }
  function setPlayLabel(playing) {
    var b = playBtn();
    if (!b) return;
    var review = b.id === 'reviewPlay';
    b.textContent = playing ? '⏸ 재생 중…' : (review ? '▶ 복습 전체 듣기' : '▶ 단계 전체 듣기');
    b.setAttribute('aria-pressed', playing ? 'true' : 'false');
  }
  function clearPlaying() { $$('.sent.playing').forEach(function (el) { el.classList.remove('playing'); }); }

  function blockNotice() {
    player.on = false;
    player.token++;
    player.busy = false;
    player.blocked = 0;
    cancelSpeech();
    clearPlaying();
    setPlayLabel(false);
    toast('브라우저가 음성을 막았어요. 화면을 한 번 누른 뒤 ▶ 를 다시 눌러 주세요.');
  }

  function stopPlayback(silent) {
    player.on = false;
    player.token++;
    if (player.utt) {
      try { player.utt.onend = null; player.utt.onerror = null; } catch (e) {}
      player.utt = null;
    }
    cancelSpeech();
    clearPlaying();
    setPlayLabel(false);
    if (!silent) { player.busy = false; player.blocked = 0; }
  }

  function speakAsync(text, token) {
    return new Promise(function (resolve) {
      if (!synth) { resolve(false); return; }

      var utt = null, settled = false, started = false, retries = 0, guard = 0;
      var idleWaits = 0, timer = null, keepalive = null;
      var body = String(text || '');
      var words = body.split(/\s+/).filter(Boolean).length;
      var rate = Math.max(0.1, progress.rate || 0.8);
      var estimate = Math.max(2600, Math.round((words / 2.2) * (1000 / rate)) + 2000);

      function clearTimer() { if (timer) { clearTimeout(timer); timer = null; } }
      function stopKeep() { if (keepalive) { clearInterval(keepalive); keepalive = null; } }
      function stale() { return !player.on || player.token !== token; }

      function finish(ok) {
        if (settled) return;
        settled = true;
        clearTimer();
        stopKeep();
        if (utt && player.utt === utt) player.utt = null;
        utt = null;
        if (!stale()) {
          if (ok) player.blocked = 0;
          else if (!started) {
            player.blocked++;
            if (player.blocked >= 3) blockNotice();
          }
        }
        resolve(!!ok && !stale());
      }

      function startKeep() {
        stopKeep();
        keepalive = setInterval(function () {
          if (settled || stale()) { stopKeep(); return; }
          try { if (synth.paused) synth.resume(); } catch (e) {}
        }, KEEPALIVE_MS);
      }

      function armStart() {
        timer = null;
        if (settled) return;
        if (stale()) return finish(false);
        if (started) return;
        if (retries < 1) { retry(); return; }
        if (synthBusy()) { timer = setTimeout(armStart, 3000); return; }
        finish(false);
      }

      function armEnd() {
        clearTimer();
        timer = setTimeout(checkEnd, Math.max(2600, estimate));
      }

      function checkEnd() {
        timer = null;
        if (settled) return;
        if (stale()) return finish(false);
        /* onend 가 오지 않았는데 엔진이 계속 말하는 중이면 조금 더 기다린다 */
        if (synthBusy() && guard < 3) { guard++; timer = setTimeout(checkEnd, END_GUARD_MS); return; }
        if (synthBusy()) { try { synth.cancel(); } catch (e) {} }
        finish(started);
      }

      function retry() {
        if (settled) return;
        if (stale()) return finish(false);
        clearTimer();
        stopKeep();
        if (retries >= 1) return finish(false);
        retries++;
        if (utt && player.utt === utt) player.utt = null;
        utt = null;
        /* 아직 살아 있는 발화만 취소한다 (이미 끝난 발화를 또 취소하면 interrupted 가 한 번 더 온다) */
        if (synthBusy()) cancelSpeech();
        timer = setTimeout(launch, SETTLE_MS);
      }

      function launch() {
        timer = null;
        if (settled) return;
        if (stale()) return finish(false);
        /* 앞 발화가 아직 살아 있으면 speak() 가 묻히므로 상태가 빌 때까지 기다린다 */
        if (synthBusy()) {
          if (idleWaits++ >= 20) {
            idleWaits = 0;
            cancelSpeech();
            timer = setTimeout(launch, SETTLE_MS);
            return;
          }
          timer = setTimeout(launch, 60);
          return;
        }
        idleWaits = 0;

        utt = new SpeechSynthesisUtterance(body);
        var v = pickVoice();
        if (v) { utt.voice = v; utt.lang = v.lang || 'en-US'; }
        else { utt.lang = 'en-US'; }
        utt.rate = rate;
        utt.pitch = 1;
        utt.volume = 1;
        player.utt = utt;          /* GC 방지: 참조 유지 */
        utt.onstart = function () {
          started = true;
          player.blocked = 0;
          guard = 0;
          armEnd();
          startKeep();
        };
        utt.onend = function () {
          if (stale()) return finish(false);
          finish(true);
        };
        utt.onerror = function (evt) {
          var err = (evt && evt.error) || '';
          if (stale()) return finish(false);
          if (err === 'not-allowed' || err === 'audio-busy') { blockNotice(); finish(false); return; }
          retry();
        };
        clearTimer();
        timer = setTimeout(armStart, START_WAIT_MS);
        try { synth.speak(utt); } catch (e) { retry(); }
      }

      try { if (synth.paused) synth.resume(); } catch (e) {}
      if (synthBusy()) timer = setTimeout(launch, SETTLE_MS);
      else launch();               /* 클릭 안에서 곧바로 재생 (제스처 유지) */
    });
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function playList(items, startId) {
    if (!speechAvailable()) { toast('이 브라우저에서는 음성 재생을 지원하지 않아요.'); return; }
    if (!items || !items.length) { toast('재생할 문장이 없어요.'); return; }

    stopPlayback(true);
    player.on = true;
    player.blocked = 0;
    var token = ++player.token;
    player.busy = true;
    var start = 0;
    if (startId) {
      for (var i = 0; i < items.length; i++) if (items[i].id === startId) { start = i; break; }
    }
    setPlayLabel(true);

    (async function () {
      for (var i = start; i < items.length; i++) {
        if (!player.on || player.token !== token) break;
        var it = items[i];
        var card = view.querySelector('.sent[data-id="' + it.id + '"]');
        clearPlaying();
        if (card) {
          card.classList.add('playing');
          if (card.scrollIntoView) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
        var ok = await speakAsync(it.en, token);
        if (!ok && (!player.on || player.token !== token)) break;  /* 멈춤·차단이면 중단, 한 문장 실패는 건넌다 */
        await sleep(160);
      }
      if (player.token === token) {
        player.on = false;
        player.busy = false;
        clearPlaying();
        setPlayLabel(false);
      }
    })();
  }

  /* 지금 화면(단계)에서 재생할 문장 목록 */
  function stagePlayItems() {
    var r = route();
    if (!r || !r.seg || r.seg[0] !== 'stage') return [];
    var st = STAGES[r.seg[1]];
    if (!st) return [];
    if (!ui.starOnly) return st.items;
    return st.items.filter(function (it) { return progress.star[it.id]; });
  }

  /* ============================================================
     5. 진행 계산
     ============================================================ */
  function stageDoneCount(st) {
    var n = 0;
    for (var i = 0; i < st.items.length; i++) if (progress.done[st.items[i].id]) n++;
    return n;
  }
  function isStageDone(st) { return stageDoneCount(st) === st.items.length; }
  function groupDoneCount(g) {
    var n = 0;
    for (var i = 0; i < g.items.length; i++) if (progress.done[g.items[i].id]) n++;
    return n;
  }
  function doneTotal() {
    var n = 0;
    for (var i = 0; i < ITEMS.length; i++) if (progress.done[ITEMS[i].id]) n++;
    return n;
  }
  function starTotal() {
    var n = 0;
    for (var i = 0; i < ITEMS.length; i++) if (progress.star[ITEMS[i].id]) n++;
    return n;
  }
  function pct(a, b) { return b ? Math.round((a / b) * 100) : 0; }
  function pctLabel(a, b) {
    if (!b || !a) return '0';
    var v = (a / b) * 100;
    if (v < 10) return String(Math.round(v * 10) / 10);
    return String(Math.round(v));
  }

  function nextStage(st) {
    var g = groupOf(st);
    var i = g.stageList.indexOf(st);
    if (i < g.stageList.length - 1) return { stage: g.stageList[i + 1], label: '다음 단계로' };
    var gi = GROUPS.indexOf(g);
    if (gi >= 0 && gi < GROUPS.length - 1) {
      var ng = GROUPS[gi + 1];
      return { stage: ng.stageList[0], label: ng.kind === 'pattern' ? '패턴 훈련 시작하기' : '다음 주제로' };
    }
    return null;
  }
  function prevStage(st) {
    var g = groupOf(st);
    var i = g.stageList.indexOf(st);
    if (i > 0) return g.stageList[i - 1];
    var gi = GROUPS.indexOf(g);
    if (gi > 0) {
      var pg = GROUPS[gi - 1];
      return pg.stageList[pg.stageList.length - 1];
    }
    return null;
  }

  function resumeTarget() {
    var last = progress.last && STAGES[progress.last.stageId] ? STAGES[progress.last.stageId] : null;
    if (last) {
      if (isStageDone(last)) {
        var nx = nextStage(last);
        if (nx) return { stage: nx.stage, mode: 'next' };
      }
      return { stage: last, mode: 'resume' };
    }
    return { stage: FIRST_STAGE, mode: 'start' };
  }

  /* ============================================================
     6. 공용 조각
     ============================================================ */
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { toastEl.classList.remove('show'); }, 2100);
  }

  function stageLabel(st) {
    var g = groupOf(st);
    if (g.kind === 'pattern') return g.title;
    return g.title + ' · ' + st.no + '단계';
  }

  function cardHTML(it, opt) {
    opt = opt || {};
    var done = !!progress.done[it.id];
    var star = !!progress.star[it.id];
    var no = opt.no != null ? opt.no : it.no;
    var tag = opt.tag ? '<span class="sent-tag">' + esc(opt.tag) + '</span>' : '';
    return '' +
      '<article class="sent' + (done ? ' is-done' : '') + '" data-id="' + esc(it.id) + '">' +
        '<div class="sent-top">' +
          '<span class="sent-no">' + pad2(no) + '</span>' + tag +
          '<button type="button" class="sent-star" data-act="star" aria-pressed="' + star + '" aria-label="복습 표시">★</button>' +
        '</div>' +
        '<p class="sent-en">' + esc(it.en) + '</p>' +
        '<p class="sent-pron">' + esc(it.pron) + '</p>' +
        '<p class="sent-ko">' + esc(it.ko) + '</p>' +
        '<div class="sent-actions">' +
          '<button type="button" class="btn small" data-act="speak">🔊 듣기</button>' +
          '<button type="button" class="btn small done-btn" data-act="done" aria-pressed="' + done + '">✓ 공부 완료</button>' +
        '</div>' +
      '</article>';
  }

  /* ============================================================
     7. 라우팅
     ============================================================ */
  var ui = {
    part: progress.part || 'p1',
    expanded: {},
    hideKo: !!progress.hideKo,
    starOnly: false,
    query: '',
    limit: 60
  };
  var scrollMemo = {};
  var lastRoute = null;

  function route() {
    var h = location.hash || '#/';
    var body = h.replace(/^#\/?/, '');
    var qi = body.indexOf('?');
    var path = qi >= 0 ? body.slice(0, qi) : body;
    var qs = qi >= 0 ? body.slice(qi + 1) : '';
    var q = {};
    qs.split('&').forEach(function (kv) {
      if (!kv) return;
      var p = kv.split('=');
      q[decodeURIComponent(p[0])] = decodeURIComponent((p[1] || '').replace(/\+/g, ' '));
    });
    var seg = path.split('/').filter(Boolean);
    return { seg: seg, q: q, hash: h };
  }

  function go(hash) {
    if (location.hash === hash) { render(); return; }
    location.hash = hash;
  }

  function onRoute() {
    if (lastRoute && scrollMemo) scrollMemo[lastRoute] = window.scrollY || 0;
    var r = route();
    render(r);
    lastRoute = r.hash;
    var y = scrollMemo[r.hash];
    if (typeof y === 'number') {
      requestAnimationFrame(function () { window.scrollTo(0, y); });
    } else {
      window.scrollTo(0, 0);
    }
  }

  function render(r) {
    r = r || route();
    var seg = r.seg;

    if (seg[0] === 'stage' && seg[1]) return renderStage(decodeURIComponent(seg[1]), r.q.i, r);
    if (seg[0] === 'search') { ui.query = r.q.q || ''; return renderSearch(); }
    if (seg[0] === 'review') return renderReview();
    if (seg[0] === 'settings') return renderSettings();
    return renderHome();
  }

  /* ============================================================
     8. 홈
     ============================================================ */
  function renderHome() {
    var t = resumeTarget();
    var st = t.stage;
    var g = st ? groupOf(st) : null;
    var overall = doneTotal();
    var p = pct(overall, TOTAL);
    var pl = pctLabel(overall, TOTAL);
    var stars = starTotal();

    var resumeTitle = t.mode === 'start' ? '첫 문장부터 시작해 볼까요?' :
      (g.kind === 'pattern' ? g.title : stageLabel(st));
    var resumeSub = t.mode === 'start' ? '매일 10문장, 3,000문장' :
      (g.kind === 'pattern' ? '만능 패턴 · 10문장' : partOf(g).title + ' · 10문장');
    var resumeLabel = t.mode === 'start' ? '학습 시작' : (t.mode === 'next' ? '다음 단계 준비됨' : '이어서 공부하기');
    var resumeBtn = t.mode === 'start' ? '▶ 처음부터 시작하기' : '▶ 이어서 공부하기';

    var part = PARTS[ui.part] || DATA.parts[0];
    var groups = GROUPS.filter(function (x) { return x.partId === part.id; });

    var list = groups.map(function (grp, idx) {
      var dn = groupDoneCount(grp);
      var all = dn === grp.items.length;
      var open = !!ui.expanded[grp.id];
      var isPat = grp.kind === 'pattern';
      var chips = '';
      if (open && !isPat) {
        chips = '<div class="stages">' + grp.stageList.map(function (s2) {
          var d = stageDoneCount(s2), tot = s2.items.length;
          var cls = 'stage-chip' + (d === tot ? ' done' : (d > 0 ? ' partly' : '')) +
            (progress.last && progress.last.stageId === s2.id ? ' current' : '');
          return '<button type="button" class="' + cls + '" data-stage="' + esc(s2.id) + '">' +
            '<span>' + s2.no + '</span><small>' + (d === tot ? '완료' : (d > 0 ? d + '/' + tot : '&nbsp;')) + '</small></button>';
        }).join('') + '</div>';
      }
      return '<div class="g-wrap">' +
        '<button type="button" class="group' + (all ? ' done' : '') + '" data-gid="' + esc(grp.id) + '" aria-expanded="' + open + '">' +
          '<span class="g-num">' + pad2(idx + 1) + '</span>' +
          '<span class="g-main"><span class="g-title">' + esc(grp.title) + '</span>' +
          '<span class="g-sub">' + esc(grp.sub) + '</span></span>' +
          '<span class="g-meta"><span class="g-count' + (all ? ' full' : '') + '">' + dn + '/' + grp.items.length + '</span>' +
          '<span class="g-chev">' + (isPat ? '→' : '▾') + '</span></span>' +
        '</button>' + chips + '</div>';
    }).join('');

    var tabs = DATA.parts.map(function (pt) {
      var count = pt.groups.reduce(function (a, gg) { return a + gg.items.length; }, 0);
      var stages = pt.groups.reduce(function (a, gg) { return a + gg.stageList.length; }, 0);
      return '<button type="button" role="tab" data-part="' + pt.id + '" aria-selected="' + (pt.id === ui.part) + '">' +
        '<b>' + (pt.id === 'p1' ? '실전 회화' : '만능 패턴') + '</b>' +
        '<span>' + count.toLocaleString() + '문장 · ' + stages + (pt.id === 'p1' ? '단계' : '패턴') + '</span></button>';
    }).join('');

    view.innerHTML = '' +
      '<header class="topbar">' +
        '<div class="brand">' +
          '<div class="brand-mark">A</div>' +
          '<div><h1>매일영어</h1><p>3,000문장 · 하루 10문장</p></div>' +
        '</div>' +
        '<div class="top-actions">' +
          '<button type="button" class="icon-btn" data-go="search" aria-label="문장 검색">🔍</button>' +
          '<button type="button" class="icon-btn" data-go="settings" aria-label="설정">⚙️</button>' +
        '</div>' +
      '</header>' +

      '<section class="resume">' +
        '<div class="resume-label">' + (t.mode === 'start' ? '👋 환영해요' : '📌 ' + esc(resumeLabel)) + '</div>' +
        '<div class="resume-title">' + esc(resumeTitle) + '</div>' +
        '<div class="resume-sub">' + esc(resumeSub) + '</div>' +
        '<button type="button" class="resume-btn" id="resumeBtn" data-stage="' + esc(st ? st.id : '') + '">' + resumeBtn + '</button>' +
        '<div class="bar"><span style="width:' + (overall ? Math.max(p, 1) : 0) + '%"></span></div>' +
        '<div class="resume-meta"><span>전체 진행률</span><span><b>' + overall.toLocaleString() + '</b> / ' + TOTAL.toLocaleString() + ' (' + pl + '%)</span></div>' +
      '</section>' +

      '<div class="tabs" role="tablist">' + tabs + '</div>' +

      '<div class="section-head"><h2>' + esc(part.title) + '</h2>' +
        '<span class="hint">' + (part.id === 'p1' ? '20개 주제 · 200단계' : '100개 패턴 · 100단계') + '</span></div>' +
      '<div class="group-list">' + list + '</div>' +

      '<button type="button" class="review-btn" data-go="review">' +
        '<span>★ 복습함</span><span class="count">' + stars.toLocaleString() + '문장</span></button>' +

      '<p class="foot">문장을 누르면 카드가 열리고, 🔊 듣기로 발음을 들을 수 있어요.<br>학습 기록은 이 기기에만 저장됩니다.</p>';

    var rb = $('#resumeBtn');
    if (rb && st) rb.setAttribute('data-stage', st.id);
  }

  /* ============================================================
     9. 단계
     ============================================================ */
  function renderStage(stageId, hiId) {
    var st = STAGES[stageId];
    if (!st) { go('#/'); return; }
    var g = groupOf(st);
    var part = partOf(g);
    var isPat = g.kind === 'pattern';

    if (!progress.last || progress.last.stageId !== st.id) {
      progress.last = { stageId: st.id };
      save();
    }

    var visible = ui.starOnly ? st.items.filter(function (it) { return progress.star[it.id]; }) : st.items;
    var dn = stageDoneCount(st);
    var complete = dn === st.items.length && st.items.length > 0;

    var cards = visible.map(function (it) { return cardHTML(it, { no: it.no }); }).join('');

    var meta = isPat ? ('만능 패턴 · ' + g.sub) : (part.title + ' · ' + st.no + '단계');
    var score = dn + '/' + st.items.length;

    var rates = [0.5, 0.8, 1].map(function (r) {
      return '<button type="button" data-rate="' + r + '" aria-pressed="' + (progress.rate === r) + '">' + r.toFixed(1) + 'x</button>';
    }).join('');

    var nx = nextStage(st);
    var nextHTML;
    if (!nx) {
      nextHTML = '<div class="next-box">' +
        '<p>🎉 3,000문장을 모두 만났어요. 복습함에서 다시 들어 보세요.</p>' +
        '<button type="button" class="btn" data-go="review">★ 복습함 열기</button></div>';
    } else if (complete) {
      nextHTML = '<div class="next-box complete">' +
        '<p>🎉 ' + (isPat ? '이 패턴을' : st.no + '단계를') + ' 모두 공부했어요!</p>' +
        '<button type="button" class="btn primary" data-stage="' + esc(nx.stage.id) + '">' + nx.label + ' →</button></div>';
    } else {
      var left = st.items.length - dn;
      nextHTML = '<div class="next-box">' +
        '<p>' + (left > 0 ? '아직 ' + left + '문장이 남았어요. 다 하면 다음 단계로 넘어가요.' : '다음 단계로 넘어가요.') + '</p>' +
        '<button type="button" class="btn" data-stage="' + esc(nx.stage.id) + '">' + nx.label + ' →</button></div>';
    }

    var emptyFilter = ui.starOnly && !visible.length;

    view.innerHTML = '' +
      '<header class="stage-head">' +
        '<div class="row">' +
          '<button type="button" class="back" data-act="back" aria-label="뒤로">←</button>' +
          '<div class="titles"><h2>' + esc(g.title) + '</h2><p>' + esc(meta) + '</p></div>' +
          '<div class="score">' + score + '</div>' +
        '</div>' +
        '<div class="bar"><span style="width:' + pct(dn, st.items.length) + '%"></span></div>' +
      '</header>' +

      '<section class="card controls">' +
        '<div class="main-row">' +
          '<button type="button" class="btn primary" id="playAll" data-act="playAll">▶ 단계 전체 듣기</button>' +
          '<button type="button" class="btn" id="stopAll" data-act="stop">⏹ 멈춤</button>' +
        '</div>' +
        '<div class="ctrl-row">' +
          '<span class="ctrl-label">속도</span>' +
          '<div class="seg" role="group" aria-label="재생 속도">' + rates + '</div>' +
          '<button type="button" class="toggle" data-act="hideKo" aria-pressed="' + ui.hideKo + '"><span class="dot"></span>뜻 가리기</button>' +
          '<button type="button" class="toggle" data-act="starOnly" aria-pressed="' + ui.starOnly + '"><span class="dot"></span>★ 복습만</button>' +
        '</div>' +
      '</section>' +

      (emptyFilter
        ? '<div class="empty"><div class="big">★</div><p>이 단계에 복습 표시한 문장이 없어요.</p><p>문장 오른쪽 ★를 누르면 여기에 모여요.</p></div>'
        : '<div class="sent-list' + (ui.hideKo ? ' hide-ko' : '') + '">' + cards + '</div>') +

      nextHTML;

    if (hiId) {
      var target = view.querySelector('.sent[data-id="' + hiId + '"]');
      if (target) {
        setTimeout(function () {
          target.classList.add('flash');
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 60);
      }
    }
  }

  /* ============================================================
     10. 검색
     ============================================================ */
  function searchItems(q) {
    var tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    var out = [];
    for (var i = 0; i < ITEMS.length; i++) {
      var hay = ITEMS[i].hay;
      var ok = true;
      for (var k = 0; k < tokens.length; k++) {
        if (hay.indexOf(tokens[k]) < 0) { ok = false; break; }
      }
      if (ok) out.push(ITEMS[i]);
    }
    return out;
  }

  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function highlight(text, q) {
    var tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return esc(text);
    var re = new RegExp('(' + tokens.map(escapeRe).join('|') + ')', 'gi');
    var pieces = String(text).split(re);
    return pieces.map(function (p, i) {
      return i % 2 === 1 ? '<mark>' + esc(p) + '</mark>' : esc(p);
    }).join('');
  }

  function searchResultsHTML(items, q, limit) {
    if (!items.length) {
      return '<div class="empty"><div class="big">🔎</div><p>찾는 문장이 없어요.</p>' +
        '<p>영어 단어, 한국어 뜻, 주제 이름으로 다시 검색해 보세요.</p></div>';
    }
    var slice = items.slice(0, limit);
    var html = slice.map(function (it) {
      return cardHTML(it, { tag: it.gtitle + ' · ' + (it.group.kind === 'pattern' ? '패턴' : it.stageNo + '단계') })
        .replace('<p class="sent-en">' + esc(it.en) + '</p>', '<p class="sent-en">' + highlight(it.en, q) + '</p>')
        .replace('<p class="sent-ko">' + esc(it.ko) + '</p>', '<p class="sent-ko">' + highlight(it.ko, q) + '</p>')
        .replace('</article>', '</article>');
    }).join('');
    if (items.length > limit) {
      html += '<button type="button" class="btn" data-act="more" style="margin-top:4px">결과 더 보기 (' + (items.length - limit) + ')</button>';
    }
    return html;
  }

  function renderSearch() {
    var q = ui.query || '';
    var items = q ? searchItems(q) : [];

    view.innerHTML = '' +
      '<header class="stage-head" style="position:static">' +
        '<div class="row">' +
          '<button type="button" class="back" data-act="back" aria-label="뒤로">←</button>' +
          '<div class="titles"><h2>문장 검색</h2><p>영어 · 한국어 · 주제 이름</p></div>' +
        '</div>' +
      '</header>' +
      '<div class="search-box">' +
        '<input id="searchInput" type="search" inputmode="search" autocomplete="off" ' +
          'placeholder="예: coffee, 약속, 병원" value="' + esc(q) + '" aria-label="문장 검색어">' +
        '<button type="button" class="clear" data-act="clearSearch" aria-label="지우기">✕</button>' +
      '</div>' +
      '<div class="search-meta"><span id="searchCount">' + (q ? '결과 <b>' + items.length.toLocaleString() + '</b>개' : '세 가지 방법으로 찾아보세요') + '</span>' +
        '<span>3,000문장</span></div>' +
      '<div class="sent-list' + (ui.hideKo ? ' hide-ko' : '') + '" id="searchResults">' +
        (q ? searchResultsHTML(items, q, ui.limit)
           : '<div class="empty"><div class="big">🔎</div><p>영어 단어, 한국어 뜻, 주제 이름으로 검색해요.</p>' +
             '<p>예) “would”, “예약”, “카페”</p></div>') +
      '</div>';

    var input = $('#searchInput');
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  function updateSearchResults() {
    var q = ui.query || '';
    var items = q ? searchItems(q) : [];
    var box = $('#searchResults');
    var countEl = $('#searchCount');
    if (countEl) countEl.innerHTML = q ? '결과 <b>' + items.length.toLocaleString() + '</b>개' : '세 가지 방법으로 찾아보세요';
    if (box) box.innerHTML = q ? searchResultsHTML(items, q, ui.limit)
      : '<div class="empty"><div class="big">🔎</div><p>영어 단어, 한국어 뜻, 주제 이름으로 검색해요.</p><p>예) “would”, “예약”, “카페”</p></div>';
  }

  /* ============================================================
     11. 복습함
     ============================================================ */
  function renderReview() {
    var items = ITEMS.filter(function (it) { return progress.star[it.id]; });
    var cards = items.map(function (it) {
      return cardHTML(it, { tag: it.gtitle + ' · ' + (it.group.kind === 'pattern' ? '패턴' : it.stageNo + '단계') });
    }).join('');

    view.innerHTML = '' +
      '<header class="stage-head" style="position:static">' +
        '<div class="row">' +
          '<button type="button" class="back" data-act="back" aria-label="뒤로">←</button>' +
          '<div class="titles"><h2>★ 복습함</h2><p>' + items.length + '문장</p></div>' +
        '</div>' +
      '</header>' +
      (items.length
        ? '<div class="controls card" style="padding:12px"><div class="main-row">' +
            '<button type="button" class="btn primary" id="reviewPlay" data-act="playReview">▶ 복습 전체 듣기</button>' +
            '<button type="button" class="btn" data-act="stop">⏹ 멈춤</button></div>' +
            '<p class="finish-note">★ 표시한 문장만 모았어요. 문장을 누르면 그 단계로 이동해요.</p></div>' +
          '<div class="sent-list' + (ui.hideKo ? ' hide-ko' : '') + '">' + cards + '</div>'
        : '<div class="empty"><div class="big">★</div><p>아직 복습 표시한 문장이 없어요.</p>' +
          '<p>문장 카드의 ★를 누르면 여기에 모여요.</p>' +
          '<p style="margin-top:14px"><button type="button" class="btn" data-go="home">문장 보러 가기</button></p></div>');
  }

  /* ============================================================
     12. 설정
     ============================================================ */
  function renderSettings() {
    var overall = doneTotal();
    var stars = starTotal();
    var rates = [0.5, 0.8, 1].map(function (r) {
      return '<button type="button" data-rate="' + r + '" aria-pressed="' + (progress.rate === r) + '">' + r.toFixed(1) + 'x</button>';
    }).join('');

    view.innerHTML = '' +
      '<header class="stage-head" style="position:static">' +
        '<div class="row">' +
          '<button type="button" class="back" data-act="back" aria-label="뒤로">←</button>' +
          '<div class="titles"><h2>설정</h2><p>학습 · 잠금 · 백업</p></div>' +
        '</div>' +
      '</header>' +

      '<section class="card set-card">' +
        '<h2>잠금</h2>' +
        '<p class="desc">앱을 열 때 4자리 비밀번호를 물어봐요. 이 기기에서 한 번 풀면 다음부터는 다시 묻지 않아요.</p>' +
        '<div class="set-row">' +
          '<div><span class="lbl">비밀번호 잠금</span><span class="sub">' + (pin.enabled ? '켜짐' : '꺼짐') + '</span></div>' +
          '<button type="button" class="switch" role="switch" data-act="pinToggle" aria-checked="' + (pin.enabled ? 'true' : 'false') + '" aria-label="비밀번호 잠금"><span class="knob"></span></button>' +
        '</div>' +
        '<div class="set-actions">' +
          '<button type="button" class="btn" data-act="pinChange">비밀번호 변경</button>' +
          '<button type="button" class="btn" data-act="lockNow">지금 잠그기</button>' +
        '</div>' +
      '</section>' +

      '<section class="card set-card">' +
        '<h2>학습</h2>' +
        '<p class="desc">새로 여는 단계의 기본 재생 속도와 뜻 가리기를 정해요.</p>' +
        '<div class="set-row">' +
          '<div><span class="lbl">기본 속도</span><span class="sub">문장 전체 듣기에 적용돼요</span></div>' +
          '<div class="seg" role="group" aria-label="기본 속도">' + rates + '</div>' +
        '</div>' +
        '<div class="set-row">' +
          '<div><span class="lbl">뜻 가리기</span><span class="sub">한국어 뜻을 흐리게 보여 줘요</span></div>' +
          '<button type="button" class="switch" role="switch" data-act="defaultHideKo" aria-checked="' + (progress.hideKo ? 'true' : 'false') + '" aria-label="뜻 가리기"><span class="knob"></span></button>' +
        '</div>' +
      '</section>' +

      '<section class="card set-card">' +
        '<h2>학습 기록</h2>' +
        '<div class="kv"><span>공부 완료</span><b>' + overall.toLocaleString() + ' / ' + TOTAL.toLocaleString() + '문장</b></div>' +
        '<div class="kv"><span>복습 표시</span><b>' + stars.toLocaleString() + '문장</b></div>' +
        '<div class="kv"><span>저장 위치</span><b>이 기기 브라우저</b></div>' +
      '</section>' +

      '<section class="card set-card">' +
        '<h2>백업</h2>' +
        '<p class="desc">완료 표시와 복습 표시를 파일로 저장하거나, 다른 기기에서 불러올 수 있어요.</p>' +
        '<div class="set-actions">' +
          '<button type="button" class="btn" data-act="export">내보내기 (JSON)</button>' +
          '<button type="button" class="btn" data-act="import">불러오기</button>' +
        '</div>' +
        '<div class="set-actions" style="margin-top:12px">' +
          '<button type="button" class="btn" data-act="reset" style="flex:1 1 100%; color:var(--accent)">학습 기록 지우기</button>' +
        '</div>' +
        '<input type="file" id="importFile" accept="application/json,.json" hidden>' +
      '</section>' +

      '<section class="card set-card">' +
        '<h2>앱 정보</h2>' +
        '<div class="kv"><span>문장</span><b>일상 회화 2,000 + 패턴 1,000</b></div>' +
        '<div class="kv"><span>버전</span><b>1.1.0</b></div>' +
        '<div class="kv"><span>동작 방식</span><b>오프라인 · 기기 저장</b></div>' +
        '<p class="desc" style="margin-top:12px">발음 가이드는 한국어로 읽는 방식을 적은 참고 표기예요. 실제 원어민 발음은 🔊 듣기로 확인해 보세요.</p>' +
        '<p class="desc">홈 화면에 추가하면 주소창 없이 앱처럼 열려요. Android Chrome은 ⋮ → 앱 설치, iPhone Safari는 공유 → 홈 화면에 추가를 눌러 주세요.</p>' +
      '</section>' +

      '<p class="foot">매일영어 · 3,000문장<br>매일 10문장이면 300일, 하루 30문장이면 100일이에요.</p>';
  }

  /* ============================================================
     13. PIN 모달 · 동작
     ============================================================ */
  function openPinModal() {
    modalHost.innerHTML = '' +
      '<div class="modal-wrap" data-modal="pin">' +
        '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="pinModalTitle">' +
          '<h2 id="pinModalTitle">비밀번호 변경</h2>' +
          '<p>숫자 4자리로 정해 주세요.</p>' +
          '<label for="pinCur">현재 비밀번호</label>' +
          '<input id="pinCur" type="password" inputmode="numeric" maxlength="4" autocomplete="off" >' +
          '<label for="pinNew">새 비밀번호</label>' +
          '<input id="pinNew" type="password" inputmode="numeric" maxlength="4" autocomplete="off" >' +
          '<label for="pinConfirm">새 비밀번호 확인</label>' +
          '<input id="pinConfirm" type="password" inputmode="numeric" maxlength="4" autocomplete="off" >' +
          '<p class="err" id="pinErr" role="status"></p>' +
          '<div class="modal-actions">' +
            '<button type="button" class="btn" data-act="pinCancel">취소</button>' +
            '<button type="button" class="btn primary" data-act="pinSave">저장</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    var cur = $('#pinCur');
    $$('#pinCur,#pinNew,#pinConfirm').forEach(function (el) {
      el.addEventListener('input', function () { el.value = el.value.replace(/[^0-9]/g, '').slice(0, 4); });
    });
    if (cur) cur.focus();
  }

  function closeModal() { modalHost.innerHTML = ''; }

  function savePinChange() {
    var cur = $('#pinCur').value, nw = $('#pinNew').value, cf = $('#pinConfirm').value;
    var err = $('#pinErr');
    if (hashPin(cur, pin.salt) !== pin.hash) { err.textContent = '현재 비밀번호가 맞지 않아요.'; return; }
    if (!/^\d{4}$/.test(nw)) { err.textContent = '새 비밀번호는 숫자 4자리로 정해 주세요.'; return; }
    if (nw !== cf) { err.textContent = '새 비밀번호가 서로 달라요.'; return; }
    pin.salt = newSalt();
    pin.hash = hashPin(nw, pin.salt);
    pin.enabled = true;
    savePin();
    setUnlocked(true);
    closeModal();
    toast('비밀번호를 바꿨어요.');
    renderSettings();
  }

  function exportProgress() {
    var payload = {
      app: 'daily-english',
      version: DATA.version || '1.0.0',
      done: progress.done,
      star: progress.star,
      last: progress.last,
      rate: progress.rate,
      hideKo: progress.hideKo
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'daily-english-progress.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 800);
    toast('학습 기록 파일을 내려받았어요.');
  }

  function importFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var raw = JSON.parse(String(reader.result));
        if (!raw || typeof raw !== 'object' || (!raw.done && !raw.star)) throw new Error('bad');
        if (!confirm('지금 기기의 학습 기록을 불러온 파일로 바꿀까요?')) return;
        var done = {}, star = {};
        Object.keys(raw.done || {}).forEach(function (k) { if (BYID[k]) done[k] = 1; });
        Object.keys(raw.star || {}).forEach(function (k) { if (BYID[k]) star[k] = 1; });
        progress.done = done;
        progress.star = star;
        if (raw.last && raw.last.stageId && STAGES[raw.last.stageId]) progress.last = { stageId: raw.last.stageId };
        if (typeof raw.rate === 'number' && [0.5, 0.8, 1].indexOf(raw.rate) >= 0) progress.rate = raw.rate;
        if (typeof raw.hideKo === 'boolean') { progress.hideKo = raw.hideKo; ui.hideKo = raw.hideKo; }
        save(true);
        renderSettings();
        toast('학습 기록을 불러왔어요.');
      } catch (e) {
        toast('불러올 수 없는 파일이에요.');
      }
    };
    reader.readAsText(file);
  }

  /* ============================================================
     14. 잠금 화면
     ============================================================ */
  var lockEl = document.getElementById('lockScreen');
  var lockDots = document.getElementById('lockDots');
  var lockErr = document.getElementById('lockErr');
  var lockBuf = '';
  var lockBusy = false;

  function showLock() {
    document.documentElement.className = 'lock-on';
    if (lockEl) lockEl.hidden = false;
    var app = document.getElementById('app');
    if (app) app.hidden = true;
    lockBuf = '';
    updateDots();
    if (lockErr) lockErr.textContent = '';
    setLockHint();
  }
  function hideLock() {
    document.documentElement.className = 'lock-off';
    if (lockEl) lockEl.hidden = true;
    var app = document.getElementById('app');
    if (app) app.hidden = false;
  }
  function updateDots() {
    if (!lockDots) return;
    $$('i', lockDots).forEach(function (d, i) { d.className = i < lockBuf.length ? 'on' : ''; });
  }
  function lockInput(key) {
    if (lockBusy) return;
    if (key === 'back') { lockBuf = lockBuf.slice(0, -1); updateDots(); return; }
    if (key === 'clear') { lockBuf = ''; updateDots(); return; }
    if (!/^\d$/.test(key)) return;
    if (lockBuf.length >= 4) return;
    lockBuf += key;
    updateDots();
    if (lockBuf.length === 4) checkPin();
  }
  function checkPin() {
    if (hashPin(lockBuf, pin.salt) === pin.hash) {
      setUnlocked(true);
      lockBusy = true;
      if (lockErr) lockErr.textContent = '';
      setTimeout(function () {
        hideLock();
        lockBusy = false;
        if (!location.hash || location.hash === '#') location.hash = '#/';
        render(route());
      }, 120);
    } else {
      lockBusy = true;
      if (lockEl) lockEl.classList.add('shake');
      if (lockErr) lockErr.textContent = '비밀번호가 맞지 않아요.';
      setTimeout(function () {
        if (lockEl) lockEl.classList.remove('shake');
        lockBuf = '';
        updateDots();
        if (lockErr) lockErr.textContent = '';
        lockBusy = false;
      }, 520);
    }
  }

  if (lockEl) {
    lockEl.addEventListener('click', function (e) {
      var b = e.target.closest('[data-key]');
      if (b) { lockInput(b.getAttribute('data-key')); }
    });
  }
  document.addEventListener('keydown', function (e) {
    if (lockEl && !lockEl.hidden) {
      if (/^\d$/.test(e.key)) { lockInput(e.key); e.preventDefault(); }
      else if (e.key === 'Backspace') { lockInput('back'); e.preventDefault(); }
      return;
    }
    if (e.key === 'Escape' && modalHost.innerHTML) { closeModal(); }
  });

  function setLockHint() {
    var el = document.getElementById('lockHint');
    if (!el) return;
    if (hashPin('0101', pin.salt) === pin.hash) {
      el.innerHTML = '처음 비밀번호는 <b>0101</b>입니다.<br>설정에서 바꿀 수 있어요.';
    } else {
      el.innerHTML = '비밀번호는 설정에서 바꿀 수 있어요.';
    }
  }

  function start() {
    refreshVoices();
    setLockHint();
    if (needsLock()) {
      showLock();
      return;
    }
    hideLock();
    render(route());
  }

  /* ============================================================
     15. 이벤트
     ============================================================ */
  view.addEventListener('click', function (e) {
    var stageBtn = e.target.closest('[data-stage]');
    var goBtn = e.target.closest('[data-go]');
    var partBtn = e.target.closest('[data-part]');
    var actBtn = e.target.closest('[data-act]');
    var rateBtn = e.target.closest('[data-rate]');
    var groupBtn = e.target.closest('.group');
    var card = e.target.closest('.sent');

    if (actBtn) {
      var act = actBtn.getAttribute('data-act');
      var host = actBtn.closest('.sent');
      var id = host ? host.getAttribute('data-id') : null;
      var it = id ? BYID[id] : null;

      if (act === 'star' && it) {
        if (progress.star[it.id]) delete progress.star[it.id];
        else progress.star[it.id] = 1;
        actBtn.setAttribute('aria-pressed', progress.star[it.id] ? 'true' : 'false');
        save();
        if (ui.starOnly && view.querySelector('.sent')) render();
        return;
      }
      if (act === 'done' && it) {
        if (progress.done[it.id]) delete progress.done[it.id];
        else progress.done[it.id] = 1;
        actBtn.setAttribute('aria-pressed', progress.done[it.id] ? 'true' : 'false');
        if (host) host.classList.toggle('is-done', !!progress.done[it.id]);
        save();
        var r0 = route();
        if (r0.seg[0] === 'stage') {
          renderStage(r0.seg[1], progress.done[it.id] ? it.id : null);
        } else {
          render();
        }
        return;
      }
      if (act === 'speak' && it) { playList([it]); return; }
      if (act === 'playAll') {
        if (player.on) { stopPlayback(); return; }        /* 재생 중에 다시 누르면 멈춤 */
        var stageItems = stagePlayItems();
        if (!stageItems.length) { toast('이 단계에 복습 표시한 문장이 없어요.'); return; }
        playList(stageItems);
        return;
      }
      if (act === 'back') {
        if (history.length > 1) history.back(); else go('#/');
        return;
      }
      if (act === 'stop') { stopPlayback(); return; }
      if (act === 'hideKo') {
        ui.hideKo = !ui.hideKo;
        progress.hideKo = ui.hideKo;
        save();
        actBtn.setAttribute('aria-pressed', String(ui.hideKo));
        $$('.sent-list').forEach(function (l) { l.classList.toggle('hide-ko', ui.hideKo); });
        return;
      }
      if (act === 'starOnly') {
        ui.starOnly = !ui.starOnly;
        var r1 = route();
        if (r1.seg[0] === 'stage') renderStage(r1.seg[1]);
        return;
      }
      if (act === 'more') { ui.limit += 60; updateSearchResults(); return; }
      if (act === 'clearSearch') {
        ui.query = '';
        var inp = $('#searchInput');
        if (inp) { inp.value = ''; inp.focus(); }
        history.replaceState(null, '', '#/search');
        updateSearchResults();
        return;
      }
      if (act === 'playReview') {
        if (player.on) { stopPlayback(); return; }
        playList(ITEMS.filter(function (x) { return progress.star[x.id]; }));
        return;
      }
      if (act === 'pinToggle') {
        if (pin.enabled) {
          pin.enabled = false; savePin(); setUnlocked(true);
          toast('잠금을 껐어요. 이 기기에서는 비밀번호를 묻지 않아요.');
          renderSettings();
        } else {
          pin.enabled = true; savePin(); setUnlocked(false);
          toast('잠금을 켰어요. 다음부터 비밀번호를 물어봐요.');
          showLock();
        }
        return;
      }
      if (act === 'lockNow') { setUnlocked(false); showLock(); return; }
      if (act === 'pinChange') { openPinModal(); return; }
      if (act === 'pinCancel') { closeModal(); return; }
      if (act === 'pinSave') { savePinChange(); return; }
      if (act === 'export') { exportProgress(); return; }
      if (act === 'import') { var f = $('#importFile'); if (f) f.click(); return; }
      if (act === 'reset') {
        if (confirm('학습 기록을 모두 지울까요? 완료 표시와 복습 표시가 사라져요.')) {
          progress.done = {}; progress.star = {}; progress.last = null;
          ui.starOnly = false;
          save(true);
          renderSettings();
          toast('학습 기록을 지웠어요.');
        }
        return;
      }
      if (act === 'defaultHideKo') {
        progress.hideKo = !progress.hideKo;
        ui.hideKo = progress.hideKo;
        save();
        renderSettings();
        return;
      }
    }

    if (rateBtn) {
      var r = parseFloat(rateBtn.getAttribute('data-rate'));
      if ([0.5, 0.8, 1].indexOf(r) >= 0) {
        progress.rate = r;
        save();
        $$('[data-rate]').forEach(function (b) {
          if (b.closest('.seg')) b.setAttribute('aria-pressed', String(parseFloat(b.getAttribute('data-rate')) === r));
        });
      }
      return;
    }

    if (partBtn) {
      var pid = partBtn.getAttribute('data-part');
      if (pid && pid !== ui.part) {
        ui.part = pid;
        progress.part = pid;
        save();
        renderHome();
      }
      return;
    }

    if (stageBtn && stageBtn.hasAttribute('data-stage')) {
      var sid = stageBtn.getAttribute('data-stage');
      if (sid) go('#/stage/' + encodeURIComponent(sid));
      return;
    }

    if (goBtn) {
      var to = goBtn.getAttribute('data-go');
      if (to === 'home') go('#/');
      else if (to === 'search') go('#/search');
      else if (to === 'review') go('#/review');
      else if (to === 'settings') go('#/settings');
      return;
    }

    if (groupBtn) {
      var gid = groupBtn.getAttribute('data-gid');
      var grp = GROUPS.filter(function (x) { return x.id === gid; })[0];
      if (!grp) return;
      if (grp.kind === 'pattern') { go('#/stage/' + encodeURIComponent(grp.stageList[0].id)); return; }
      ui.expanded[gid] = !ui.expanded[gid];
      renderHome();
      return;
    }

    /* 문장 카드 본문 클릭: 검색·복습에서는 그 단계로 이동, 단계 화면에서는 뜻 보기 */
    if (card) {
      var rid = card.getAttribute('data-id');
      var rit = BYID[rid];
      if (!rit) return;
      var rr = route();
      if (rr.seg[0] === 'stage') {
        if (ui.hideKo) card.classList.toggle('reveal');
      } else {
        go('#/stage/' + encodeURIComponent(rit.stageId) + '?i=' + encodeURIComponent(rit.id));
      }
    }
  });

  view.addEventListener('input', function (e) {
    if (e.target && e.target.id === 'searchInput') {
      ui.query = e.target.value;
      ui.limit = 60;
      var q = ui.query;
      history.replaceState(null, '', '#/search' + (q ? '?q=' + encodeURIComponent(q) : ''));
      updateSearchResults();
    }
  });

  view.addEventListener('change', function (e) {
    if (e.target && e.target.id === 'importFile') {
      importFile(e.target.files && e.target.files[0]);
      e.target.value = '';
    }
  });

  modalHost.addEventListener('click', function (e) {
    if (e.target.closest('[data-modal]') === e.target) { closeModal(); return; }
    var b = e.target.closest('[data-act]');
    if (!b) return;
    var a = b.getAttribute('data-act');
    if (a === 'pinCancel') closeModal();
    if (a === 'pinSave') savePinChange();
  });

  /* 화면이 꺼지거나 앱을 잠깐 벗어나도 듣기는 이어진다.
     페이지를 실제로 떠날 때(pagehide)만 멈춘다. */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && player.on) { try { if (synth && synth.paused) synth.resume(); } catch (e) {} }
  });
  window.addEventListener('pagehide', function () { stopPlayback(); });
  window.addEventListener('hashchange', function () { if (player.on) stopPlayback(); });

  window.addEventListener('hashchange', onRoute);

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    });
  }

  start();
})();
