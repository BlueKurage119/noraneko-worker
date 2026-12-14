/**
 * 判子の画面の静的 HTML・CSS・ブラウザー用 JS を生成する。
 * 動的な文字列はすべて DOM の textContent で設定し、HTML として解釈しない。
 */
export function renderStampUiPage(options: { readonly authenticated: boolean }): string {
  const authAttr = options.authenticated ? 'true' : 'false';
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>のらねこ建設 判子の画面</title>
<style>
  :root {
    --bg: #f6f7f9;
    --panel: #ffffff;
    --border: #d0d7de;
    --text: #1f2328;
    --muted: #59636e;
    --accent: #0969da;
    --danger: #cf222e;
    --warn: #9a6700;
    --ok: #1a7f37;
    --cmd-bg: #fff8c5;
    --cmd-border: #d4a72c;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Kaku Gothic ProN", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  header {
    background: #24292f;
    color: #ffffff;
    padding: 12px 20px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
  }
  header h1 { margin: 0; font-size: 18px; }
  .header-actions { display: flex; align-items: center; gap: 10px; font-size: 13px; }
  main { max-width: 1280px; margin: 0 auto; padding: 16px; }
  .hidden { display: none !important; }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 16px;
    margin-bottom: 16px;
  }
  .card h2 { margin-top: 0; font-size: 16px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
  .card h3 { margin: 12px 0 6px; font-size: 14px; }
  .grid { display: grid; grid-template-columns: 1fr 1.4fr; gap: 16px; }
  @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
  .login-box { max-width: 420px; margin: 60px auto; }
  label { display: block; font-weight: 600; margin-bottom: 4px; font-size: 14px; }
  input[type="password"], input[type="text"], textarea, select {
    width: 100%;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: 4px;
    font-size: 14px;
    font-family: inherit;
  }
  button {
    padding: 7px 14px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: #f3f4f6;
    color: var(--text);
    cursor: pointer;
    font-size: 14px;
  }
  button.primary { background: var(--accent); color: #ffffff; border-color: var(--accent); }
  button.danger { background: var(--danger); color: #ffffff; border-color: var(--danger); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .error-msg { color: var(--danger); font-weight: 600; margin-top: 8px; white-space: pre-wrap; }
  .ok-msg { color: var(--ok); font-weight: 600; margin-top: 8px; white-space: pre-wrap; }
  .warn-msg {
    background: #fff8c5;
    border: 1px solid var(--cmd-border);
    color: var(--warn);
    padding: 8px 12px;
    border-radius: 4px;
    margin: 8px 0;
    white-space: pre-wrap;
  }
  .list-item {
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 10px;
    margin-bottom: 8px;
    cursor: pointer;
    background: #ffffff;
  }
  .list-item.selected { border-color: var(--accent); background: #ddf4ff; }
  .meta { font-size: 12px; color: var(--muted); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
  .badge {
    display: inline-block;
    padding: 2px 6px;
    border-radius: 4px;
    font-size: 12px;
    font-weight: 600;
    border: 1px solid var(--border);
    background: #f3f4f6;
    margin-right: 6px;
  }
  .badge-command { background: var(--cmd-bg); border-color: var(--cmd-border); color: #6e4c00; }
  .ext-box {
    background: #f6f8fa;
    border-left: 3px solid #8c959f;
    padding: 8px 10px;
    margin: 6px 0;
  }
  .ext-source { font-size: 11px; color: var(--muted); margin-bottom: 4px; }
  .ext-text { white-space: pre-wrap; word-break: break-word; font-size: 13px; }
  .question-box {
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 10px;
    margin-bottom: 10px;
  }
  .option-row { margin: 4px 0; display: flex; align-items: center; gap: 6px; font-weight: normal; }
  .option-row input { width: auto; }
  .post-item { border: 1px solid var(--border); border-radius: 4px; padding: 10px; margin-bottom: 8px; }
  .post-item.post-command { border-color: var(--cmd-border); background: #fffdf0; }
  .confirm-box {
    border: 2px solid var(--accent);
    background: #f0f7ff;
    padding: 12px;
    border-radius: 4px;
    margin-top: 10px;
  }
  .section-sep { border-top: 1px solid var(--border); margin-top: 16px; padding-top: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 6px; }
  th, td { border: 1px solid var(--border); padding: 6px 8px; text-align: left; }
  th { background: #f6f8fa; }
</style>
</head>
<body data-authenticated="${authAttr}">
  <header>
    <h1>のらねこ建設 判子の画面</h1>
    <div id="header-controls" class="header-actions hidden">
      <span id="last-updated" class="meta">未取得</span>
      <button type="button" id="refresh-btn">今すぐ更新</button>
      <button type="button" id="logout-btn">ログアウト</button>
    </div>
  </header>

  <main>
    <section id="login-view" class="card login-box hidden">
      <h2>ログイン</h2>
      <form id="login-form">
        <label for="passphrase-input">合言葉</label>
        <input id="passphrase-input" type="password" autocomplete="current-password" required>
        <div style="margin-top: 12px;">
          <button type="submit" id="login-btn" class="primary">ログイン</button>
        </div>
        <div id="login-error" class="error-msg" role="alert"></div>
      </form>
    </section>

    <section id="app-view" class="hidden">
      <div id="global-status" class="error-msg"></div>
      <div class="grid">
        <div>
          <div class="card">
            <h2>判子待ち一覧（依頼時刻の古い順）</h2>
            <div id="pending-list"></div>
            <div id="pending-shared-external"></div>
          </div>

          <div class="card">
            <h2>チケット一覧</h2>
            <div id="ticket-list"></div>
          </div>
        </div>

        <div>
          <div id="stamp-result-box"></div>
          <div id="stamp-retry-box" class="warn-msg hidden">
            <div id="stamp-retry-message"></div>
            <div style="margin-top: 8px;">
              <button type="button" id="retry-submit-btn" class="primary">同じ冪等キー・同じ内容で再送</button>
            </div>
          </div>
          <div id="stamp-panel" class="card hidden">
            <h2>設計承認の判子</h2>
            <div id="stamp-stale-warning" class="warn-msg hidden"></div>
            <div id="stamp-target-info"></div>
            <div id="stamp-roster-info"></div>

            <div class="section-sep">
              <h3>1. 承認（設計承認待ち → 製造中）</h3>
              <div id="stamp-questions"></div>
              <div class="meta">承認スコープ: マージ可能宣言まで（固定） / 製造後の監修: なし（固定）</div>
              <div style="margin-top: 10px;">
                <button type="button" id="prepare-approve-btn" class="primary">承認の内容を確認</button>
              </div>
            </div>

            <div class="section-sep">
              <h3>2. 差し戻し（設計承認待ち → 設計中）</h3>
              <label for="return-reason-input">差し戻し理由（必須）</label>
              <textarea id="return-reason-input" rows="3" maxlength="4000"></textarea>
              <div style="margin-top: 10px;">
                <button type="button" id="prepare-return-btn" class="danger">差し戻しの内容を確認</button>
              </div>
            </div>

            <div id="stamp-confirm-box" class="confirm-box hidden">
              <h3>送信前の確認</h3>
              <div id="stamp-confirm-summary" class="mono"></div>
              <div style="margin-top: 10px; display: flex; gap: 8px;">
                <button type="button" id="confirm-submit-btn" class="primary">確定して送信</button>
                <button type="button" id="cancel-confirm-btn">確認を閉じる</button>
              </div>
            </div>

          </div>

          <div id="ticket-detail-panel" class="card hidden">
            <h2>チケット詳細</h2>
            <div id="ticket-detail-body"></div>
          </div>

          <div id="board-panel" class="card hidden">
            <h2>掲示板（新しい順）</h2>
            <div id="board-posts"></div>
          </div>
        </div>
      </div>
    </section>
  </main>

<script>
(() => {
  'use strict';

  const RETRYABLE_CATEGORIES = new Set(['not_accepting', 'transient']);
  const AUTHOR_KIND_LABEL = {
    supervisor: '監督',
    orchestrator: '統括担当',
    assignee: '担当',
    hub: 'ハブ',
  };
  const POST_KIND_LABEL = {
    order: '発注',
    question: '質問',
    answer: '回答',
    delivery: '納品',
    verdict: '判定',
    command: '指令',
    instruction: '指示',
    notice: '通知',
  };

  const state = {
    authenticated: document.body.dataset.authenticated === 'true',
    pollTimerId: null,
    isPolling: false,
    pollRequested: false,
    isSubmittingStamp: false,
    tickets: [],
    pendingStamps: [],
    pendingExternal: [],
    selectedTicketWorkNo: null,
    selectedStampWorkNo: null,
    detailGeneration: 0,
    shownTargetSnapshot: null,
    staleTargetDetected: false,
    refreshTargetOnNextPoll: false,
    renderedQuestionsKey: null,
    draftAnswers: {},
    confirmPreview: null,
    pendingSubmission: null,
  };

  const el = {
    headerControls: document.getElementById('header-controls'),
    lastUpdated: document.getElementById('last-updated'),
    refreshBtn: document.getElementById('refresh-btn'),
    logoutBtn: document.getElementById('logout-btn'),
    loginView: document.getElementById('login-view'),
    loginForm: document.getElementById('login-form'),
    passphraseInput: document.getElementById('passphrase-input'),
    loginBtn: document.getElementById('login-btn'),
    loginError: document.getElementById('login-error'),
    appView: document.getElementById('app-view'),
    globalStatus: document.getElementById('global-status'),
    pendingList: document.getElementById('pending-list'),
    pendingSharedExternal: document.getElementById('pending-shared-external'),
    ticketList: document.getElementById('ticket-list'),
    stampPanel: document.getElementById('stamp-panel'),
    stampStaleWarning: document.getElementById('stamp-stale-warning'),
    stampTargetInfo: document.getElementById('stamp-target-info'),
    stampRosterInfo: document.getElementById('stamp-roster-info'),
    stampQuestions: document.getElementById('stamp-questions'),
    prepareApproveBtn: document.getElementById('prepare-approve-btn'),
    returnReasonInput: document.getElementById('return-reason-input'),
    prepareReturnBtn: document.getElementById('prepare-return-btn'),
    stampConfirmBox: document.getElementById('stamp-confirm-box'),
    stampConfirmSummary: document.getElementById('stamp-confirm-summary'),
    confirmSubmitBtn: document.getElementById('confirm-submit-btn'),
    cancelConfirmBtn: document.getElementById('cancel-confirm-btn'),
    stampRetryBox: document.getElementById('stamp-retry-box'),
    stampRetryMessage: document.getElementById('stamp-retry-message'),
    retrySubmitBtn: document.getElementById('retry-submit-btn'),
    stampResultBox: document.getElementById('stamp-result-box'),
    ticketDetailPanel: document.getElementById('ticket-detail-panel'),
    ticketDetailBody: document.getElementById('ticket-detail-body'),
    boardPanel: document.getElementById('board-panel'),
    boardPosts: document.getElementById('board-posts'),
  };

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function makeEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function renderExternalItem(externalList, index, fallbackText) {
    const box = makeEl('div', 'ext-box');
    const item = Array.isArray(externalList) && index >= 0 && index < externalList.length
      ? externalList[index]
      : null;
    if (!item) {
      box.appendChild(makeEl('div', 'ext-source', '出所: 不明'));
      box.appendChild(makeEl('div', 'ext-text', fallbackText || '本文を取得できませんでした（参照無効）。'));
      return box;
    }
    const kindLabel = AUTHOR_KIND_LABEL[item.author_kind] || item.author_kind;
    box.appendChild(makeEl('div', 'ext-source', '外部データ / 出所: ' + kindLabel + ' (' + item.source + ')'));
    box.appendChild(makeEl('div', 'ext-text', item.untrusted_text));
    return box;
  }

  function sameShownTarget(a, b) {
    if (!a || !b) return false;
    return a.design_commit === b.design_commit
      && a.roster_version === b.roster_version
      && a.approval_request_id === b.approval_request_id;
  }

  function resetAppMemoryAndDom() {
    if (state.pollTimerId !== null) {
      clearInterval(state.pollTimerId);
      state.pollTimerId = null;
    }
    state.isPolling = false;
    state.pollRequested = false;
    state.isSubmittingStamp = false;
    state.tickets = [];
    state.pendingStamps = [];
    state.pendingExternal = [];
    state.selectedTicketWorkNo = null;
    state.selectedStampWorkNo = null;
    state.detailGeneration += 1;
    state.shownTargetSnapshot = null;
    state.staleTargetDetected = false;
    state.refreshTargetOnNextPoll = false;
    state.renderedQuestionsKey = null;
    state.draftAnswers = {};
    state.confirmPreview = null;
    state.pendingSubmission = null;

    el.globalStatus.textContent = '';
    el.lastUpdated.textContent = '未取得';
    el.returnReasonInput.value = '';
    clearChildren(el.pendingList);
    clearChildren(el.pendingSharedExternal);
    clearChildren(el.ticketList);
    clearChildren(el.stampTargetInfo);
    clearChildren(el.stampRosterInfo);
    clearChildren(el.stampQuestions);
    clearChildren(el.stampResultBox);
    clearChildren(el.ticketDetailBody);
    clearChildren(el.boardPosts);
    el.stampPanel.classList.add('hidden');
    el.ticketDetailPanel.classList.add('hidden');
    el.boardPanel.classList.add('hidden');
    el.stampConfirmBox.classList.add('hidden');
    el.stampRetryBox.classList.add('hidden');
    el.stampStaleWarning.classList.add('hidden');
  }

  function switchToLogin(message) {
    state.authenticated = false;
    resetAppMemoryAndDom();
    el.headerControls.classList.add('hidden');
    el.appView.classList.add('hidden');
    el.loginView.classList.remove('hidden');
    el.loginError.textContent = message || '';
    el.passphraseInput.value = '';
  }

  function switchToApp() {
    state.authenticated = true;
    el.loginError.textContent = '';
    el.passphraseInput.value = '';
    el.loginView.classList.add('hidden');
    el.headerControls.classList.remove('hidden');
    el.appView.classList.remove('hidden');
    if (state.pollTimerId !== null) {
      clearInterval(state.pollTimerId);
    }
    void pollAll();
    state.pollTimerId = setInterval(() => {
      void pollAll();
    }, 5000);
  }

  async function apiRequest(url, options) {
    const res = await fetch(url, options);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.status === 401 && url !== '/api/login') {
      switchToLogin('セッションが切れました。再度ログインしてください。');
      return { unauthorized: true, status: 401, data };
    }
    return { unauthorized: false, status: res.status, data };
  }

  async function pollAll() {
    if (!state.authenticated) {
      return;
    }
    if (state.isPolling) {
      state.pollRequested = true;
      return;
    }
    state.isPolling = true;
    try {
      const [ticketsRes, pendingRes] = await Promise.all([
        apiRequest('/api/tickets', { method: 'GET' }),
        apiRequest('/api/stamps/pending', { method: 'GET' }),
      ]);
      if (ticketsRes.unauthorized || pendingRes.unauthorized) {
        return;
      }

      let statusError = '';
      if (ticketsRes.data && ticketsRes.data.hub && Array.isArray(ticketsRes.data.hub.tickets)) {
        state.tickets = ticketsRes.data.hub.tickets;
        renderTicketList();
      } else if (ticketsRes.data && ticketsRes.data.rejection) {
        statusError = '一覧取得エラー (' + ticketsRes.data.rejection.category + '): ' + ticketsRes.data.rejection.message;
      }

      if (pendingRes.data && pendingRes.data.hub && Array.isArray(pendingRes.data.hub.pending)) {
        state.pendingStamps = [...pendingRes.data.hub.pending].sort((a, b) =>
          String(a.requested_at).localeCompare(String(b.requested_at))
        );
        state.pendingExternal = Array.isArray(pendingRes.data.external) ? pendingRes.data.external : [];
        if (state.refreshTargetOnNextPoll) {
          state.refreshTargetOnNextPoll = false;
          if (state.selectedStampWorkNo) {
            const refreshed = state.pendingStamps.find((p) => p.work_no === state.selectedStampWorkNo);
            if (refreshed) {
              state.shownTargetSnapshot = { ...refreshed.shown_target };
            }
          }
        }
        checkStaleTarget();
        renderPendingList();
        renderStampPanel();
      } else if (pendingRes.data && pendingRes.data.rejection) {
        const msg = '判子待ち取得エラー (' + pendingRes.data.rejection.category + '): ' + pendingRes.data.rejection.message;
        statusError = statusError ? statusError + '\\n' + msg : msg;
      }

      el.globalStatus.textContent = statusError;

      if (state.selectedTicketWorkNo) {
        await loadTicketDetailAndBoard(state.selectedTicketWorkNo);
      }
      el.lastUpdated.textContent = '最終更新: ' + new Date().toLocaleTimeString('ja-JP');
    } catch {
      el.globalStatus.textContent = '通信エラーが発生しました。5秒後に再試行します。';
    } finally {
      state.isPolling = false;
      if (state.pollRequested && state.authenticated) {
        state.pollRequested = false;
        void pollAll();
      }
    }
  }

  function checkStaleTarget() {
    if (!state.selectedStampWorkNo || !state.shownTargetSnapshot) {
      state.staleTargetDetected = false;
      return;
    }
    const found = state.pendingStamps.find((p) => p.work_no === state.selectedStampWorkNo);
    if (!found || !sameShownTarget(found.shown_target, state.shownTargetSnapshot)) {
      state.staleTargetDetected = true;
      state.confirmPreview = null;
    } else {
      state.staleTargetDetected = false;
    }
  }

  async function loadTicketDetailAndBoard(workNo) {
    const gen = ++state.detailGeneration;
    const [detailRes, boardRes] = await Promise.all([
      apiRequest('/api/tickets/' + encodeURIComponent(workNo), { method: 'GET' }),
      apiRequest('/api/tickets/' + encodeURIComponent(workNo) + '/board?limit=50', { method: 'GET' }),
    ]);
    if (detailRes.unauthorized || boardRes.unauthorized) {
      return;
    }
    if (gen !== state.detailGeneration || state.selectedTicketWorkNo !== workNo) {
      return;
    }
    if (detailRes.data && detailRes.data.hub) {
      renderTicketDetail(detailRes.data.hub, detailRes.data.external || []);
    }
    if (boardRes.data && boardRes.data.hub) {
      renderBoard(boardRes.data.hub, boardRes.data.external || []);
    }
  }

  function renderPendingList() {
    clearChildren(el.pendingList);
    clearChildren(el.pendingSharedExternal);

    if (state.pendingStamps.length === 0) {
      el.pendingList.appendChild(makeEl('div', 'meta', '現在、判子待ちの項目はありません。'));
    } else {
      for (const item of state.pendingStamps) {
        const div = makeEl('div', 'list-item' + (state.selectedStampWorkNo === item.work_no ? ' selected' : ''));
        const title = makeEl('div', null, item.work_no + '（設計承認）');
        title.style.fontWeight = '600';
        const meta = makeEl(
          'div',
          'meta',
          '依頼時刻: ' + item.requested_at + ' / 編成版: v' + item.roster.version + ' / 独立性: ' + (item.independence_ok ? '適合' : '違反'),
        );
        div.appendChild(title);
        div.appendChild(meta);
        div.addEventListener('click', () => {
          selectStampItem(item);
        });
        el.pendingList.appendChild(div);
      }
    }

    const referencedIndices = new Set();
    for (const item of state.pendingStamps) {
      for (const q of item.questions || []) {
        referencedIndices.add(q.external_index);
      }
    }
    const unreferenced = [];
    for (let i = 0; i < state.pendingExternal.length; i += 1) {
      if (!referencedIndices.has(i)) {
        unreferenced.push(i);
      }
    }
    if (unreferenced.length > 0) {
      const heading = makeEl('h3', null, '判子待ち応答の補足（外部データ）');
      el.pendingSharedExternal.appendChild(heading);
      for (const idx of unreferenced) {
        el.pendingSharedExternal.appendChild(renderExternalItem(state.pendingExternal, idx));
      }
    }
  }

  function selectStampItem(item) {
    // 送信中は選択を変えさせない（遅れて届いた応答の後処理が、別の項目の下書きを消さないようにする）
    if (state.isSubmittingStamp) {
      return;
    }
    state.selectedStampWorkNo = item.work_no;
    state.selectedTicketWorkNo = item.work_no;
    state.shownTargetSnapshot = { ...item.shown_target };
    state.staleTargetDetected = false;
    state.refreshTargetOnNextPoll = false;
    state.renderedQuestionsKey = null;
    state.draftAnswers = {};
    el.returnReasonInput.value = '';
    state.confirmPreview = null;
    clearChildren(el.stampResultBox);
    renderPendingList();
    renderTicketList();
    renderStampPanel();
    void loadTicketDetailAndBoard(item.work_no);
  }

  function renderRosterTable(container, roster, independenceOk) {
    const isIndependent = independenceOk !== undefined ? independenceOk : roster.independence_ok;
    container.appendChild(
      makeEl(
        'div',
        'meta',
        '編成表 v' + roster.version + ' / 承認済み: ' + (roster.approved ? 'はい' : 'いいえ') +
          ' / 独立性: ' + (isIndependent ? '適合' : '違反'),
      ),
    );
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const h of ['相', 'CLI', 'モデル', 'モデル提供元', '表内', '担当']) {
      hr.appendChild(makeEl('th', null, h));
    }
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const slot of roster.slots || []) {
      const tr = document.createElement('tr');
      tr.appendChild(makeEl('td', null, slot.phase));
      tr.appendChild(makeEl('td', null, slot.cli));
      tr.appendChild(makeEl('td', null, slot.model));
      tr.appendChild(makeEl('td', null, slot.model_vendor));
      tr.appendChild(makeEl('td', null, slot.in_table ? '○' : '×'));
      const assigneeText = slot.assignee
        ? (slot.assignee.display_name || '(無名)') + (slot.assignee.claimed ? ' [引受済]' : ' [未引受]')
        : '未割当';
      tr.appendChild(makeEl('td', null, assigneeText));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  }

  function renderStampPanel() {
    if (!state.selectedStampWorkNo) {
      el.stampPanel.classList.add('hidden');
      clearChildren(el.stampTargetInfo);
      clearChildren(el.stampRosterInfo);
      clearChildren(el.stampQuestions);
      clearChildren(el.stampStaleWarning);
      state.renderedQuestionsKey = null;
      el.stampConfirmBox.classList.add('hidden');
      renderRetryBox();
      el.stampStaleWarning.classList.add('hidden');
      return;
    }
    const item = state.pendingStamps.find((p) => p.work_no === state.selectedStampWorkNo);
    el.stampPanel.classList.remove('hidden');

    clearChildren(el.stampStaleWarning);
    if (state.staleTargetDetected) {
      el.stampStaleWarning.classList.remove('hidden');
      el.stampStaleWarning.appendChild(
        makeEl(
          'div',
          null,
          '表示中の対象版が変わったか、依頼が一覧から消えました。古い入力での新規送信は停止されています。結果不明の操作がある場合は下の再送ボタンで結果を確認できます。',
        ),
      );
      if (item) {
        const reloadBtn = makeEl('button', null, '新しい版を読み込む');
        reloadBtn.type = 'button';
        reloadBtn.style.marginTop = '8px';
        reloadBtn.addEventListener('click', () => {
          selectStampItem(item);
        });
        el.stampStaleWarning.appendChild(reloadBtn);
      }
    } else {
      el.stampStaleWarning.classList.add('hidden');
    }

    const canNewSubmit = Boolean(item) && !state.staleTargetDetected && !state.isSubmittingStamp;
    el.prepareApproveBtn.disabled = !canNewSubmit;
    el.prepareReturnBtn.disabled = !canNewSubmit;

    if (item && !state.staleTargetDetected) {
      clearChildren(el.stampTargetInfo);
      el.stampTargetInfo.appendChild(makeEl('div', null, '作業番号: ' + item.work_no));
      el.stampTargetInfo.appendChild(
        makeEl(
          'div',
          'mono',
          'shown_target: design_commit=' + item.shown_target.design_commit +
            ' / roster_version=' + item.shown_target.roster_version +
            ' / approval_request_id=' + item.shown_target.approval_request_id,
        ),
      );

      clearChildren(el.stampRosterInfo);
      renderRosterTable(el.stampRosterInfo, item.roster, item.independence_ok);

      renderQuestions(item);
    }

    if (state.confirmPreview && !state.staleTargetDetected) {
      el.stampConfirmBox.classList.remove('hidden');
      el.stampConfirmSummary.textContent = state.confirmPreview.summaryText;
      el.confirmSubmitBtn.disabled = state.isSubmittingStamp;
      el.cancelConfirmBtn.disabled = state.isSubmittingStamp;
    } else {
      el.stampConfirmBox.classList.add('hidden');
    }

    renderRetryBox();
  }

  // 結果不明の操作は、選択中の項目や判子待ち一覧に関係なく再送できるようにする
  function renderRetryBox() {
    if (state.pendingSubmission) {
      el.stampRetryBox.classList.remove('hidden');
      el.stampRetryMessage.textContent = state.pendingSubmission.statusMessage;
      el.retrySubmitBtn.disabled = state.isSubmittingStamp;
    } else {
      el.stampRetryBox.classList.add('hidden');
    }
  }

  function renderQuestions(item) {
    const key =
      item.work_no +
      ':' +
      item.shown_target.design_commit +
      ':' +
      item.shown_target.roster_version +
      ':' +
      item.shown_target.approval_request_id;
    if (state.renderedQuestionsKey === key) {
      return;
    }

    clearChildren(el.stampQuestions);
    const questions = item.questions || [];
    if (questions.length === 0) {
      el.stampQuestions.appendChild(makeEl('div', 'meta', '要確認事項はありません（answers: [] として送信します）。'));
      state.renderedQuestionsKey = key;
      return;
    }
    for (const q of questions) {
      const box = makeEl('div', 'question-box');
      box.appendChild(makeEl('div', null, '問い ' + q.question_no));
      box.appendChild(renderExternalItem(state.pendingExternal, q.external_index));

      const draft = state.draftAnswers[q.question_no] || { option: '', free_text: '' };
      state.draftAnswers[q.question_no] = draft;

      for (const opt of q.options || []) {
        const row = makeEl('label', 'option-row');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'q-' + item.work_no + '-' + q.question_no;
        radio.value = opt.id;
        radio.checked = draft.option === opt.id;
        radio.addEventListener('change', () => {
          draft.option = opt.id;
        });
        row.appendChild(radio);
        const recMark = q.recommended_option === opt.id ? ' [推奨]' : '';
        row.appendChild(document.createTextNode(opt.id + ': ' + opt.label + recMark));
        box.appendChild(row);
      }

      if (q.free_text_allowed) {
        const ftLabel = makeEl('div', 'meta', '自由記述（許可されています）');
        const ftInput = document.createElement('textarea');
        ftInput.rows = 2;
        ftInput.maxLength = 4000;
        ftInput.value = draft.free_text || '';
        ftInput.addEventListener('input', () => {
          draft.free_text = ftInput.value;
        });
        box.appendChild(ftLabel);
        box.appendChild(ftInput);
      }

      el.stampQuestions.appendChild(box);
    }
    state.renderedQuestionsKey = key;
  }

  function renderTicketList() {
    clearChildren(el.ticketList);
    if (state.tickets.length === 0) {
      el.ticketList.appendChild(makeEl('div', 'meta', 'チケットはありません。'));
      return;
    }
    for (const t of state.tickets) {
      const div = makeEl('div', 'list-item' + (state.selectedTicketWorkNo === t.work_no ? ' selected' : ''));
      const header = makeEl('div', null, t.work_no + ' [' + t.project + '] — ' + t.state_label + ' (' + t.state + ')');
      header.style.fontWeight = '600';
      const meta = makeEl(
        'div',
        'meta',
        'ルート: ' + t.route + ' / 差し戻し: ' + t.return_count + '回 / 更新: ' + t.updated_at,
      );
      div.appendChild(header);
      div.appendChild(meta);
      div.addEventListener('click', () => {
        state.selectedTicketWorkNo = t.work_no;
        renderTicketList();
        void loadTicketDetailAndBoard(t.work_no);
      });
      el.ticketList.appendChild(div);
    }
  }

  function renderTicketDetail(detail, externalList) {
    el.ticketDetailPanel.classList.remove('hidden');
    clearChildren(el.ticketDetailBody);
    const t = detail.ticket;
    el.ticketDetailBody.appendChild(
      makeEl('div', null, t.work_no + ' [' + t.project + '] — ' + t.state_label + ' (' + t.state + ')'),
    );
    el.ticketDetailBody.appendChild(
      makeEl('div', 'mono', 'base_branch: ' + detail.base_branch + ' / work_branch: ' + detail.work_branch),
    );
    el.ticketDetailBody.appendChild(
      makeEl(
        'div',
        'mono',
        'approved_design_commit: ' + (detail.approved_design_commit || 'なし') +
          ' / accepted_commit: ' + (detail.accepted_commit || 'なし'),
      ),
    );

    if (Array.isArray(externalList) && externalList.length > 0) {
      el.ticketDetailBody.appendChild(makeEl('h3', null, '要件・受け入れ条件（外部データ）'));
      for (let i = 0; i < externalList.length; i += 1) {
        el.ticketDetailBody.appendChild(renderExternalItem(externalList, i));
      }
    }

    el.ticketDetailBody.appendChild(makeEl('h3', null, '編成表'));
    if (detail.roster) {
      renderRosterTable(el.ticketDetailBody, detail.roster);
    } else {
      el.ticketDetailBody.appendChild(makeEl('div', 'meta', '編成表はまだありません。'));
    }

    el.ticketDetailBody.appendChild(makeEl('h3', null, '遷移の記録 (' + detail.transitions.length + '件)'));
    for (const tr of detail.transitions) {
      el.ticketDetailBody.appendChild(
        makeEl(
          'div',
          'meta',
          'No.' + tr.no + ' ' + (tr.from || 'なし') + ' → ' + tr.to + ' (' + tr.operation + ' / ' + tr.actor_kind + ' / ' + tr.at + ')',
        ),
      );
    }

    const checks = Array.isArray(detail.checks) ? detail.checks : [];
    el.ticketDetailBody.appendChild(makeEl('h3', null, '検査結果 (' + checks.length + '件)'));
    if (checks.length === 0) {
      el.ticketDetailBody.appendChild(makeEl('div', 'meta', '検査の実行記録はありません。'));
    } else {
      for (const run of checks) {
        const runStatus = run.all_required_ok === true ? '必須合格' : run.all_required_ok === false ? '必須不合格' : '判定中';
        el.ticketDetailBody.appendChild(
          makeEl(
            'div',
            'mono',
            '実行 #' + run.id + ' / ' + runStatus + ' / 対象コミット: ' + run.target_commit +
              ' / 開始: ' + run.started_at + ' / 終了: ' + (run.ended_at || '実行中'),
          ),
        );
        for (const chk of run.items || []) {
          const reqLabel = chk.required ? '必須' : '任意';
          const okLabel = chk.ok ? '合格' : '不合格';
          const exitText = chk.exit_code !== null ? String(chk.exit_code) : '-';
          el.ticketDetailBody.appendChild(
            makeEl(
              'div',
              'meta',
              '  [' + chk.idx + '] ' + chk.name + ' (' + reqLabel + '): ' + okLabel +
                ' / 終了コード: ' + exitText + ' / 時間: ' + chk.duration_ms + 'ms',
            ),
          );
        }
      }
    }

    const notices = Array.isArray(detail.supervisor_notices) ? detail.supervisor_notices : [];
    el.ticketDetailBody.appendChild(makeEl('h3', null, '監督宛て通知 (' + notices.length + '件)'));
    if (notices.length === 0) {
      el.ticketDetailBody.appendChild(makeEl('div', 'meta', '監督宛ての通知はありません。'));
    } else {
      for (const notice of notices) {
        const box = makeEl('div', 'post-item');
        box.appendChild(makeEl('div', 'meta', '投稿 #' + notice.thread_seq + ' / 時刻: ' + notice.at));
        box.appendChild(renderExternalItem(externalList, notice.external_index));
        el.ticketDetailBody.appendChild(box);
      }
    }

    const lifecycleHost = lifecycleHostFor(detail.ticket.work_no);
    el.ticketDetailBody.appendChild(lifecycleHost);
    void renderLifecycleControls(detail, lifecycleHost);
  }

  // 一時停止・再開・取消しの操作（Issue 28）。理由の入力・結果の表示・操作の欄は作業番号にひもづけ、
  // 詳細の再描画をまたいで残す。チケットを切り替えたら捨てる
  const lifecycle = { workNo: null, node: null, gen: 0, resultText: '', pause: '', cancel: '', fetching: false, refetch: false };
  const LIFECYCLE_REASON_LABEL = {
    cli_failure: 'CLI障害（再開の判子で解消扱い）',
    supervisor: '監督の指令（再開の判子で解消扱い）',
    hub_restart: 'ハブの再起動（終了確認の後に再開の判子で解消扱い）',
  };

  function dirtyLabel(v) {
    return v === true ? 'あり' : v === false ? 'なし' : '不明';
  }

  function untrackedLabel(v) {
    return v === true ? 'あり' : v === false ? 'なし' : '確かめられない';
  }

  function lifecycleHostFor(workNo) {
    if (lifecycle.workNo !== workNo || lifecycle.node === null) {
      lifecycle.workNo = workNo;
      lifecycle.node = makeEl('div', 'card');
      lifecycle.node.appendChild(makeEl('div', 'meta', '一時停止・再開・取消しの確かめを取得しています。'));
      lifecycle.resultText = '';
      lifecycle.pause = '';
      lifecycle.cancel = '';
      lifecycle.gen += 1;
      lifecycle.fetching = false;
      lifecycle.refetch = false;
    }
    return lifecycle.node;
  }

  async function renderLifecycleControls(detail, host) {
    const workNo = detail.ticket.work_no;
    // 同じチケットの確かめの照会は重ねない。走っている間に描き直しがあれば、終わってからもう一度照会する
    if (lifecycle.fetching) {
      lifecycle.refetch = true;
      return;
    }
    lifecycle.fetching = true;
    const myGen = lifecycle.gen;
    let res;
    try {
      res = await apiRequest('/api/tickets/' + encodeURIComponent(workNo) + '/stamp-check', { method: 'GET' });
    } finally {
      if (lifecycle.gen === myGen) lifecycle.fetching = false;
    }
    if (res.unauthorized) return;
    // 応答が届くまでは操作の欄を差し替えない。別のチケットに切り替わっていたら捨てる
    if (lifecycle.workNo !== workNo || lifecycle.gen !== myGen || state.selectedTicketWorkNo !== workNo) {
      return;
    }
    if (lifecycle.refetch) {
      lifecycle.refetch = false;
      void renderLifecycleControls(detail, host);
    }
    clearChildren(host);
    if (!res.data || !res.data.hub) {
      host.appendChild(makeEl('div', 'meta', '一時停止・再開・取消しの確かめを取得できませんでした。'));
      return;
    }
    const check = res.data.hub;
    const terminal = check.state === 'done' || check.state === 'cancelled';
    const resultBox = makeEl('div', 'meta', lifecycle.resultText);

    function showResult(text) {
      lifecycle.resultText = text;
      resultBox.textContent = text;
    }

    // 送ったときと同じチケットの操作の欄が、今も出ているか
    function stillHere() {
      return state.selectedTicketWorkNo === workNo && lifecycle.workNo === workNo && lifecycle.gen === myGen;
    }

    async function send(path, payload, label) {
      if (!stillHere()) return;
      showResult('');
      try {
        const r = await apiRequest(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload),
        });
        if (r.unauthorized) return;
        if (!stillHere()) return;
        if (r.status === 200 && r.data && r.data.hub) {
          lifecycle.pause = '';
          lifecycle.cancel = '';
          lifecycle.resultText = '[' + label + '] 判子が成立しました: 状態=' + r.data.hub.state + ' / 承認記録番号=' + r.data.hub.approval_record_seq;
          await loadTicketDetailAndBoard(workNo);
          await pollAll();
          return;
        }
        if (r.data && r.data.rejection) {
          showResult('[' + label + '] 拒否 (' + r.data.rejection.category + '/' + r.data.rejection.condition + '): ' + r.data.rejection.message);
          return;
        }
        showResult('[' + label + '] 応答の形式が不明です。');
      } catch {
        if (!stillHere()) return;
        showResult('[' + label + '] 通信エラーが発生しました。');
      }
    }

    function clonesText() {
      if (!check.clones || check.clones.length === 0) return '作業クローンなし';
      return check.clones.map((c) => c.phase + '：追跡済みファイルの未コミット差分：' + dirtyLabel(c.dirty) + '、未追跡のファイル：' + untrackedLabel(c.untracked)).join(' / ');
    }

    function resumeNote() {
      const clones = check.clones || [];
      const notes = [];
      if (clones.length === 0 || clones.some((c) => c.phase !== 'accept')) {
        notes.push('未コミット差分は新しい起動へ引き継がれません。前の作業クローンは残し、完了・取消しのときに破棄します');
      }
      if (clones.some((c) => c.phase === 'accept')) {
        notes.push('検収の作業クローンは、次の起動のときに作り直し、残っていた変更は捨てます（有無だけを記録します）');
      }
      return notes.join('。');
    }

    host.appendChild(makeEl('h3', null, '一時停止・再開・取消し'));
    host.appendChild(makeEl('div', 'meta', '追跡済みファイルの未コミット差分：' + clonesText()));

    if (check.state === 'paused') {
      const reasons = check.pause_reasons || [];
      host.appendChild(makeEl('div', null, '停止前の状態: ' + (check.paused_from_state || '不明')));
      for (const r of reasons) {
        host.appendChild(makeEl('div', 'meta', '停止の理由: ' + r + ' — ' + (LIFECYCLE_REASON_LABEL[r] || '未解消')));
      }
      const blockers = check.resume_blockers || [];
      host.appendChild(makeEl('div', 'meta', '再開できない理由: ' + (blockers.length === 0 ? 'なし（再開できる見込み）' : blockers.join(', '))));
      const resumeBtn = makeEl('button', 'primary', '再開');
      resumeBtn.type = 'button';
      resumeBtn.addEventListener('click', () => {
        if (!window.confirm('作業番号 ' + workNo + ' を再開します。作業クローンの状態: ' + clonesText() + '。' + resumeNote() + '。よろしいですか。')) return;
        void send('/api/stamps/resume', {
          idempotency_key: crypto.randomUUID(),
          work_no: workNo,
          shown_target: { state: 'paused', last_transition_seq: check.last_transition_seq },
          shown_clones: check.clones || [],
        }, '再開');
      });
      host.appendChild(resumeBtn);
    } else if (!terminal) {
      const pauseInput = document.createElement('input');
      pauseInput.type = 'text';
      pauseInput.placeholder = '一時停止の理由';
      pauseInput.value = lifecycle.pause;
      pauseInput.addEventListener('input', () => { lifecycle.pause = pauseInput.value; });
      const pauseBtn = makeEl('button', null, '一時停止');
      pauseBtn.type = 'button';
      pauseBtn.addEventListener('click', () => {
        const reason = pauseInput.value.trim();
        if (reason.length === 0) { showResult('一時停止の理由を入力してください。'); return; }
        if (!window.confirm('作業番号 ' + workNo + ' を一時停止し、動いている起動を止めます。よろしいですか。')) return;
        void send('/api/stamps/pause', {
          idempotency_key: crypto.randomUUID(),
          work_no: workNo,
          shown_target: { state: check.state, last_transition_seq: check.last_transition_seq },
          reason,
        }, '一時停止');
      });
      host.appendChild(pauseInput);
      host.appendChild(pauseBtn);
    }
    if (!terminal) {
      const cancelInput = document.createElement('input');
      cancelInput.type = 'text';
      cancelInput.placeholder = '取消しの理由';
      cancelInput.value = lifecycle.cancel;
      cancelInput.addEventListener('input', () => { lifecycle.cancel = cancelInput.value; });
      const cancelBtn = makeEl('button', 'danger', '取消し');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        const reason = cancelInput.value.trim();
        if (reason.length === 0) { showResult('取消しの理由を入力してください。'); return; }
        if (!window.confirm('作業番号 ' + workNo + ' を取り消します（元に戻せません）。作業クローンの状態: ' + clonesText() + '。作業クローンは、担当の終了の後に、前の世代も含めて破棄します。未コミットの差分・未追跡のファイルがあるものは破棄保留にして知らせます。本線の作業ブランチは残します。よろしいですか。')) return;
        void send('/api/stamps/cancel', {
          idempotency_key: crypto.randomUUID(),
          work_no: workNo,
          shown_target: { state: check.state, last_transition_seq: check.last_transition_seq },
          reason,
          shown_clones: check.clones || [],
        }, '取消し');
      });
      host.appendChild(cancelInput);
      host.appendChild(cancelBtn);
    }
    host.appendChild(resultBox);
  }

  function renderBoard(board, externalList) {
    el.boardPanel.classList.remove('hidden');
    clearChildren(el.boardPosts);
    const posts = [...(board.posts || [])].sort((a, b) => b.post_id - a.post_id);
    if (posts.length === 0) {
      el.boardPosts.appendChild(makeEl('div', 'meta', '投稿はありません。'));
      return;
    }
    for (const post of posts) {
      const box = makeEl('div', 'post-item' + (post.kind === 'command' ? ' post-command' : ''));
      const header = document.createElement('div');
      const kindBadge = makeEl(
        'span',
        'badge' + (post.kind === 'command' ? ' badge-command' : ''),
        POST_KIND_LABEL[post.kind] || post.kind,
      );
      header.appendChild(kindBadge);
      const authorLabel = AUTHOR_KIND_LABEL[post.author_kind] || post.author_kind;
      const toText = Array.isArray(post.to) && post.to.length > 0 ? post.to.join(', ') : 'なし';
      header.appendChild(
        makeEl('span', 'meta', '投稿者: ' + authorLabel + ' / 宛先: ' + toText + ' / 時刻: ' + post.at),
      );
      box.appendChild(header);
      box.appendChild(renderExternalItem(externalList, post.external_index));
      el.boardPosts.appendChild(box);
    }
  }

  function buildApprovePayload() {
    const item = state.pendingStamps.find((p) => p.work_no === state.selectedStampWorkNo);
    if (!item || state.staleTargetDetected) {
      return { ok: false, error: '有効な判子待ち項目が選択されていません。' };
    }
    const answers = [];
    for (const q of item.questions || []) {
      const draft = state.draftAnswers[q.question_no] || { option: '', free_text: '' };
      const hasOption = typeof draft.option === 'string' && draft.option.length > 0;
      const hasFreeText = typeof draft.free_text === 'string' && draft.free_text.trim().length > 0;
      if (!hasOption && !hasFreeText) {
        return { ok: false, error: '問い ' + q.question_no + ' に回答してください。' };
      }
      const ans = { question_no: q.question_no };
      if (hasOption) ans.option = draft.option;
      if (q.free_text_allowed && hasFreeText) ans.free_text = draft.free_text.trim();
      answers.push(ans);
    }
    return {
      ok: true,
      payload: {
        decision: 'approve',
        idempotency_key: crypto.randomUUID(),
        work_no: item.work_no,
        shown_target: { ...item.shown_target },
        answers,
        post_build_review: false,
        approval_scope: 'until_merge_declaration',
      },
      summaryText:
        '操作: 承認\\n作業番号: ' + item.work_no +
        '\\n対象版: design_commit=' + item.shown_target.design_commit +
        ', roster_version=' + item.shown_target.roster_version +
        ', approval_request_id=' + item.shown_target.approval_request_id +
        '\\n遷移先: 製造中 (building)\\nスコープ: マージ可能宣言まで / 製造後監修: なし\\n回答数: ' + answers.length,
    };
  }

  function buildReturnPayload() {
    const item = state.pendingStamps.find((p) => p.work_no === state.selectedStampWorkNo);
    if (!item || state.staleTargetDetected) {
      return { ok: false, error: '有効な判子待ち項目が選択されていません。' };
    }
    const reason = el.returnReasonInput.value.trim();
    if (reason.length === 0) {
      return { ok: false, error: '差し戻し理由を入力してください。' };
    }
    return {
      ok: true,
      payload: {
        decision: 'return',
        idempotency_key: crypto.randomUUID(),
        work_no: item.work_no,
        shown_target: { ...item.shown_target },
        reason,
      },
      summaryText:
        '操作: 差し戻し\\n作業番号: ' + item.work_no +
        '\\n対象版: design_commit=' + item.shown_target.design_commit +
        ', roster_version=' + item.shown_target.roster_version +
        ', approval_request_id=' + item.shown_target.approval_request_id +
        '\\n遷移先: 設計中 (designing)\\n理由: ' + reason,
    };
  }

  async function executeStampSubmission(submission) {
    if (state.isSubmittingStamp) {
      return;
    }
    const targetWorkNo = submission.payload.work_no;
    const decisionLabel = submission.payload.decision === 'approve' ? '承認' : '差し戻し';
    const submissionPrefix = '[作業番号: ' + targetWorkNo + ' / 操作: ' + decisionLabel + '] ';

    state.isSubmittingStamp = true;
    clearChildren(el.stampResultBox);
    renderStampPanel();
    try {
      const res = await apiRequest('/api/stamps/design-approval', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(submission.payload),
      });
      if (res.unauthorized) {
        return;
      }

      if (res.status === 200 && res.data && res.data.hub) {
        const hub = res.data.hub;
        state.confirmPreview = null;
        if (state.pendingSubmission && state.pendingSubmission.workNo === targetWorkNo) {
          state.pendingSubmission = null;
        }
        state.draftAnswers = {};
        el.returnReasonInput.value = '';
        state.selectedStampWorkNo = null;
        state.shownTargetSnapshot = null;
        state.staleTargetDetected = false;
        state.refreshTargetOnNextPoll = false;
        state.renderedQuestionsKey = null;
        el.stampResultBox.appendChild(
          makeEl(
            'div',
            'card ok-msg',
            submissionPrefix + '判子が成立しました: 状態=' + hub.state + ' / 遷移No=' + hub.transition_no + ' / 承認記録番号=' + hub.approval_record_seq,
          ),
        );
        renderStampPanel();
        await pollAll();
        return;
      }

      if (res.status === 202 || (res.data && res.data.outcome === 'in_progress')) {
        state.confirmPreview = null;
        state.pendingSubmission = {
          workNo: targetWorkNo,
          decision: submission.payload.decision,
          payload: submission.payload,
          statusMessage: submissionPrefix + '処理中 (202) です。監督の操作で同じ冪等キーにより再送して結果を確認できます。',
        };
        renderStampPanel();
        return;
      }

      if (res.data && res.data.rejection) {
        const rej = res.data.rejection;
        if (rej.category === 'target_mismatch') {
          state.confirmPreview = null;
          if (state.pendingSubmission && state.pendingSubmission.workNo === targetWorkNo) {
            state.pendingSubmission = null;
          }
          state.draftAnswers = {};
          el.returnReasonInput.value = '';
          state.renderedQuestionsKey = null;
          state.refreshTargetOnNextPoll = true;
          el.stampResultBox.appendChild(
            makeEl('div', 'card error-msg', submissionPrefix + '対象版が変わりました (target_mismatch): ' + rej.message + '。最新の版を取り直します。'),
          );
          await pollAll();
          return;
        }
        if (RETRYABLE_CATEGORIES.has(rej.category)) {
          state.confirmPreview = null;
          state.pendingSubmission = {
            workNo: targetWorkNo,
            decision: submission.payload.decision,
            payload: submission.payload,
            statusMessage: submissionPrefix + '再送可能な拒否 (' + rej.category + '): ' + rej.message + '。同じ冪等キーで再送できます。',
          };
          renderStampPanel();
          return;
        }
        state.confirmPreview = null;
        if (state.pendingSubmission && state.pendingSubmission.workNo === targetWorkNo) {
          state.pendingSubmission = null;
        }
        el.stampResultBox.appendChild(makeEl('div', 'card error-msg', submissionPrefix + '拒否 (' + rej.category + '): ' + rej.message));
        return;
      }

      state.confirmPreview = null;
      state.pendingSubmission = {
        workNo: targetWorkNo,
        decision: submission.payload.decision,
        payload: submission.payload,
        statusMessage: submissionPrefix + '応答の形式が不明です。同じ冪等キーで再送して結果を確認できます。',
      };
    } catch {
      state.confirmPreview = null;
      state.pendingSubmission = {
        workNo: targetWorkNo,
        decision: submission.payload.decision,
        payload: submission.payload,
        statusMessage: submissionPrefix + '通信が切断されました。同じ冪等キー・同じ内容で再送できます。',
      };
    } finally {
      state.isSubmittingStamp = false;
      renderStampPanel();
    }
  }

  el.loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    el.loginError.textContent = '';
    el.loginBtn.disabled = true;
    try {
      const res = await apiRequest('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ passphrase: el.passphraseInput.value }),
      });
      if (res.status === 200 && res.data && res.data.outcome === 'accepted') {
        switchToApp();
      } else if (res.data && res.data.rejection) {
        el.loginError.textContent = res.data.rejection.message;
      } else {
        el.loginError.textContent = 'ログインに失敗しました。';
      }
    } catch {
      el.loginError.textContent = '通信エラーが発生しました。';
    } finally {
      el.loginBtn.disabled = false;
    }
  });

  el.logoutBtn.addEventListener('click', async () => {
    try {
      await apiRequest('/api/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: '{}',
      });
    } finally {
      switchToLogin('');
    }
  });

  el.refreshBtn.addEventListener('click', () => {
    void pollAll();
  });

  el.prepareApproveBtn.addEventListener('click', () => {
    clearChildren(el.stampResultBox);
    const built = buildApprovePayload();
    if (!built.ok) {
      el.stampResultBox.appendChild(makeEl('div', 'error-msg', built.error));
      return;
    }
    state.confirmPreview = { payload: built.payload, summaryText: built.summaryText };
    renderStampPanel();
  });

  el.prepareReturnBtn.addEventListener('click', () => {
    clearChildren(el.stampResultBox);
    const built = buildReturnPayload();
    if (!built.ok) {
      el.stampResultBox.appendChild(makeEl('div', 'error-msg', built.error));
      return;
    }
    state.confirmPreview = { payload: built.payload, summaryText: built.summaryText };
    renderStampPanel();
  });

  el.cancelConfirmBtn.addEventListener('click', () => {
    state.confirmPreview = null;
    renderStampPanel();
  });

  el.confirmSubmitBtn.addEventListener('click', () => {
    if (!state.confirmPreview) {
      return;
    }
    void executeStampSubmission({ payload: state.confirmPreview.payload });
  });

  el.retrySubmitBtn.addEventListener('click', () => {
    if (!state.pendingSubmission) {
      return;
    }
    void executeStampSubmission({ payload: state.pendingSubmission.payload });
  });

  if (state.authenticated) {
    switchToApp();
  } else {
    switchToLogin('');
  }
})();
</script>
</body>
</html>
`;
}
