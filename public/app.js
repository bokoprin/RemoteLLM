import { lexer } from '/marked.js';

const $ = id => document.getElementById(id);
const states = {
  idle: '未実行', queued: '待機', running: '実行中', waiting: '入力待ち', stopping: '停止処理中',
  complete: '完了', stopped: '停止済み', failed: '失敗', interrupted: '中断 / 不明',
};
const powerStates = {
  unknown: '未確認', accepted: '要求を受付', wol_sent: 'WoL 送信済み', boot_wait: '起動待ち',
  unreachable: '到達を確認できません', preparing: '推論サービス準備中', ready: '推論可能',
  auth_failed: '認証失敗', model_missing: '指定モデルなし', inference_failed: '推論失敗',
  timeout: 'タイムアウト', failed: '失敗', interrupted: '中断',
};
const timing = { start: 'すぐに開始または空き枠を待機', steer: '現在のツール処理後、次のモデル呼び出し前', follow_up: '現在の指示が終わった後' };
const deliveries = { queued: '受付・待機中', sending: '送信中', accepted: '受付済み', handled: 'Pi の入力処理で受付済み',
  failed: '送信失敗', unknown: '送信結果不明', cancelled: '取り消し', written: 'Pi の入力経路に書き込み済み', coalesced: '起動処理に合流' };
const busy = new Set(['queued', 'running', 'waiting', 'stopping']);
let home;
let selection;
let project;
let connected = false;
let latest = 0;
let earliest = 0;
let generation = 0;
let controller;
let lastDialog;
let stream;
let noticeTimer;
let pushInProgress = false;
let mutationInProgress = false;
const tools = new Map();

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function notice(text) {
  const element = $('alert');
  element.textContent = text;
  element.hidden = !text;
  clearTimeout(noticeTimer);
  if (text) noticeTimer = setTimeout(() => { element.hidden = true; }, 8500);
}

function connection(online, label) {
  connected = online;
  $('connection').classList.toggle('online', online);
  $('connection').textContent = label ?? (online ? '接続中' : 'ホストに接続できません');
  if (home?.role === 'wake') $('power-start').disabled = !online || Boolean(home.power.active) || home.power.phase === 'ready';
  controls();
}

