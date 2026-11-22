const content = document.querySelector('#content');
const feedback = document.querySelector('#feedback');
const session = document.querySelector('#session');
const environment = document.querySelector('#environment');
const base = '/partner-api/manage';
const modes = { events: '模拟 USDC', 'real-events': '实盘 USDC' };
const roles = { operator: '只读运营', approver: '审批员', superadmin: '超级管理员' };
const statuses = { pending: '待审核', active: '已启用', suspended: '已暂停', rejected: '未通过' };
const reviews = {
  pending: [['approve', '通过'], ['reject', '拒绝']],
  active: [['suspend', '暂停']],
  suspended: [['restore', '恢复']],
};
const errors = {
  invalid_credentials: '用户名、密码或动态验证码有误，或账号未获运营权限。',
  partner_staff_required: '此账号尚未获渠道运营权限。',
  too_many_attempts: '尝试次数过多，请稍后再试。',
  csrf_check_failed: '登录状态已变化，请刷新后重试。',
  partner_approval_required: '此操作需要渠道审批权限。',
  partner_state_changed: '申请状态已经变化，或上级代理尚未启用。请刷新后重试。',
  partner_policy_changed: '已有其他人修改规则。请刷新后重新提交。',
  partner_budget_unfunded: '推广预算已用完或尚未注资，无法启用计佣。',
  invalid_partner_policy: '每日总限额最多 200，单钱包限额最多 5，且不能高于每日总限额。',
  invalid_partner_funding: '请输入有效的模拟预算金额。',
};
const date = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short'});
const amountPattern = '[0-9]+([.][0-9]{1,6})?';
let staff;
let mode;
let state;
let cursors = [''];
let busy = false;
let funding;
let policyDraft;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, action, primary = false) {
  const node = el('button', primary ? 'primary' : '', label);
  node.type = action ? 'button' : 'submit';
  node.disabled = busy;
  if (action) node.addEventListener('click', action);
  return node;
}

function field(form, title, options) {
  const label = el('label', '', title);
  const input = el('input');
  Object.assign(input, options);
  label.append(input);
  form.append(label);
  return input;
}

function panel(title, detail) {
  const section = el('section', 'panel');
  section.append(el('h2', '', title));
  if (detail) section.append(el('p', '', detail));
  return section;
}

function notify(message, isError = false) {
  feedback.hidden = !message;
  feedback.textContent = message;
  feedback.classList.toggle('error', isError);
}

async function api(suffix, body) {
  const headers = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    if (staff) headers['X-CSRF-Token'] = staff.csrfToken;
  }
  const response = await fetch(base + suffix, {
    method: body === undefined ? 'GET' : 'POST', headers, cache: 'no-store',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return undefined;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(errors[result.error] ?? '请求未完成，请稍后重试。');
    error.status = response.status;
    throw error;
  }
  return result;
}

function endpoint() {
  return '/' + mode + '/partners';
}

async function loadPage(nextCursors = cursors, namespace = mode) {
  const cursor = nextCursors.at(-1);
  const next = await api('/' + namespace + '/partners' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
  state = next;
  mode = namespace;
  cursors = nextCursors;
  policyDraft = undefined;
}

async function loadSession() {
  staff = await api('/session');
  mode = staff.eventsCashNetwork ? 'real-events' : staff.eventsSimulation ? 'events' : undefined;
  if (mode) await loadPage([''], mode);
}

async function run(action, message = '') {
  if (busy) return;
  busy = true;
  notify('');
  document.querySelectorAll('button, select').forEach(node => { node.disabled = true; });
  try {
    await action();
    notify(message);
  } catch (error) {
    if (error.status === 401 && staff) {
      staff = state = funding = policyDraft = undefined;
      mode = undefined;
      notify('运营会话已过期，请重新登录。', true);
    } else {
      notify(error.message, true);
    }
  } finally {
    busy = false;
    render();
  }
}

function login() {
  const section = panel('运营登录', '使用有渠道权限的运营账号和动态验证码登录。');
  section.classList.add('login-panel');
  const form = el('form');
  const username = field(form, '用户名', {autocomplete: 'username', required: true});
  const password = field(form, '密码', {type: 'password', autocomplete: 'current-password', required: true});
  const code = field(form, '六位动态验证码', {
    type: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', required: true,
    pattern: '[0-9]{6}', maxLength: 6,
  });
  form.append(button('登录', null, true));
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      await api('/login', {username: username.value.trim(), password: password.value, code: code.value});
      await loadSession();
    });
  });
  section.append(form);
  return section;
}

function metrics() {
  const row = el('div', 'metrics');
  const items = [
    ['可用推广预算', state.budget], ['预留与待入账', state.locked],
    ['今日已占额度', state.dayCommitted], ['累计佣金支出', state.credited],
  ];
  for (const [label, amount] of items) {
    const card = el('dl', 'panel metric');
    const value = el('dd', '', amount);
    value.append(el('small', '', modes[mode]));
    card.append(el('dt', '', label), value);
    row.append(card);
  }
  return row;
}

