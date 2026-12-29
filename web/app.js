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
  busy = false;
function render() {
  const cards = $('#cards');
  cards.replaceChildren();
  $('#mode').textContent = data.remote ? '同期ビュー' : 'この Mac';
  $('#add').hidden = data.remote;
  $('#stamp').textContent = data.updatedAt
    ? time(data.updatedAt) +
      ' 更新' +
      (data.sync === 'error' ? ' ・同期失敗' : data.sync ? ' ・同期済み' : '')
    : '';
  for (const service of data.services ?? []) {
    const { id, name, metrics, observedAt } = service;
    if ($('select').value && $('select').value !== names[id]) continue;
    const card = append(cards, 'article');
    card.className = id;
    append(card, 'strong', names[id]);
    append(card, 'h2', name);
    if (observedAt) append(card, 'span', '観測 ' + time(observedAt));
    const active = metrics.filter(
      (m) => !m.resetsAt || m.resetsAt > Date.now() / 1000,
    );
    if (!active.length)
      append(
        card,
        'p',
        id === 'claude'
          ? 'Claude Code の利用枠通知を待っています。'
          : '利用枠を取得できません。ログインを確認してください。',
      );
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
$('select').onchange = () => data && render();
$('#add').onclick = () => {
  steps.replaceChildren();
  dialog.showModal();
};
$('#close').onclick = () => {
  dialog.close();
  load(true);
};
form.oninput = () => steps.replaceChildren();
form.onsubmit = async (event) => {
  event.preventDefault();
  $('#start').disabled = true;
  steps.textContent = '準備中…';
  try {
    const response = await fetch('/api/connect', {
      method: 'POST',
      headers: {
        'X-LLMeter': 'connect',
        ...Object.fromEntries(new FormData(form)),
      },
    });
    if (!response.ok) throw Error();
    const { url, command } = await response.json();
    steps.replaceChildren();
    if (url) {
      const link = append(steps, 'a', 'ChatGPT でログイン ↗');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      append(steps, 'p', '3分以内にログインし、この画面を閉じてください。');
    } else {
      append(
        steps,
        'p',
        'この Mac のターミナルで以下を実行し、Claude Code で /login してください。以後もこのコマンドで起動すると応答後に残量が反映されます。',
      );
      const box = append(steps, 'textarea', command);
      box.readOnly = true;
      box.onclick = () => box.select();
    }
  } catch {
    steps.textContent =
      '接続できません。Codex のインストールと進行中のログインを確認してください。';
  } finally {
    $('#start').disabled = false;
  }
};
load();
setInterval(() => load(), 30000);