async function api(route, data, signal) {
  const deadline = new AbortController();
  const abort = () => deadline.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 17_000);
  let response;
  let result;
  try {
    response = await fetch(route, {
      method: data === undefined ? 'GET' : 'POST',
      headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      cache: 'no-store', signal: deadline.signal,
    });
    result = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('ホストとの通信が途切れました。', { cause: error });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

async function mutate(path, data) {
  const request = crypto.randomUUID();
  localStorage.setItem('last-request', request);
  $('check-request').hidden = false;
  try {
    const result = await api(path, { ...data, request });
    if (result.duplicate) notice('同じ要求はすでに受け付けられています。');
    return result;
  } catch (error) {
    if (!error.status) {
      connection(false);
      throw new Error('送信結果を確認できません。端末設定で最後の送信結果を確認できます。');
    }
    throw error;
  }
}

function signedOut() {
  generation++;
  controller?.abort();
  selection = null;
  home = null;
  project = null;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('workspace').hidden = true;
  $('power').hidden = true;
  $('settings-open').hidden = true;
  $('power-link').hidden = true;
  $('dev-link').hidden = true;
  $('entries').replaceChildren();
  $('instruction').value = '';
  $('welcome-instruction').value = '';
  $('dialog-panel').replaceChildren();
  $('review-files').replaceChildren();
  $('session-list').replaceChildren();
  $('login').hidden = false;
  connection(true, '端末登録が必要');
}

function setLink(id, url) {
  $(id).hidden = !url;
  if (url) $(id).href = url;
}

async function refresh() {
  try {
    home = await api('/api/home');
    connection(true, '接続中');
    $('login').hidden = true;
    $('settings-open').hidden = false;
    setLink('power-link', home.wakeOrigin);
    setLink('dev-link', home.devOrigin);
    $('workspace').hidden = home.role !== 'dev';
    $('power').hidden = home.role !== 'wake';
    $('device').textContent = home.device + ' • ' + home.host;
    if (home.role === 'wake') {
      const power = home.power;
      $('power-status').textContent = powerStates[power.phase] ?? power.phase;
      $('power-status').dataset.state = ['failed', 'auth_failed', 'timeout', 'inference_failed', 'model_missing'].includes(power.phase) ? 'failed' : power.phase;
      $('power-detail').textContent = power.detail;
      $('power-model').textContent = power.model ?? '未確認';
      $('power-time').textContent = power.time ? new Date(power.time).toLocaleString() : '未確認';
      $('power-start').disabled = Boolean(power.active) || power.phase === 'ready';
    } else {
      $('manage-open').hidden = !home.manage;
      if (!home.projects.some(item => item.id === project)) project = home.projects[0]?.id ?? null;
      const previous = $('project').value;
      const signature = home.projects.map(item => item.id + item.name).join('|');
      if ($('project').dataset.signature !== signature) {
        $('project').replaceChildren(...home.projects.map(item => new Option(item.name, item.id)));
        $('project').dataset.signature = signature;
        $('project').value = previous;
      }
      $('project').value = project ?? '';
      const activeProject = home.projects.find(item => item.id === project);
      $('project-path').textContent = activeProject?.path ?? '登録済みフォルダがありません。';
      $('welcome-project').textContent = activeProject ? `${activeProject.name} · ${activeProject.path}` : 'プロジェクト未登録';
      $('welcome-subtitle').textContent = activeProject
        ? '下の入力欄からそのまま指示を送ると、新しいスレッドで作業を開始します。'
        : home.manage
          ? 'まず作業対象のプロジェクトフォルダを登録または新規作成してください。'
          : 'PC のローカル画面からプロジェクトを登録してください。';
      $('welcome-manage').hidden = Boolean(activeProject) || !home.manage;
      $('welcome-compose').hidden = !activeProject || !home.control;
      renderSessions();
      const requested = new URL(location.href).searchParams.get('session');
      if (!selection && requested) {
        const session = home.sessions.find(item => item.id === requested);
        if (session) void selectSession(session);
        else notice('このセッションを開く権限がありません。');
      } else if (selection) {
        const session = home.sessions.find(item => item.id === selection.id);
        if (!session) closeSession();
        else if (session.updated >= selection.updated) renderStatus(session);
      }
    }
    renderPush();
  } catch (error) {
    if (error.status === 401) signedOut();
    else connection(false, error.status ? error.message : undefined);
  }
}

function renderSessions() {
  $('create-open').disabled = !home?.control || !project;
  const list = (home?.sessions ?? []).filter(item => item.project === project && (!item.archived || $('show-archived').checked));
  const key = JSON.stringify(list.map(item => [item.id, item.title, item.state, item.id === selection?.id]));
  if ($('session-list').dataset.signature === key) return;
  $('session-list').dataset.signature = key;
  $('session-list').replaceChildren(...list.map(item => {
    const button = node('button', undefined, 'session-item');
    button.setAttribute('aria-current', String(item.id === selection?.id));
    button.append(node('span', item.title), node('small', states[item.state] ?? item.state));
    button.addEventListener('click', () => { void selectSession(item); });
    return button;
  }));
}

function setSessionLocation(id) {
  const url = new URL(location.href);
  if (id) url.searchParams.set('session', id);
  else url.searchParams.delete('session');
  history.replaceState(null, '', url);
}

function closeSession() {
  controller?.abort();
  generation++;
  selection = null;
  $('workspace').classList.remove('has-session');
  $('welcome').hidden = false;
  $('session-view').hidden = true;
  $('instruction').value = '';
  setSessionLocation(null);
  renderSessions();
}

async function selectSession(session) {
  controller?.abort();
  generation++;
  const version = generation;
  controller = new AbortController();
  const signal = controller.signal;
  project = session.project;
  $('project').value = project;
  if (session.archived) $('show-archived').checked = true;
  $('entries').replaceChildren();
  $('instruction').value = '';
  $('welcome-instruction').value = '';
  $('older').hidden = true;
  latest = earliest = 0;
  stream = null;
  tools.clear();
  $('workspace').classList.add('has-session');
  $('welcome').hidden = true;
  $('session-view').hidden = false;
  showTab(false);
  renderStatus(session);
  setSessionLocation(session.id);
  renderSessions();
  let initial = true;
  while (!signal.aborted) {
    try {
      const suffix = initial ? '' : `?after=${latest}&wait`;
      const result = await api('/api/session/' + session.id + '/history' + suffix, undefined, signal);
      if (version !== generation) return;
      connection(true);
      if (result.session.updated >= selection.updated) renderStatus(result.session);
      const panel = $('history');
      const follow = initial || panel.scrollHeight - panel.scrollTop - panel.clientHeight < 100;
      for (const event of result.events) renderEvent(event);
      if (result.events.length) {
        earliest ||= result.events[0].seq;
        latest = result.events.at(-1).seq;
      }
      if (initial) $('older').hidden = !result.older;
      initial = false;
      if (follow) panel.scrollTop = panel.scrollHeight;
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401) { signedOut(); return; }
      if (error.status === 404) { closeSession(); notice(error.message); return; }
      if (!error.status) connection(false);
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
}

function renderStatus(session) {
  selection = session;
  $('session-title').textContent = session.title;
  $('session-state').textContent = states[session.state] ?? session.state;
  $('session-state').dataset.state = session.state;
  $('session-context').textContent = session.path + ' • ' + session.model;
  const select = $('dispatch');
  const available = busy.has(session.state) ? (session.canQueue ? ['steer', 'follow_up'] : []) : ['start'];
  for (const option of select.options) option.disabled = !available.includes(option.value);
  if (!available.includes(select.value)) select.value = available[0] ?? 'start';
  $('dispatch-note').textContent = session.unresolved && !busy.has(session.state) ? '残存処理を確認するまで再開できません。' : timing[select.value];
  controls();
  renderDialog(session.pending);
}

function controls() {
  $('welcome-send').disabled = !connected || !home?.control || !project || mutationInProgress;
  if (!selection) return;
  const disabled = !connected || !home?.control || !selection;
  const option = $('dispatch').selectedOptions[0];
  $('send').disabled = disabled || mutationInProgress || selection.archived ||
    (selection.unresolved && !busy.has(selection.state)) || !option || option.disabled;
  $('dispatch').disabled = disabled;
  $('stop').hidden = !busy.has(selection.state) || !home?.control;
  $('stop').disabled = disabled || mutationInProgress || selection.state === 'stopping';
  $('metadata-open').disabled = disabled;
}

function markdown(text) {
  const target = node('div');
  const tags = { paragraph: 'p', strong: 'strong', em: 'em', del: 's', blockquote: 'blockquote', codespan: 'code', br: 'br', hr: 'hr' };
  function append(parent, tokens) {
    for (const token of tokens ?? []) {
      const tag = tags[token.type];
      if (tag) {
        const child = node(tag, token.tokens ? undefined : token.text);
        append(child, token.tokens);
        parent.append(child);
      } else if (token.type === 'heading') {
        const child = node('h' + Math.min(6, token.depth + 2));
        append(child, token.tokens);
        parent.append(child);
      } else if (token.type === 'code') {
        const pre = node('pre');
        pre.append(node('code', token.text));
        parent.append(pre, copyButton(token.text));
      } else if (token.type === 'list') {
        const list = node(token.ordered ? 'ol' : 'ul');
        if (token.ordered && Number.isInteger(token.start)) list.start = token.start;
        for (const item of token.items) {
          const line = node('li');
          append(line, item.tokens);
          list.append(line);
        }
        parent.append(list);
      } else if (token.type === 'table') {
        const frame = node('div', undefined, 'table-scroll');
        const table = node('table');
        const head = node('thead');
        const body = node('tbody');
        const addRow = (section, cells, cellTag) => {
          const row = node('tr');
          for (const cell of cells) {
            const column = node(cellTag);
            append(column, cell.tokens);
            row.append(column);
          }
          section.append(row);
        };
        addRow(head, token.header, 'th');
        for (const row of token.rows) addRow(body, row, 'td');
        table.append(head, body);
        frame.append(table);
        parent.append(frame);
      } else if (token.type === 'link') {
        const anchor = node('span');
        append(anchor, token.tokens);
        parent.append(anchor);
      } else if (token.tokens) append(parent, token.tokens);
      else if (token.type !== 'space') parent.append(document.createTextNode(token.text ?? token.raw ?? ''));
    }
  }
  try { append(target, lexer(text)); } catch { target.textContent = text; }
  return target;
}

function copyButton(text) {
  const copy = node('button', 'コピー', 'copy');
  copy.type = 'button';
  copy.onclick = () => navigator.clipboard.writeText(text).then(() => notice('コピーしました。'), () => notice('クリップボードを利用できません。'));
  return copy;
}

function bubble(title, text, user, parse) {
  const card = node('article', undefined, 'entry turn' + (user ? ' user' : ''));
  const main = parse ? markdown(text) : node('div', text, 'plain');
  card.append(node('header', title), main);
  if (text) card.append(copyButton(text));
  return { card, main };
}

function renderEvent(event, target = $('entries'), memory = tools) {
  const b = event.body;
  if (event.kind === 'stream') {
    if (!stream || stream.target !== target) {
      const item = bubble('Pi · 生成中', '', false, false);
      stream = { ...item, target, text: '' };
      target.append(item.card);
    }
    stream.text = (stream.text + b.text).slice(-96_000);
    stream.main.textContent = stream.text;
    return;
  }
  if (['assistant', 'stream_end'].includes(event.kind)) {
    if (stream?.target === target) { stream.card.remove(); stream = null; }
    if (event.kind === 'assistant') target.append(bubble('Pi', b.text, false, true).card);
    return;
  }
  if (event.kind === 'instruction') {
    target.append(bubble('あなた · ' + ({ start: '新しい実行', steer: '追加指示', follow_up: '次の指示' }[b.mode]), b.text, true, false).card);
    return;
  }
  if (event.kind === 'tool') {
    const tool = memory.get(b.call) ?? node('details', undefined, 'entry tool');
    if (!memory.has(b.call)) {
      tool.append(node('summary', b.tool), node('p'), node('pre'));
      tool.lastChild.hidden = true;
      target.append(tool);
      memory.set(b.call, tool);
    }
    const [title, facts, output] = tool.children;
    const phase = b.phase === 'unknown' ? '終了結果不明' : b.phase !== 'end' ? '実行中' : b.failed ? '失敗' : '完了';
    title.textContent = b.tool + ' · ' + phase;
    if (b.args && !tool.querySelector('pre.args')) {
      const args = node('pre', b.args, 'args');
      tool.append(args);
    }
    if (b.output !== undefined) {
      output.textContent = b.output;
      output.hidden = !b.output;
    }
    if (b.phase === 'end') facts.textContent = b.exitCode === null ? '' : '終了コード ' + b.exitCode;
    return;
  }
  if (event.kind === 'dialog_clear') return;
  const time = new Date(event.time).toLocaleTimeString();
  const description = {
    state: b.reason, model_error: b.text, notice: b.text, applied: 'Pi に指示が適用されました。',
    delivery: (deliveries[b.delivery] ?? powerStates[b.delivery] ?? b.delivery) + (b.detail ? ' — ' + b.detail : ''),
    dialog: '入力要求 · ' + (b.title || b.message || b.method),
  }[event.kind];
  if (description) target.append(node('p', time + '  ' + description, 'entry timeline' + (event.kind === 'model_error' ? ' error' : '')));
}

function renderDialog(dialog) {
  const panel = $('dialog-panel');
  const signature = (dialog?.id ?? '') + ':' + Boolean(home?.control);
  if (signature === lastDialog) return;
  lastDialog = signature;
  panel.replaceChildren();
  panel.hidden = !dialog;
  if (!dialog) return;
  panel.append(node('h2', dialog.title || 'Pi からの入力要求'));
  if (dialog.message) panel.append(node('p', dialog.message));
  if (dialog.deadline) panel.append(node('p', '回答期限 ' + new Date(dialog.deadline).toLocaleTimeString()));
  if (!home?.control) { panel.append(node('p', 'この端末は閲覧専用です。')); return; }
  const form = node('form');
  const respond = response => act(async () => {
    await mutate('/api/session/' + selection.id + '/answer', { dialog: dialog.id, ...response });
    await refresh();
  });
  if (dialog.method === 'confirm') {
    for (const [title, confirmed] of [['承認', true], ['拒否', false]]) {
      const button = node('button', title, confirmed ? 'primary' : undefined);
      button.type = 'button';
      button.onclick = () => { void respond({ confirmed }); };
      form.append(button);
    }
  } else {
    const field = node(dialog.method === 'select' ? 'select' : dialog.method === 'editor' ? 'textarea' : 'input');
    field.setAttribute('aria-label', 'Pi への回答');
    if (dialog.method === 'select') field.append(...dialog.options.map((value, index) => new Option(value, index)));
    else { field.placeholder = dialog.placeholder ?? ''; field.value = dialog.prefill ?? ''; field.maxLength = 16_000; }
    form.append(field, node('button', '回答', 'primary'));
    form.onsubmit = event => {
      event.preventDefault();
      void respond({ value: dialog.method === 'select' ? Number(field.value) : field.value });
    };
  }
  const cancel = node('button', '入力を取り消す');
  cancel.type = 'button';
  cancel.onclick = () => { void respond({ cancelled: true }); };
  form.append(cancel);
  panel.append(form);
}

function diffView(patch) {
  const pre = node('pre');
  for (const line of patch.split('\n')) {
    pre.append(node('span', line, line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : undefined), '\n');
  }
  return pre;
}

async function showReview() {
  if (!selection) return;
  const id = selection.id;
  $('review-refresh').disabled = true;
  $('review-status').textContent = '差分を読み込み中';
  $('review-files').replaceChildren();
  try {
    const report = await api('/api/session/' + id + '/review');
    if (id !== selection?.id) return;
    if (report.kind === 'none') { $('review-status').textContent = report.message; return; }
    $('review-status').textContent = (report.base === 'HEAD' ? 'HEAD と作業ツリー' : '初回コミット前のインデックスと作業ツリー') + ' · 作業前の変更も含みます。';
    const target = $('review-files');
    const list = node('ul');
    const status = { A: '新規', 'A?': '新規・未追跡', M: '変更', D: '削除', T: '種別変更', U: '競合' };
    for (const item of report.files) {
      const row = node('li', (status[item.status] ?? item.status) + '  ' + item.path);
      if (item.patch !== undefined) {
        const detail = node('details');
        detail.append(node('summary', '新規ファイルの差分'),
          item.patch === null ? node('p', 'この形式またはサイズのファイルはプレビューできません。') : diffView(item.patch));
        row.append(detail);
      }
      list.append(row);
    }
    if (report.files.length) target.append(list);
    else target.append(node('p', '変更ファイルはありません。'));
    if (report.truncated) target.append(node('p', 'ファイル一覧は表示上限に達しました。'));
    for (const [label, diff] of [['作業ツリー差分', report.diff], ['ステージ済み差分', report.staged]]) {
      if (diff === undefined || diff === '') continue;
      const detail = node('details');
      detail.open = true;
      detail.append(node('summary', label), diff === null ? node('p', '差分サイズが表示上限を超えています。') : diffView(diff));
      target.append(detail);
    }
  } catch (error) { if (id === selection?.id) $('review-status').textContent = error.message; }
  finally { $('review-refresh').disabled = false; }
}

function showTab(review) {
  $('chat-panel').hidden = review;
  $('review-panel').hidden = !review;
  $('chat-tab').setAttribute('aria-pressed', String(!review));
  $('review-tab').setAttribute('aria-pressed', String(review));
  if (review) void showReview();
}

function renderPush() {
  const state = home?.push;
  const available = Boolean(state && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window);
  for (const id of ['subscribe', 'unsubscribe', 'push-status']) $(id).hidden = home?.role === 'wake';
  $('subscribe').disabled = !available || pushInProgress || Notification.permission === 'denied';
  $('unsubscribe').disabled = !state?.subscribed || pushInProgress;
  $('push-status').textContent = available
    ? state.error ?? (state.subscribed ? 'バックグラウンド通知は有効です。' : '通知の許可状態 · ' + ({ default: '未選択', denied: '拒否', granted: '許可' }[Notification.permission]))
    : 'このブラウザまたは起動方法は Web Push に対応していません。';
}

async function pushSubscription(enable) {
  pushInProgress = true;
  try {
    if (enable) {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('通知が許可されていません。');
    }
    await navigator.serviceWorker.register('/sw.js');
    const worker = await navigator.serviceWorker.ready;
    const old = await worker.pushManager.getSubscription();
    if (enable) {
      const raw = atob(home.push.publicKey.replaceAll('-', '+').replaceAll('_', '/') + '=');
      const subscription = old ?? await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, char => char.charCodeAt(0)) });
      await api('/api/push', { subscription: subscription.toJSON() });
    } else {
      await api('/api/push', { subscription: null });
      await old?.unsubscribe();
    }
    await refresh();
  } finally { pushInProgress = false; renderPush(); }
}

