/**
 * 7b/gas-bridge-shim.js — Yichi Care 7B Experiment (Zero-Plugin GAS + Dual-Engine Bridge)
 *
 * Intercepts the existing 7A2 window.postMessage protocol ('yichi-7a1/page' <-> 'yichi-7a1/ext')
 * so users can open GitHub Pages directly without installing any Chrome extension or logging in.
 *
 * Features:
 * - Experiment & medical confirmation banner
 * - Live worker health status (NotebookLM + Muse AI)
 * - Queue position & staged progress bar (QUEUED -> QUERYING_NLM -> POLISHING_MUSE -> DONE)
 * - Stateless multi-turn follow-up via tab-local sessionStorage (zero cross-user leakage)
 * - 60s timeout guard with one-click fallback to built-in reviewed articles
 * - Automatic offline fallback to built-in reviewed articles
 */
(() => {
  'use strict';

  // Replace with your deployed GAS Web App URL (or override via ?gas=<encoded_url> for testing)
  const DEFAULT_GAS_URL = 'https://script.google.com/macros/s/AKfycbz8VPjqPLzJYnPN9QzCJO29kfA46a86FIq2fFxPlcnEHFyyY27TIbjHQRvo-v739Gdk/exec';
  const params = new URLSearchParams(location.search);
  const GAS_URL = (params.get('gas') || DEFAULT_GAS_URL).trim();
  const IS_CONFIGURED = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec/.test(GAS_URL);

  const NS_PAGE = 'yichi-7a1/page';
  const NS_EXT = 'yichi-7a1/ext';
  const PROTOCOL_V = 1;
  const POLL_MS = 1800;
  const TIMEOUT_MS = 60_000;
  const HISTORY_KEY = 'yichi7b:history:v1';
  const CLIENT_ID_KEY = 'yichi7b:clientId:v1';

  let health = { checked: false, online: false, nlm_ok: false, muse_ok: false };
  let activeJob = null;
  let latestRawNlm = null; // { nlm_text, engine_used } for collapsible raw NotebookLM panel

  function getClientId() {
    try {
      let id = sessionStorage.getItem(CLIENT_ID_KEY);
      if (!id) {
        id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
        sessionStorage.setItem(CLIENT_ID_KEY, id);
      }
      return id;
    } catch {
      return 'anon-' + Math.random().toString(16).slice(2, 12);
    }
  }

  function loadHistory() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(raw) ? raw.slice(-2) : [];
    } catch {
      return [];
    }
  }

  function saveHistory(list) {
    try {
      sessionStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(-2)));
    } catch { /* ignore */ }
    renderContextBar();
  }

  function clearHistory() {
    saveHistory([]);
  }

  async function callGas(action, payload = {}) {
    if (!IS_CONFIGURED) {
      return { ok: false, error: { code: 'NOT_CONFIGURED', message: 'GAS 端點尚未設定' } };
    }
    const res = await fetch(GAS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({ action, payload }),
    });
    return await res.json();
  }

  function postExt(msg) {
    window.postMessage({ ns: NS_EXT, v: PROTOCOL_V, ...msg }, window.location.origin);
  }

  /* ========================= UI Overlay ========================= */
  let statusEl, dockEl, dockTitleEl, dockTimerEl, dockBarEl, dockMsgEl, dockActionsEl, contextBarEl;

  function mountUi() {
    if (document.querySelector('.yichi7b-banner')) return;

    // 1. Top Experiment & Medical Disclaimer Banner
    const banner = document.createElement('div');
    banner.className = 'yichi7b-banner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', '實驗版本與醫療免責說明');
    banner.innerHTML = `
      <div class="yichi7b-banner-inner">
        <div class="yichi7b-banner-text">
          <span class="yichi7b-pill">課後實驗版 7B</span>
          <span>免裝外掛實驗（NotebookLM 查核 ＋ Muse AI 整理）。<strong>本網站所提供資訊僅供參考，請務必與醫療人員再次確認。</strong></span>
        </div>
        <span class="yichi7b-status" data-state="checking" id="yichi7b-status">
          <span class="yichi7b-dot" aria-hidden="true"></span>
          <span>檢查 AI 查詢服務狀態中…</span>
        </span>
      </div>
    `;
    document.body.prepend(banner);
    statusEl = banner.querySelector('#yichi7b-status');

    // 2. Floating Progress Dock
    dockEl = document.createElement('aside');
    dockEl.className = 'yichi7b-dock';
    dockEl.hidden = true;
    dockEl.setAttribute('aria-live', 'polite');
    dockEl.innerHTML = `
      <div class="yichi7b-dock-head">
        <span class="yichi7b-dock-title" id="yichi7b-dock-title">查詢進行中</span>
        <span class="yichi7b-dock-timer" id="yichi7b-dock-timer">0 秒 / 60 秒</span>
      </div>
      <div class="yichi7b-bar-track"><div class="yichi7b-bar-fill" id="yichi7b-bar-fill"></div></div>
      <p class="yichi7b-dock-msg" id="yichi7b-dock-msg"></p>
      <div class="yichi7b-dock-actions" id="yichi7b-dock-actions"></div>
    `;
    document.body.append(dockEl);
    dockTitleEl = dockEl.querySelector('#yichi7b-dock-title');
    dockTimerEl = dockEl.querySelector('#yichi7b-dock-timer');
    dockBarEl = dockEl.querySelector('#yichi7b-bar-fill');
    dockMsgEl = dockEl.querySelector('#yichi7b-dock-msg');
    dockActionsEl = dockEl.querySelector('#yichi7b-dock-actions');

    // 3. Stateless Multi-Turn Context Bar
    contextBarEl = document.createElement('div');
    contextBarEl.className = 'yichi7b-context-bar';
    contextBarEl.hidden = true;
    document.body.append(contextBarEl);
    renderContextBar();
  }

  function updateStatusBadge() {
    if (!statusEl) return;
    if (!IS_CONFIGURED) {
      statusEl.dataset.state = 'offline';
      statusEl.innerHTML = '<span class="yichi7b-dot"></span><span>實驗後端未連線（使用內建覆核文章）</span>';
      return;
    }
    if (health.online && health.nlm_ok) {
      statusEl.dataset.state = 'online';
      const label = health.muse_ok
        ? 'AI 雙引擎在線（NotebookLM ＋ Muse）'
        : 'AI 查核引擎在線（NotebookLM）';
      statusEl.innerHTML = `<span class="yichi7b-dot"></span><span>${label}</span>`;
    } else {
      statusEl.dataset.state = 'offline';
      statusEl.innerHTML = '<span class="yichi7b-dot"></span><span>本機 AI 離線（自動切換內建覆核文章）</span>';
    }
  }

  function renderContextBar() {
    if (!contextBarEl) return;
    const h = loadHistory();
    if (!h.length) {
      contextBarEl.hidden = true;
      return;
    }
    contextBarEl.hidden = false;
    contextBarEl.innerHTML = `
      <span>可接續追問（已記憶本分頁近 ${h.length} 輪）</span>
      <button type="button" class="yichi7b-btn" id="yichi7b-new-topic">開始新話題</button>
    `;
    contextBarEl.querySelector('#yichi7b-new-topic')?.addEventListener('click', () => {
      clearHistory();
    });
  }

  function showDock({ title, pct, msg, elapsedSec, actionsHtml = '' }) {
    if (!dockEl) return;
    dockEl.hidden = false;
    dockTitleEl.textContent = title;
    dockBarEl.style.width = `${Math.min(100, Math.max(8, pct))}%`;
    dockMsgEl.textContent = msg;
    dockTimerEl.textContent = `${elapsedSec} 秒 / ${Math.round(TIMEOUT_MS / 1000)} 秒`;
    dockActionsEl.innerHTML = actionsHtml;
  }

  function hideDock() {
    if (dockEl) dockEl.hidden = true;
  }

  async function checkHealth() {
    if (!IS_CONFIGURED) {
      health = { checked: true, online: false, nlm_ok: false, muse_ok: false };
      updateStatusBadge();
      return health;
    }
    try {
      const res = await callGas('ping');
      if (res?.ok && res.data) {
        health = {
          checked: true,
          online: Boolean(res.data.online),
          nlm_ok: Boolean(res.data.nlm_ok),
          muse_ok: Boolean(res.data.muse_ok),
        };
      } else {
        health = { checked: true, online: false, nlm_ok: false, muse_ok: false };
      }
    } catch {
      health = { checked: true, online: false, nlm_ok: false, muse_ok: false };
    }
    updateStatusBadge();
    return health;
  }

  /* ========================= Query Orchestration ========================= */
  async function handleAsk(d) {
    if (activeJob) {
      postExt({ id: d.id, type: 'error', code: 'BUSY' });
      return;
    }
    if (!IS_CONFIGURED) {
      postExt({ id: d.id, type: 'error', code: 'NO_EXTENSION' });
      return;
    }

    const startedAt = Date.now();
    const jobState = { cancelled: false, gasJobId: null, latestStage1: null };
    activeJob = jobState;

    const tickTimer = setInterval(() => {
      if (jobState.cancelled || !dockEl || dockEl.hidden) return;
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      dockTimerEl.textContent = `${sec} 秒 / ${Math.round(TIMEOUT_MS / 1000)} 秒`;
    }, 500);

    const cleanup = () => {
      clearInterval(tickTimer);
      if (activeJob === jobState) activeJob = null;
    };

    const triggerFallback = (reasonMsg) => {
      jobState.cancelled = true;
      if (jobState.gasJobId) {
        callGas('cancel_query', { job_id: jobState.gasJobId }).catch(() => {});
      }
      cleanup();
      hideDock();
      // Returning NO_EXTENSION causes 7A2's React UI to seamlessly fall back to built-in reviewed articles!
      postExt({ id: d.id, type: 'error', code: 'NO_EXTENSION', message: reasonMsg || '' });
    };

    showDock({
      title: '正在送出問題…',
      pct: 12,
      msg: '連線至 7B 實驗查詢佇列，請稍候。',
      elapsedSec: 0,
    });

    try {
      const history = loadHistory();
      const sub = await callGas('submit_query', {
        client_id: getClientId(),
        question: d.question,
        history,
      });

      if (!sub?.ok || !sub.data?.job_id) {
        const code = sub?.error?.code || 'BRIDGE_ERROR';
        if (code === 'WORKER_OFFLINE' || code === 'DAILY_LIMIT' || code === 'QUEUE_FULL') {
          health.online = code !== 'WORKER_OFFLINE' ? health.online : false;
          updateStatusBadge();
          triggerFallback(sub?.error?.message);
          return;
        }
        cleanup();
        hideDock();
        postExt({ id: d.id, type: 'error', code: 'BRIDGE_ERROR', message: sub?.error?.message || '無法送出查詢' });
        return;
      }

      jobState.gasJobId = sub.data.job_id;
      let pos = sub.data.queue_position || 1;
      showDock({
        title: pos > 1 ? `排隊中（目前第 ${pos} 位）` : '已進入查詢佇列',
        pct: 22,
        msg: pos > 1 ? `前方還有 ${pos - 1} 筆查詢，將依序為您查詢真實資料。` : '本機 AI 引擎正在領取您的問題…',
        elapsedSec: Math.floor((Date.now() - startedAt) / 1000),
      });

      // Poll loop with 60s guard
      while (!jobState.cancelled) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        if (jobState.cancelled) return;

        const elapsed = Date.now() - startedAt;
        const sec = Math.floor(elapsed / 1000);

        if (elapsed >= TIMEOUT_MS) {
          // If Stage 1 NotebookLM already arrived, give Muse up to 20s extra grace (80s total) before falling back to raw NLM
          if (jobState.latestStage1?.nlm_text) {
            if (elapsed < TIMEOUT_MS + 20_000) {
              showDock({
                title: '步驟 2/2：Muse AI 最後潤飾中…',
                pct: 92,
                msg: '已取得 NotebookLM 真實資料，正在等待 Muse AI 完成最後收尾…',
                elapsedSec: sec,
              });
            } else {
              const s1 = jobState.latestStage1;
              const text = s1.nlm_text + '\n\n---\n【課後實驗版 7B 提醒】Muse 語氣整理逾時，已優先為您呈現 NotebookLM 原始查核資料；實際處置請與醫療人員再次確認。';
              saveHistory([...history, { q: d.question.slice(0, 100), a: s1.nlm_text.slice(0, 150) }]);
              cleanup();
              hideDock();
              postExt({
                id: d.id,
                type: 'result',
                sessionKey: d.sessionKey,
                turn: d.turn,
                text,
                citations: s1.citations || [],
                citationsComplete: Boolean(s1.citationsComplete),
              });
              return;
            }
          } else {

          // Offer one-click switch to built-in reviewed articles (or keep waiting briefly)
          showDock({
            title: '查詢等待已超過 60 秒',
            pct: 95,
            msg: '目前查詢較忙碌，您可以直接改看內建專家覆核文章，或再稍等一下。',
            elapsedSec: sec,
            actionsHtml: `
              <button type="button" class="yichi7b-btn yichi7b-btn-primary" id="yichi7b-fallback-btn">改看內建覆核文章</button>
              <button type="button" class="yichi7b-btn" id="yichi7b-wait-btn">再等 30 秒</button>
            `,
          });

          const choice = await new Promise((resolve) => {
            dockActionsEl.querySelector('#yichi7b-fallback-btn')?.addEventListener('click', () => resolve('fallback'), { once: true });
            dockActionsEl.querySelector('#yichi7b-wait-btn')?.addEventListener('click', () => resolve('wait'), { once: true });
            setTimeout(() => resolve('fallback'), 15000);
          });

          if (choice === 'fallback') {
            triggerFallback('查詢超過 60 秒，已切換為內建覆核文章。');
            return;
          }
          // Extend another 30s
          jobState.extended = true;
          }
        }

        let poll;
        try {
          poll = await callGas('poll_query', { job_id: jobState.gasJobId });
        } catch {
          continue;
        }
        if (!poll?.ok || !poll.data) continue;
        const st = poll.data;

        if (st.status === 'QUEUED') {
          const qPos = st.queue_position || 1;
          showDock({
            title: qPos > 1 ? `排隊中（目前第 ${qPos} 位）` : '等待本機引擎領取中…',
            pct: 25,
            msg: qPos > 1 ? `前方尚有 ${qPos - 1} 位，預計稍候片刻。` : '本機 AI 引擎即將開始查詢。',
            elapsedSec: sec,
          });
        } else if (st.status === 'QUERYING_NLM') {
          showDock({
            title: '步驟 1/2：查詢 NotebookLM 真實資料',
            pct: 52,
            msg: '正在從失智照護專業來源檢索資料與引用出處…',
            elapsedSec: sec,
          });
        } else if (st.status === 'POLISHING_MUSE') {
          jobState.latestStage1 = st;
          showDock({
            title: '步驟 2/2：Muse AI 整理好讀版',
            pct: 82,
            msg: '已查到真實來源資料，正在整理成溫暖易懂的照護說明…',
            elapsedSec: sec,
          });
        } else if (st.status === 'DONE') {
          const summaryForHistory = (st.nlm_text || st.text || '').replace(/\s+/g, ' ').slice(0, 150);
          saveHistory([...history, { q: d.question.slice(0, 100), a: summaryForHistory }]);
          latestRawNlm = (st.nlm_text && st.engine_used === 'nlm+muse')
            ? { nlm_text: st.nlm_text, engine_used: st.engine_used }
            : null;
          cleanup();
          hideDock();
          postExt({
            id: d.id,
            type: 'result',
            sessionKey: d.sessionKey,
            turn: d.turn,
            text: st.text,
            citations: st.citations || [],
            citationsComplete: Boolean(st.citationsComplete),
          });
          setTimeout(patch7bDom, 120);
          setTimeout(patch7bDom, 500);
          return;
        } else if (st.status === 'FAILED' || st.status === 'CANCELLED') {
          if (st.error_code === 'WORKER_OFFLINE') {
            health.online = false;
            updateStatusBadge();
            triggerFallback(st.error_message);
            return;
          }
          cleanup();
          hideDock();
          postExt({
            id: d.id,
            type: 'error',
            code: 'BRIDGE_ERROR',
            message: st.error_message || '查詢暫時失敗，請稍後再試。',
          });
          return;
        }
      }
    } catch (err) {
      cleanup();
      hideDock();
      postExt({ id: d.id, type: 'error', code: 'NO_EXTENSION', message: String(err?.message || err) });
    }
  }

  /* ========================= Protocol Listener ========================= */
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== window.location.origin) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || d.ns !== NS_PAGE || d.v !== PROTOCOL_V || typeof d.id !== 'string') return;

    if (d.type === 'ping') {
      // Check GAS health; respond with pong if online so React enables AI query mode
      const respondPing = (h) => {
        if (h.online && h.nlm_ok) {
          postExt({ id: d.id, type: 'pong', ext: { id: 'yichi-7b-gas-cloud', version: '0.7.0-7b' } });
        }
      };
      if (health.checked) respondPing(health);
      else checkHealth().then(respondPing);
      return;
    }

    if (d.type === 'ask') {
      handleAsk(d);
    }
  });

  /* ========================= 7B Copy & Raw NLM Panel Patcher ========================= */
  function patch7bDom() {
    const section = document.getElementById('quick-search');
    if (!section) return;

    // 1. Update 7A2 helper line ("本機擴充功能...") and loading line ("由您自己登入的 NotebookLM...")
    for (const el of section.querySelectorAll('p, div, span')) {
      if (el.dataset.yichi7bPatched || el.children.length > 0) continue;
      const t = (el.textContent || '').trim();
      if (t.includes('本機擴充功能') && t.includes('NotebookLM')) {
        el.dataset.yichi7bPatched = '1';
        el.textContent = '課後實驗版 7B：免安裝擴充功能，按「查詢」會透過雲端佇列向 NotebookLM 查核真實來源，再由 Muse AI 以溫暖口語整理，下方保留原始查核回答與引用；點選常見問題仍以關鍵字比對。回答尚未經專家覆核，請不要輸入姓名、電話、身分證字號。';
      } else if (t.includes('由您自己登入的 NotebookLM') || t.includes('請不要關閉 NotebookLM 分頁')) {
        el.dataset.yichi7bPatched = '1';
        el.textContent = '查詢後台 NotebookLM 回答，通常需要 10 到 60 秒，請耐心，先來口三花特調 ☕';
        const parent = el.parentElement;
        if (parent && !parent.querySelector('.yichi7b-sanhua-wrap')) {
          const wrap = document.createElement('div');
          wrap.className = 'yichi7b-sanhua-wrap';
          wrap.innerHTML = '<img class="yichi7b-sanhua-img" src="./sanhua-special.jpg" alt="三花特調"><span class="yichi7b-sanhua-cap">晨光咖啡・三花特調陪您稍候片刻</span>';
          el.insertAdjacentElement('afterend', wrap);
        }
      }
    }

    // 2. Update green badge ("NotebookLM 原始回答") -> "NotebookLM 查核 ＋ Muse AI 整理"
    let resultCard = null;
    for (const el of section.querySelectorAll('span, p, div')) {
      if (el.children.length > 2) continue;
      const txt = (el.textContent || '').trim();
      if (txt === 'NotebookLM 原始回答' || txt === 'NotebookLM 查核 ＋ Muse AI 整理' || txt === 'NotebookLM 查核回答') {
        const label = latestRawNlm?.engine_used === 'nlm+muse'
          ? 'NotebookLM 查核 ＋ Muse AI 整理'
          : 'NotebookLM 查核回答';
        if (txt !== label) {
          for (const node of el.childNodes) {
            if (node.nodeType === Node.TEXT_NODE && node.textContent.includes('NotebookLM')) {
              node.textContent = ' ' + label;
            }
          }
        }
        resultCard = el.closest('article, section, div.rounded-lg, div.rounded-xl') || el.parentElement?.parentElement;
      }
    }

    // 3. Inject collapsible raw NotebookLM answer panel right before citations
    if (latestRawNlm?.nlm_text && resultCard) {
      const existing = resultCard.querySelector('.yichi7b-nlm-raw');
      if (existing && existing.dataset.nlmHash === String(latestRawNlm.nlm_text.length)) return;
      if (existing) existing.remove();

      const details = document.createElement('details');
      details.className = 'yichi7b-nlm-raw';
      details.dataset.nlmHash = String(latestRawNlm.nlm_text.length);
      const summary = document.createElement('summary');
      summary.textContent = 'NotebookLM 原始查核回答（未經 Muse 潤飾）';
      const body = document.createElement('div');
      body.className = 'yichi7b-nlm-raw-body';
      body.textContent = latestRawNlm.nlm_text;
      details.append(summary, body);

      // Insert just before the citations block ("引用來源") if present, else append to card
      const citAnchor = [...resultCard.querySelectorAll('div, section, h4, p')].find((el) =>
        (el.textContent || '').trim().startsWith('引用來源')
      );
      if (citAnchor && citAnchor.parentElement === resultCard) {
        resultCard.insertBefore(details, citAnchor);
      } else if (citAnchor?.parentElement?.parentElement === resultCard) {
        resultCard.insertBefore(details, citAnchor.parentElement);
      } else {
        resultCard.appendChild(details);
      }
    }
  }

  function startObserver() {
    patch7bDom();
    const obs = new MutationObserver(() => patch7bDom());
    obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { mountUi(); checkHealth(); startObserver(); });
  } else {
    mountUi();
    checkHealth();
    startObserver();
  }
})();
