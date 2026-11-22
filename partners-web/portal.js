const $ = selector => document.querySelector(selector);
const content = $('#content');
const status = $('#feedback');
const session = $('#session');
const query = new URLSearchParams(location.search);
const referral = query.get('ref') ?? '';
const sponsor = query.get('team') ?? '';
const names = { pending: '待审核', active: '已启用', suspended: '已暂停', rejected: '申请未通过' };
const messages = {
  invalid_partner_code: '推广码无效或已停用。',
  invalid_partner_sponsor: '该推广码无法作为上级代理使用。',
  partner_referral_already_bound: '该钱包已确认过推广关系。',
  partner_referral_ineligible: '请在该钱包提交第一笔事件合约前确认推广关系。',
  event_cash_wrong_network: '请用与代理计划一致的网络验证钱包。',
  wallet_session_required: '钱包会话已过期，请重新连接。',
  event_wallet_changed: '钱包会话已变化，请重新连接。',
  partners_unavailable: '当前环境尚未开通代理中心。',
};
const levels = ['直属代理', '二级上级', '三级上级'];
const time = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', dateStyle:'short', timeStyle:'short'});
let config;
let identity;
let data;
let busy = false;

function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function link(text, href, className = '') {
  const node = el('a', className, text);
  node.href = href;
  return node;
}

function button(text, action, className = '') {
  const node = el('button', className, text);
  node.type = 'button';
  node.disabled = busy;
  node.addEventListener('click', action);
  return node;
}

function notify(message, error = false) {
  status.hidden = !message;
  status.textContent = message;
  status.classList.toggle('error', error);
}

async function request(path, body, owner) {
  const headers = {};
  if (owner) headers['X-Sprout-Wallet'] = owner;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', headers, credentials: 'same-origin', cache: 'no-store',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return undefined;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(messages[result.error] ?? '请求未完成，请稍后重试。');
    error.status = response.status;
    throw error;
  }
  return result;
}

function route(suffix = '') {
  return '/partner-api/' + config.namespace + '/partners' + suffix;
}

async function readAccount() {
  try {
    identity = await request('/partner-api/session');
  } catch (error) {
    if (error.status !== 401) throw error;
    identity = undefined;
  }
  if (identity && (!config.network || config.network === identity.mode)) {
    data = await request(route(), undefined, identity.address);
  } else {
    data = undefined;
  }
}

const networkIds = {mainnet: 42161, testnet: 421614};
function challengeMatches(message, owner, chain) {
  if (typeof message !== 'string') return false;
  const lines = message.split('\n');
  return lines[0] === location.host + ' wants you to sign in with your Ethereum account:'
    && lines[1]?.toLowerCase() === owner
    && lines.includes('URI: ' + location.origin)
    && lines.includes('Version: 1') && lines.includes('Chain ID: ' + chain)
    && lines.some(line => /^Nonce: [a-zA-Z0-9]{8,}$/.test(line))
    && lines.some(line => line.startsWith('Expiration Time: ') && Date.parse(line.slice(17)) > Date.now());
}

async function connect() {
  const provider = window.ethereum;
  if (!provider?.request) throw new Error('请用支持钱包扩展或内置钱包的浏览器打开代理中心。');
  const [address] = await provider.request({method:'eth_requestAccounts'});
  if (typeof address !== 'string' || !/^0x[0-9a-f]{40}$/i.test(address)) throw new Error('钱包未返回有效地址。');
  const owner = address.toLowerCase();
  const initialChain = Number(await provider.request({method:'eth_chainId'}));
  const mode = config.network ?? (initialChain === networkIds.testnet ? 'testnet' : 'mainnet');
  const chain = networkIds[mode];
  if (initialChain !== chain) {
    await provider.request({method:'wallet_switchEthereumChain',params:[{chainId:'0x'+chain.toString(16)}]});
  }
  async function verifyWallet() {
    const [current] = await provider.request({method:'eth_accounts'});
    const activeChain = Number(await provider.request({method:'eth_chainId'}));
    if (current?.toLowerCase() !== owner || activeChain !== chain) throw new Error('检测到钱包或网络切换，请重新连接。');
  }
  await verifyWallet();
  const {message} = await request('/partner-api/session/challenge', {address: owner, mode});
  if (!challengeMatches(message, owner, chain)) throw new Error('签名请求与当前站点或网络不一致。');
  const bytes = new TextEncoder().encode(message);
  const encoded = '0x' + Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('');
  const signature = await provider.request({method:'personal_sign',params:[encoded, owner]});
  await verifyWallet();
  await request('/partner-api/session/verify', {message, signature});
  await readAccount();
}