async function act(action) {
  if (mutationInProgress) return;
  mutationInProgress = true;
  controls();
  try { await action(); } catch (error) { notice(error.message); }
  finally { mutationInProgress = false; controls(); }
}

$('pair-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    await api('/api/pair', { code: $('pair-code').value.trim() });
    $('pair-code').value = '';
    await refresh();
  });
};
$('project').onchange = () => { project = $('project').value; closeSession(); void refresh(); };
$('sessions-back').onclick = closeSession;
$('show-archived').onchange = renderSessions;
$('create-open').onclick = () => { $('new-title').value = ''; $('create-modal').showModal(); };
$('metadata-open').onclick = () => {
  $('edit-title').value = selection.title;
  $('archived').checked = selection.archived;
  $('session-ids').textContent = 'セッション ' + selection.id + (selection.piId ? ' • Pi ' + selection.piId : '');
  $('metadata-modal').showModal();
};
$('manage-open').onclick = () => { $('project-remove').disabled = !project; $('manage-modal').showModal(); };
$('welcome-manage').onclick = () => { $('project-remove').disabled = !project; $('manage-modal').showModal(); };
$('settings-open').onclick = () => {
  $('check-request').hidden = !localStorage.getItem('last-request');
  $('settings-modal').showModal();
};
document.querySelectorAll('[data-close]').forEach(button => { button.onclick = () => button.closest('dialog').close(); });
$('create-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    const result = await mutate('/api/session', { project, title: $('new-title').value });
    $('create-modal').close();
    await refresh();
    const session = home?.sessions.find(item => item.id === result.target);
    if (session) void selectSession(session);
  });
};
$('metadata-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    await mutate('/api/session/' + selection.id + '/metadata', { title: $('edit-title').value, archived: $('archived').checked });
    $('metadata-modal').close();
    await refresh();
  });
};
$('manage-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    const result = await mutate('/api/project/register', {
      path: $('folder-path').value,
      name: $('folder-name').value,
      create: $('folder-create').checked,
    });
    $('manage-modal').close();
    $('manage-form').reset();
    $('folder-create').checked = true;
    closeSession();
    project = result.target;
    await refresh();
    $('welcome-instruction').focus();
  });
};
$('project-remove').onclick = () => {
  if (!confirm('プロジェクトの登録を解除しますか？ 開発フォルダ内のファイルは保持されます。')) return;
  void act(async () => {
    await mutate('/api/project/remove', { project, confirm: true });
    $('manage-modal').close();
    closeSession();
    await refresh();
  });
};
function deriveTitle(text) {
  const first = text.trim().split(/\r?\n/)[0].trim();
  return first.length > 48 ? first.slice(0, 48) + '…' : first || '新しいスレッド';
}