function policy() {
  const current = state.policy;
  const section = panel('计佣设置', '有效归因的短周期赢单按基础盈利计佣。直属 0.60%，二级 0.30%，三级 0.10%。');
  const form = el('form', 'policy-form');
  const draft = policyDraft ?? current;
  const common = {inputMode: 'decimal', pattern: amountPattern, required: true, readOnly: staff.role === 'operator'};
  const daily = field(form, '每日总限额（USDC）', {...common, value: draft.dailyLimit});
  const customer = field(form, '单钱包每日限额（USDC）', {...common, value: draft.customerLimit});
  const toggle = el('label', 'toggle-field');
  const enabled = el('input');
  Object.assign(enabled, {type: 'checkbox', checked: draft.enabled, disabled: staff.role === 'operator'});
  toggle.append(enabled, el('span', '', '启用代理计佣'));
  form.append(toggle);
  if (staff.role !== 'operator') {
    form.append(button('保存设置', null, true));
    form.addEventListener('submit', event => {
      event.preventDefault();
      policyDraft = {revision: current.revision, enabled: enabled.checked, dailyLimit: daily.value, customerLimit: customer.value};
      run(async () => {
        await api(endpoint() + '/policy', policyDraft);
        await loadPage();
      }, '设置已保存。');
    });
  }
  section.append(form);
  return section;
}

function treasury() {
  const section = panel('推广预算', mode === 'events' ? '向模拟账本拨款，供预览与测试使用。' : '向专用推广地址拨款。到账后可在本页查看预算。');
  if (mode === 'real-events') {
    section.append(state.treasury ? el('code', 'treasury-address', state.treasury) : el('p', '', '推广地址待初始化。'));
    return section;
  }
  if (staff.role === 'operator') return section;
  const form = el('form');
  const amount = field(form, '拨款金额（模拟 USDC）', {inputMode: 'decimal', pattern: amountPattern, required: true, value: funding?.amount ?? ''});
  form.append(button('拨款'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (funding?.amount !== amount.value) funding = {amount: amount.value, key: crypto.randomUUID()};
    run(async () => {
      await api(endpoint() + '/fund-demo', funding);
      funding = undefined;
      await loadPage();
    }, '模拟预算已拨入。');
  });
  section.append(form);
  return section;
}

function applications() {
  const section = panel('代理申请和名单');
  const heading = el('div', 'panel-top');
  heading.append(section.firstElementChild, button('刷新', () => run(() => loadPage())));
  section.prepend(heading);
  if (!state.items.length) {
    section.append(el('p', '', '暂无代理申请。'));
    return section;
  }
  const scroll = el('div', 'table-scroll');
  const table = el('table');
  const head = el('thead');
  const headers = el('tr');
  for (const label of ['验证钱包', '层级', '上级编号', '状态', '提交时间', '操作']) headers.append(el('th', '', label));
  head.append(headers);
  const body = el('tbody');
  for (const item of state.items) {
    const row = el('tr');
    row.append(el('td', '', item.address), el('td', '', String(item.depth)), el('td', '', item.parentId ?? '—'));
    const status = el('td');
    status.append(el('span', 'status', statuses[item.status] ?? item.status));
    const actions = el('td', 'manager-actions');
    for (const [action, label] of staff.role === 'operator' ? [] : reviews[item.status] ?? []) {
      actions.append(button(label, () => {
        if ((action === 'suspend' || action === 'reject') && !window.confirm('确定' + label + '该代理？')) return;
        run(async () => {
          await api(endpoint() + '/' + encodeURIComponent(item.id) + '/review', {action});
          await loadPage();
        }, '申请状态已更新。');
      }, action === 'approve'));
    }
    if (!actions.childElementCount) actions.textContent = '—';
    row.append(status, el('td', '', date.format(new Date(item.createdAt))), actions);
    body.append(row);
  }
  table.append(head, body);
  scroll.append(table);
  section.append(scroll);
  if (cursors.length > 1 || state.nextCursor) {
    const pager = el('div', 'manager-actions pagination');
    if (cursors.length > 1) pager.append(button('上一页', () => run(() => loadPage(cursors.slice(0, -1)))));
    if (state.nextCursor) pager.append(button('下一页', () => run(() => loadPage([...cursors, state.nextCursor]))));
    section.append(pager);
  }
  return section;
}

function render() {
  document.querySelector('#main').setAttribute('aria-busy', 'false');
  session.replaceChildren();
  environment.replaceChildren();
  if (!staff) {
    content.replaceChildren(login());
    return;
  }
  session.append(el('span', 'address', (staff.name || staff.subject) + ' · ' + roles[staff.role]), button('退出', () => run(async () => {
    await api('/logout', {});
    staff = state = mode = funding = policyDraft = undefined;
  })));
  if (staff.eventsCashNetwork && staff.eventsSimulation) {
    const select = el('select', 'manager-select');
    select.setAttribute('aria-label', '账本环境');
    for (const [value, label] of Object.entries(modes)) {
      const option = el('option', '', label);
      option.value = value;
      select.append(option);
    }
    select.value = mode;
    select.addEventListener('change', () => run(() => loadPage([''], select.value)));
    environment.append(select);
  } else if (mode) {
    environment.append(el('span', 'environment', modes[mode]));
  }
  if (!state) {
    const section = mode ? panel('暂时无法加载数据') : panel('当前环境未开通代理计划');
    if (mode) section.append(button('重试', () => run(() => loadPage(['']))));
    content.replaceChildren(section);
    return;
  }
  const settings = el('div', 'manager-grid');
  settings.append(policy(), treasury());
  content.replaceChildren(metrics(), settings, applications());
}

try {
  await loadSession();
} catch (error) {
  if (error.status !== 401) notify(error.message, true);
}
render();