async function run(action, successfulMessage = '') {
  if (busy) return;
  busy = true;
  document.querySelectorAll('button').forEach(item => { item.disabled = true; });
  notify('');
  try {
    await action();
    if (successfulMessage) notify(successfulMessage);
  } catch (error) {
    if (error.status === 401) { identity = undefined; data = undefined; }
    notify(error.message || '操作未完成，请重试。', true);
  } finally {
    busy = false;
    render();
  }
}

function panel(title, description) {
  const result = el('section','panel');
  result.append(el('h2','',title));
  if (description) result.append(el('p','',description));
  return result;
}

function showTiers(rates = [60,30,10]) {
  const unit = config?.namespace === 'events' ? '模拟' : '实盘';
  const root = panel('佣金规则','符合资格的短周期'+unit+'订单结算为赢单时，以该笔基础盈利计提。');
  const listing = el('div','tiers');
  rates.forEach((rate, i) => {
    const item = el('div','tier');
    item.append(el('span','',levels[i]),el('strong','',(rate/100).toFixed(2)+'%'));
    listing.append(item);
  });
  root.append(listing, el('p','','按北京时间零点关账后入资金账户。剩余额度不足时，各级按比例使用可用额度。'));
  return root;
}

function showForm(title, description, fieldLabel, initial, action, label) {
  const root = panel(title,description);
  const form = el('form');
  const field = el('label','',fieldLabel);
  const input = el('input');
  input.value = initial;
  input.maxLength = 10;
  input.spellcheck = false;
  input.autocomplete = 'off';
  const submit = el('button','primary',label);
  submit.type = 'submit';
  field.append(input);
  form.append(field,submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const code = input.value.trim().toUpperCase();
    void run(async () => {
      await request(route(action), action === '/bind' ? {code} : {sponsor:code}, identity.address);
      await readAccount();
    }, action === '/bind' ? '推广关系已确认。' : '代理申请已提交。');
  });
  root.append(form);
  return root;
}

function metric(label, value, unit) {
  const wrapper = el('dl','panel metric');
  const term = el('dd','',String(value));
  if (unit) term.append(el('small','',unit));
  wrapper.append(el('dt','',label), term);
  return wrapper;
}

function inviteLink(title, key, code) {
  const item = el('div','link-item');
  const url = new URL('/', location.origin);
  url.searchParams.set(key, code);
  const input = el('input','link-value');
  input.value = url.href;
  input.readOnly = true;
  input.setAttribute('aria-label',title);
  item.append(el('h3','',title),input,button('复制链接', async () => {
    try {
      await navigator.clipboard.writeText(url.href);
      notify('链接已复制。');
    } catch {
      input.focus(); input.select();
      notify('请复制已选中的链接。');
    }
  }));
  return item;
}

