const $ = (selector) => document.querySelector(selector);
const dialog = $('dialog'),
  form = $('form'),
  steps = $('#steps');
const names = { claude: 'Claude', codex: 'Codex' };
const time = (date) =>
  new Date(date).toLocaleString('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
function append(parent, tag, value) {
  const element = document.createElement(tag);
  element.textContent = value ?? '';
  parent.append(element);
  return element;
}
let data,
  busy = false,
  reconnect = false,
  dialogRun = 0,
  oauthBusy = false;
function render() {
  const cards = $('#cards');
  cards.replaceChildren();
  $('#mode').textContent = data.remote ? '同期ビュー' : 'この Mac';
  $('#add').hidden = data.remote;
  const toggle = $('#oauth-toggle');
  toggle.hidden = data.remote || data.oauthEnabled === undefined;
  toggle.textContent = data.oauthEnabled ? 'OAuth実験を停止' : '既定Claude OAuthを有効化（実験）';
  toggle.disabled = oauthBusy;
  $('#stamp').textContent = data.updatedAt
    ? time(data.updatedAt) +
      ' 更新' +
      (data.sync === 'error' ? ' ・同期失敗' : data.sync ? ' ・同期済み' : '')
    : '';
  for (const service of data.services ?? []) {
    const { id, name, metrics, observedAt, auth, source, cached } = service;
    const oauth = source === 'oauth-experiment';
    if ($('select').value && $('select').value !== names[id]) continue;
    const card = append(cards, 'article');
    card.className = id;
    append(card, 'strong', names[id]);
    append(card, 'h2', name);
    if (observedAt) append(card, 'span', '観測 ' + time(observedAt) + (cached ? '（キャッシュ）' : ''));
    if (oauth) append(card, 'span', 'OAuth内部API（実験）');
    const active = metrics.filter(
      (m) => !m.resetsAt || m.resetsAt > Date.now() / 1000,
    );
    if (!active.length)
      append(
        card,
        'p',
        data.remote
          ? '利用枠を取得できません。収集元の Mac で確認してください。'
          : oauth
            ? auth === 'required'
              ? '公式 Claude Code で claude auth login を実行し、収集サーバーを再起動してください。'
              : auth === 'expired'
                ? 'トークンの期限が切れています。公式 Claude Code が更新するか再認証すると、次の取得で自動的に再開します。'
              : service.retryAfterSeconds != null
                ? 'レート制限中。次回取得まで最低 ' + service.retryAfterSeconds + ' 秒。'
                : 'OAuthの利用枠は未取得です。次回取得を待つか、公式CLIで確認してください。'
            : auth === 'required'
            ? '未認証です。再接続してください。'
            : id === 'claude'
              ? auth === 'connected'
                ? '認証済み。Claude Code の新しい利用枠通知を待っています。'
                : '認証状態を確認できません。利用枠の未取得だけでは再認証が必要とは限りません。'
              : '利用枠を取得できません。一時的な取得失敗の可能性があります。更新しても続く場合は再接続をお試しください。',
      );
    if (active.length && id === 'claude' && !data.remote && auth === 'unknown')
      append(card, 'p', '認証状態は未確認です（最後の観測値を表示）。');
    if (!data.remote && !oauth) {
      const button = append(card, 'button', '再接続');
      button.className = 'reconnect';
      button.setAttribute('aria-label', names[id] + ' ' + name + ' を再接続');
      button.onclick = () => openDialog(name, id);
    }
    for (const m of active) {
      const row = append(card, 'div');
      row.className = 'row';
      append(row, 'div', m.label);
      append(row, 'em', m.remainingPercent + '%');
      const bar = append(card, 'progress');
      bar.max = 100;
      bar.value = m.remainingPercent;
      bar.setAttribute('aria-label', m.label + 'の残量');
      if (m.resetsAt)
        append(card, 'span', time(m.resetsAt * 1000) + ' にリセット');
      if (oauth && m.label === '7日間' && m.resetsAt && observedAt) {
        const duration = 7 * 86400;
        const elapsed = Date.parse(observedAt) / 1000 - (m.resetsAt - duration);
        if (elapsed >= 60 && elapsed < duration) {
          const ratio = (100 - m.remainingPercent) * duration / elapsed;
          append(card, 'span', '週間消費予測 ' + ratio.toFixed(1) + '%（推定）');
        }
      }
    }
  }
  if (!cards.children.length)
    append(
      cards,
      'article',
      data.error ||
        (data.remote
          ? '同期データを待っています。'
          : data.services?.length
            ? '該当するアカウントはありません。'
            : '「＋ アカウント追加」から Claude または Codex を接続してください。'),
    );
}
async function load(force = false) {
  if (busy) return;
  busy = $('#refresh').disabled = true;
  try {
    const response = await fetch(
      '/api/usage',
      force && data && !data.remote
        ? { method: 'POST', headers: { 'X-LLMeter': 'refresh' } }
        : {},
    );
    if (!response.ok) throw Error();
    data = await response.json();
    render();
  } catch {
    $('#stamp').textContent = '通信エラー ・ 更新停止中';
  } finally {
    busy = $('#refresh').disabled = false;
  }
}
$('#refresh').onclick = () => load(true);
$('#oauth-toggle').onclick = async () => {
  if (!data || data.remote || oauthBusy) return;
  const enable = !data.oauthEnabled;
  if (enable && !window.confirm('本人用の既定Claude Code OAuthセッションで、非公開利用枠APIを5分以上の間隔で取得する実験です。認証情報はこのMacでのみ扱い、同期設定がある場合は数値だけを送ります。有効にしますか？')) return;
  oauthBusy = $('#oauth-toggle').disabled = true;
  try {
    const response = await fetch('/api/claude-oauth', {
      method: 'POST', headers: { 'X-LLMeter': enable ? 'enable' : 'disable' },
    });
    if (!response.ok) throw Error();
    await load();
  } catch {
    $('#stamp').textContent = 'OAuth設定を変更できませんでした。';
  } finally { oauthBusy = $('#oauth-toggle').disabled = false; }
};
$('select').onchange = () => data && render();
function openDialog(profile, provider = 'codex') {
  reconnect = profile !== undefined;
  dialogRun++;
  form.reset();
  form.elements.provider.value = provider;
  form.elements.profile.value = profile ?? '';
  form.elements.provider.disabled = form.elements.profile.readOnly = reconnect;
  $('#dialog-title').textContent = reconnect ? names[provider] + ' に再接続' : 'アカウントを接続';
  $('#dialog-help').textContent = reconnect
    ? provider === 'claude'
      ? '同じ専用プロフィールを使います。通常の Claude Code 設定は変更しません。認証画面でログイン先の Claude アカウントを確認してください。'
      : '同じ専用プロフィールを使います。通常の Codex 設定は変更しません。認証画面で今回接続する ChatGPT アカウントを確認してください。'
    : '半角英数字、ハイフン、下線で指定。同じ名前で再接続できます。';
  $('#start').textContent = '接続手順を表示';
  $('#start').disabled = false;
  steps.replaceChildren();
  dialog.showModal();
}
$('#add').onclick = () => openDialog();
dialog.addEventListener('close', () => { dialogRun++; });
$('#close').onclick = () => {
  dialog.close();
  load(true);
};
form.oninput = () => { dialogRun++; steps.replaceChildren(); $('#start').disabled = false; };
async function watchLogin(profile, run) {
  while (dialog.open && run === dialogRun) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (!dialog.open || run !== dialogRun) return;
    try {
      const response = await fetch('/api/connect/status', { headers: { 'X-LLMeter': 'status', profile } });
      if (!response.ok) throw Error();
      const { status } = await response.json();
      if (!dialog.open || run !== dialogRun) return;
      if (status === 'pending') continue;
      steps.textContent = status === 'success'
        ? 'ログインが完了しました。利用枠を再取得します。画面を閉じて確認してください。'
        : status === 'timeout'
          ? '3分以内に認証が完了しませんでした。接続手順をもう一度開いてください。'
          : 'ログインが完了しませんでした。認証画面と Codex の状態を確認し、再試行してください。';
      $('#start').disabled = status === 'success';
      load();
      return;
    } catch {
      if (!dialog.open || run !== dialogRun) return;
      steps.textContent = '接続状態を確認できません。画面を閉じて更新し、必要に応じて再試行してください。';
      $('#start').disabled = false;
      return;
    }
  }
}
function showClaudeSteps(command, profile, run) {
  append(steps, 'p', 'この Mac のターミナルで以下を実行し、Claude Code のログイン案内に従ってください。起動後は /login で再認証できます。認証画面で接続先の Claude アカウントを確認してください。');
  const box = append(steps, 'textarea', command);
  box.readOnly = true;
  box.onclick = () => box.select();
  append(steps, 'p', '公式認証が完了したら下のボタンで状態を確認します。失敗・期限切れの場合は Claude の画面に従い /login をやり直してください。');
  const check = append(steps, 'button', 'ログイン状態を確認');
  check.type = 'button';
  const result = append(steps, 'p', '');
  result.setAttribute('role', 'status');
  check.onclick = async () => {
    check.disabled = true;
    result.textContent = '確認中…';
    try {
      const response = await fetch('/api/connect/status', { headers: { 'X-LLMeter': 'status', provider: 'claude', profile } });
      if (!response.ok) throw Error();
      const { status } = await response.json();
      if (!dialog.open || run !== dialogRun) return;
      result.textContent = status === 'connected'
        ? 'ログインを確認しました。以後も上のコマンドで起動し、Claude Code が応答すると新しい利用枠が反映されます。'
        : status === 'required'
          ? '未認証です。ターミナルで /login を再実行してから確認してください。'
          : '認証状態を確認できません。Claude Code の /status と通信状態を確認し、必要なら /login を再実行してください。';
      load();
    } catch {
      result.textContent = '確認できません。Claude Code の状態を確認して再試行してください。';
    } finally { check.disabled = false; }
  };
}
form.onsubmit = async (event) => {
  event.preventDefault();
  const run = ++dialogRun;
  const provider = form.elements.provider.value, profile = form.elements.profile.value;
  let watching = false;
  $('#start').disabled = true;
  steps.textContent = '準備中…';
  try {
    const response = await fetch('/api/connect', {
      method: 'POST',
      headers: {
        'X-LLMeter': reconnect ? 'reconnect' : 'connect',
        provider, profile,
      },
    });
    if (!response.ok) throw Error();
    const { url, command } = await response.json();
    if (!dialog.open || run !== dialogRun) return;
    steps.replaceChildren();
    if (url) {
      const link = append(steps, 'a', 'ChatGPT でログイン ↗');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      append(steps, 'p', '接続する ChatGPT アカウントを確認し、3分以内にログインしてください。完了をこの画面で確認できます。');
      watching = true;
      watchLogin(profile, run);
    } else {
      showClaudeSteps(command, profile, run);
    }
  } catch {
    if (dialog.open && run === dialogRun)
      steps.textContent = provider === 'claude'
        ? '接続手順を表示できません。Claude Code のインストールとプロフィールを確認してください。'
        : '接続できません。Codex のインストールと進行中のログインを確認してください。ログイン中の場合は最大3分待って再試行してください。';
  } finally {
    if (!watching && run === dialogRun) $('#start').disabled = false;
  }
};
load();
setInterval(() => load(), 30000);