$('welcome-compose').onsubmit = event => {
  event.preventDefault();
  const input = $('welcome-instruction');
  const text = input.value;
  if ($('welcome-send').disabled || !text.trim() || !project) return;
  void act(async () => {
    const created = await mutate('/api/session', { project, title: deriveTitle(text) });
    await mutate('/api/session/' + created.target + '/instruction', { text, mode: 'start', run: null });
    if (input.value === text) input.value = '';
    await refresh();
    const session = home?.sessions.find(item => item.id === created.target);
    if (session) void selectSession(session);
  });
};
$('welcome-instruction').onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('welcome-compose').requestSubmit();
  }
};
$('compose').onsubmit = event => {
  event.preventDefault();
  if ($('send').disabled || !$('instruction').value.trim()) return;
  void act(async () => {
    const input = $('instruction');
    const text = input.value;
    await mutate('/api/session/' + selection.id + '/instruction', { text, mode: $('dispatch').value, run: selection.run });
    if (input.value === text) input.value = '';
    await refresh();
  });
};
$('instruction').onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('compose').requestSubmit();
  }
};
$('dispatch').onchange = () => { $('dispatch-note').textContent = timing[$('dispatch').value]; };
$('stop').onclick = () => { void act(async () => {
  await mutate('/api/session/' + selection.id + '/stop', { run: selection.run });
  await refresh();
}); };
$('older').onclick = async () => {
  if (!earliest || !selection) return;
  $('older').disabled = true;
  const version = generation;
  try {
    const page = await api('/api/session/' + selection.id + '/history?before=' + earliest);
    if (version !== generation) return;
    const panel = $('history');
    const height = panel.scrollHeight;
    const fragment = document.createDocumentFragment();
    const saved = stream;
    stream = null;
    for (const event of page.events) renderEvent(event, fragment, new Map());
    stream = saved;
    $('entries').prepend(fragment);
    earliest = page.events[0]?.seq ?? earliest;
    $('older').hidden = !page.older;
    panel.scrollTop += panel.scrollHeight - height;
  } catch (error) { notice(error.message); }
  finally { $('older').disabled = false; }
};
$('chat-tab').onclick = () => showTab(false);
$('review-tab').onclick = () => showTab(true);
$('review-refresh').onclick = () => { void showReview(); };
$('subscribe').onclick = () => { void act(() => pushSubscription(true)); };
$('unsubscribe').onclick = () => { void act(() => pushSubscription(false)); };
$('check-request').onclick = () => { void act(async () => {
  const result = await api('/api/request/' + localStorage.getItem('last-request'));
  notice(deliveries[result.delivery] ?? powerStates[result.delivery] ?? result.delivery);
}); };
$('power-start').onclick = () => {
  if (!confirm('登録済みの GPU サーバーを起動しますか？')) return;
  void act(async () => {
    await mutate('/api/power/start', { confirm: true });
    await refresh();
  });
};
$('signout').onclick = () => {
  if (!confirm('この端末の登録を解除しますか？')) return;
  void act(async () => {
    await api('/api/signout', {});
    localStorage.removeItem('last-request');
    signedOut();
  });
};
function takeLauncherCode() {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return null;
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (!fragment.has('launcher')) return null;
  const code = fragment.get('launcher');
  const clean = new URL(location.href);
  clean.hash = '';
  history.replaceState(null, '', clean);
  return /^[\w-]{43}$/.test(code) ? code : null;
}

void (async () => {
  const launchCode = takeLauncherCode();
  await refresh();
  if (launchCode && connected && !home?.manage) {
    try {
      await api('/api/pair', { code: launchCode });
      await refresh();
    } catch (error) { notice(error.message + ' RemoteLLM.exe から開き直してください。'); }
  }
  window.addEventListener('online', () => { void refresh(); });
  window.addEventListener('offline', () => connection(false));
  window.addEventListener('focus', () => { void refresh(); });
  while (true) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    await refresh();
  }
})();