function showDashboard() {
  const m = el('div','metrics');
  const unit = config.namespace === 'events' ? '模拟 USDC' : config.network === 'testnet' ? '测试 USDC' : 'USDC';
  m.append(metric('待入账佣金',data.pending,unit),metric('累计入账佣金',data.credited,unit),
    metric('直属用户',data.directCustomers),metric('直属代理',data.directPartners));
  content.append(m);
  if (data.partner.code) {
    const share = panel('推广链接','用户需在首次下单前确认推广关系。新代理提交申请后由平台审核。');
    const group = el('div','links');
    group.append(inviteLink('推广用户', 'ref', data.partner.code));
    if (data.partner.depth < 3) group.append(inviteLink('邀请下级代理', 'team', data.partner.code));
    share.append(group);
    content.append(share);
  }
  if (data.team?.length) {
    const team = panel('团队分布','只显示启用的分支及归因期内的用户数量。');
    const group = el('div','tiers');
    for (const level of data.team) {
      const item = el('div','tier');
      item.append(el('span','',['直属用户','下一级团队','下两级团队'][level.level-1]),
        el('strong','',level.customers+' 位用户'));
      if (level.level > 1) item.append(el('span','',level.partners+' 位代理'));
      group.append(item);
    }
    team.append(group);
    content.append(team);
  }
  const history = panel('佣金明细');
  if (!data.entries.length) {
    history.append(el('p','','暂无已计提佣金。'));
  } else {
    const scroller = el('div','table-scroll');
    const table = el('table');
    const header = table.createTHead().insertRow();
    for (const heading of ['订单编号','来源','佣金','计提时间（北京时间）','状态']) header.append(el('th','',heading));
    const body = table.createTBody();
    for (const record of data.entries) {
      const row = body.insertRow();
      for (const entry of [record.orderId, levels[record.level-1], record.amount + ' ' + unit,
        time.format(new Date(record.earnedAt)),record.state === 'credited' ? '已入账' : '待入账']) row.append(el('td','',entry));
    }
    scroller.append(table); history.append(scroller);
  }
  content.append(history, showTiers(data.ratesBps));
}

function render() {
  $('#main').setAttribute('aria-busy','false');
  content.replaceChildren();
  session.replaceChildren();
  if (!config) {
    const offline = panel('代理中心暂不可用','请稍后重新读取服务状态。');
    offline.append(button('重试',() => void run(start)));
    content.append(offline);
    return;
  }
  const env = $('#environment');
  env.textContent = config.namespace === 'events' ? '模拟环境' : config.network === 'testnet' ? '测试网' : '主网';
  env.hidden = false;
  if (identity) {
    const label = el('span','address',identity.address.slice(0,6)+'…'+identity.address.slice(-4));
    label.title = identity.address;
    session.append(label,button('退出',() => void run(async () => {
      await request('/partner-api/session/logout',{});
      identity = undefined; data = undefined;
    })));
  } else {
    session.append(button('连接钱包',() => void run(connect),'primary'));
  }
  if (!data) {
    const entry = panel(referral ? '确认推广邀请' : sponsor ? '加入代理团队' : '连接钱包进入代理中心',
      '钱包签名用于验证身份。');
    entry.classList.add('welcome');
    entry.append(button(identity ? '切换网络并验证' : '连接钱包',() => void run(connect),'primary'));
    content.append(entry,showTiers());
    return;
  }
  if (referral && !data.partner) {
    if (data.referral) {
      const entry = panel('推广关系已确认','你可以使用已验证的钱包进入事件合约。');
      entry.classList.add('welcome');
      entry.append(link('进入事件合约',config.tradeUrl,'button primary'));
      content.append(entry);
    } else {
      content.append(showForm('确认推广邀请','推广关系确认一次，请在首次提交事件订单前完成。','推广码',referral,'/bind','确认推广关系'));
    }
    return;
  }
  if (!data.partner) {
    content.append(showForm('申请成为代理','申请通过后可生成推广链接。','上级代理码（选填）',sponsor,'/apply','提交申请'),showTiers(data.ratesBps));
    return;
  }
  const heading = panel('代理状态','团队第 '+data.partner.depth+' 层');
  heading.classList.add('panel-top');
  heading.append(el('span','status',names[data.partner.status] ?? data.partner.status));
  content.append(heading);
  if (data.partner.status === 'active' && !data.programEnabled) {
    content.append(panel('佣金计划暂未开放','推广链接可用于绑定用户。新佣金从计划启用后开始计提。'));
  }
  if (['active','suspended'].includes(data.partner.status)) showDashboard();
  else content.append(showTiers(data.ratesBps));
}

async function start() {
  config = await request('/partner-api/config');
  await readAccount();
}

void run(start);
