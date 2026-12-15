'use strict';
// Проверяем создание каталога, CRUD профилей и сохранение рабочего config при редактировании.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const project = path.join(__dirname, '..');
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'profiles-test-'));
const root = path.join(work, 'data');
const cli = path.join(project, 'router-reinstall-kit/files/usr/bin/vpn-profiles');
const library = path.join(project, 'router-reinstall-kit/files/usr/bin/vpn-subscriptions-update');
function write(name, value) {
  const dest = path.join(root, name);
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.writeFileSync(dest, value);
}
function run(args, input) {
  return spawnSync('sh', [cli, ...args], {
    input, encoding: 'utf8', env: {...process.env, VPN_PROFILES_LOCKED: '1', VPN_DATA_ROOT: root, VPN_PROFILE_LIBRARY: library}
  });
}
function snapshot() {
  const result = run(['snapshot']);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
try {
  write('subscriptions.d/black.txt', '[test]\nhttps://example.com/subscription\n');
  write('subscriptions.d/white.txt', '[test-white]\nhttps://example.net/subscription\n');
  write('config.json', '{"old":"working-config"}');
  write('rule-packs/available/00-private-direct.rules', 'rule local\noutbound direct\nip_cidr 10.0.0.0/8\n');
  // При первом открытии старые подписки и узлы не попадают в новый каталог.
  write('subscriptions-cache/black-09.nodes', '{"tag":"black-09-001","type":"vless","server":"example.com","server_port":443},\n');
  write('subscriptions-cache/black-09.url', 'https://example.com/subscription\n');
  const initial = snapshot();
  assert.deepEqual(initial.data.profiles.map(profile => profile.id), ['black', 'white']);
  assert.ok(initial.data.profiles.every(profile => profile.subscriptions.length === 0));
  assert.deepEqual(initial.data.subscriptions, []);
  assert.deepEqual(initial.nodes, []);
  const data = initial.data;
  data.subscriptions.push({id: 'test-source', name: 'Test source', urls: ['https://example.com/subscription']});
  data.profiles[0].subscriptions.push('test-source');
  data.profiles.push({id: 'third-place', name: 'Третье место', subscriptions: ['test-source'], nodes: [], rules: [], final: 'vpn-out', preference: 'any'});
  assert.equal(run(['save', initial.revision], JSON.stringify(data)).status, 0);
  const next = snapshot();
  assert.equal(next.data.profiles.length, 3);
  assert.equal(run(['save', initial.revision], JSON.stringify(data)).status, 1);
  data.profiles[2].subscriptions = ['missing'];
  assert.equal(run(['save', next.revision], JSON.stringify(data)).status, 1);
  data.profiles[2].subscriptions = ['test-source'];
  data.profiles[2].rules = ['../../etc/shadow'];
  assert.equal(run(['save', next.revision], JSON.stringify(data)).status, 1);
  data.profiles[2].rules = [];
  // Один JSON-документ и целые значения ID/URL обязательны до записи каталога.
  assert.equal(run(['save', next.revision], JSON.stringify(data).repeat(2)).status, 1);
  data.subscriptions[0].urls = ['https://example.com/\nsubscription'];
  assert.equal(run(['save', next.revision], JSON.stringify(data)).status, 1);
  data.subscriptions[0].urls = ['https://example.com/subscription'];
  data.profiles[2].id = 'third\nplace';
  assert.equal(run(['save', next.revision], JSON.stringify(data)).status, 1);
  assert.equal(run(['rule-save', '../../bad'], 'bad').status, 1);
  assert.equal(run(['rule-save', '../../../\nvalid', 'new'], 'bad').status, 1);
  assert.ok(!fs.existsSync(path.join(work, '\nvalid.rules')));
  assert.equal(run(['rule-delete', '00-private-direct']).status, 1);
  assert.equal(run(['rule-save', 'my-rule', 'new'], '# profile-name: My route\nrule example\noutbound direct\ndomain example.com\n').status, 0);
  const rule = snapshot().rules.find(rule => rule.id === 'my-rule');
  assert.ok(rule);
  assert.equal(rule.name, 'My route');
  assert.equal(rule.content, 'rule example\noutbound direct\ndomain example.com\n');
  assert.equal(run(['rule-save', 'my-rule', 'stale'], 'bad').status, 1);
  assert.equal(run(['rule-delete', 'my-rule', rule.revision]).status, 0);
  // Ручной URI превращается в отдельный источник и узел; повторный импорт не создает дубликат.
  const current = snapshot();
  const uri = 'vless://test-user@vpn.example:443?security=reality&type=tcp&sni=example.com&pbk=test-key&sid=00\n';
  assert.equal(run(['node-import', 'Own node', current.revision], uri).status, 0);
  const imported = snapshot();
  assert.ok(imported.nodes.some(node => node.subscription.startsWith('manual-')));
  assert.equal(imported.nodes.find(node => node.subscription.startsWith('manual-')).title, 'Own node');
  assert.equal(run(['node-import', 'Own node', imported.revision], uri).status, 1);
  // Готовую подписку можно подложить в существующий источник без изменения URL, профиля и рабочего config.
  const importedFile = path.join(work, 'subscription.txt');
  fs.writeFileSync(importedFile, Buffer.from(uri).toString('base64'));
  const catalogBefore = fs.readFileSync(path.join(root, 'profiles/catalog.json'), 'utf8');
  const cacheImport = run(['import-cache', 'test-source', importedFile]);
  assert.equal(cacheImport.status, 0, cacheImport.stderr);
  const nodesFile = path.join(root, 'profiles/cache/test-source.nodes');
  const nodesBefore = fs.readFileSync(nodesFile, 'utf8');
  assert.match(snapshot().nodes.find(node => node.subscription === 'test-source').tag, /^test-source-[a-f0-9]{24}$/);
  fs.writeFileSync(importedFile, 'invalid data');
  assert.equal(run(['import-cache', 'test-source', importedFile]).status, 1);
  assert.equal(fs.readFileSync(nodesFile, 'utf8'), nodesBefore);
  assert.equal(fs.readFileSync(path.join(root, 'profiles/catalog.json'), 'utf8'), catalogBefore);
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"old":"working-config"}');
  // Неудачный запуск из OFF должен вернуть обычную маршрутизацию, а ошибка записи — не менять метаданные.
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  const mock = (name, content) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, '#!/bin/sh\n' + content);
    fs.chmodSync(file, 0o755);
    return file;
  };
  const service = mock('service', 'exit 1\n');
  const toggle = mock('toggle', 'case "$1" in on) touch "$VPN_DATA_ROOT/network-changed"; exit 1 ;; off) rm -f "$VPN_DATA_ROOT/network-changed" ;; esac\n');
  mock('sing-box', 'if [ "$1" = check ]; then cp "$3" "$VPN_DATA_ROOT/last-checked.json"; fi\nexit 0\n');
  const safeCli = path.join(work, 'safe-cli');
  fs.writeFileSync(safeCli, fs.readFileSync(cli, 'utf8').replaceAll('/etc/init.d/sing-box', service).replaceAll('/usr/bin/vpn-toggle', toggle));
  const env = {...process.env, PATH: bin + ':' + process.env.PATH, VPN_PROFILES_LOCKED: '1', VPN_DATA_ROOT: root, VPN_PROFILE_LIBRARY: library};
  let failed = spawnSync('sh', [safeCli, 'activate', 'black'], {env, encoding: 'utf8'});
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /previous configuration restored/);
  assert.equal(fs.existsSync(path.join(root, 'network-changed')), false);
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"old":"working-config"}');
  const checked = JSON.parse(fs.readFileSync(path.join(root, 'last-checked.json'), 'utf8'));
  assert.equal(checked.route.rules[0].outbound, 'direct');
  assert.ok(checked.route.rules[0].ip_cidr.includes('10.0.0.0/8'));
  assert.equal(checked.outbounds.find(outbound => outbound.tag === 'vpn-out').type, 'selector');
  // Старый кэш может содержать повторы одного тега. Порядок задаёт первый выбранный узел группы.
  const cached = JSON.parse(nodesBefore.trim().replace(/,$/, ''));
  const second = {...cached, tag: 'test-source-second', server: 'second.example.com'};
  write('profiles/cache/test-source.nodes', [cached, cached, second].map(node => JSON.stringify(node)+',\n').join(''));
  const withPriority = snapshot();
  withPriority.data.subscriptions.find(source => source.id === 'test-source').priority = [second.tag];
  // Импорт в sandbox пишет локальный путь; сохранение каталога принимает штатные пути роутера.
  withPriority.data.subscriptions.find(source => source.id.startsWith('manual-')).urls = ['file:///etc/sing-box/manual-subscriptions/test.txt'];
  // Локальный адрес сохраняется отдельно от подписки и применяется при сборке профиля.
  const endpoint = {server:'2001:db8::7', server_port:8443};
  withPriority.data.nodeEndpoints = {[cached.tag]:endpoint};
  for (const invalid of [{server:'bad/domain',server_port:443}, {server:'1::2::3',server_port:443}, {...endpoint,server_port:65536}]) {
    const next = {...withPriority.data,nodeEndpoints:{[cached.tag]:invalid}};
    assert.notEqual(run(['save',withPriority.revision],JSON.stringify(next)).status,0);
  }
  const savedPriority = run(['save', withPriority.revision], JSON.stringify(withPriority.data));
  assert.equal(savedPriority.status, 0, savedPriority.stderr);
  assert.equal(spawnSync('sh', [safeCli, 'check', 'black'], {env, encoding: 'utf8'}).status, 0);
  const prioritized = JSON.parse(fs.readFileSync(path.join(root, 'last-checked.json'), 'utf8'));
  assert.equal(prioritized.outbounds.filter(node => node.tag === cached.tag).length, 1);
  assert.equal(snapshot().nodes.find(node=>node.tag===cached.tag).server, endpoint.server);
  assert.equal(prioritized.outbounds.find(node=>node.tag===cached.tag).server_port, endpoint.server_port);
  assert.deepEqual(prioritized.outbounds.find(node => node.tag === 'vpn-out').outbounds, [second.tag, cached.tag]);
  write('profiles/active', 'old-profile\n');
  mock('cp', 'case "$2" in */config.json.new) exit 1 ;; esac\nexec /bin/cp "$@"\n');
  failed = spawnSync('sh', [safeCli, 'activate', 'black'], {env, encoding: 'utf8'});
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Cannot stage profile files/);
  assert.equal(fs.readFileSync(path.join(root, 'profiles/active'), 'utf8'), 'old-profile\n');
  // Native selector подтверждает auto/manual через API; ни одна команда не пересобирает рабочий конфиг.
  write('profiles/managed', '1\n');
  const selector = path.join(work, 'selector.json');
  fs.writeFileSync(selector, JSON.stringify({proxies: {
    'vpn-out': {all: ['profile-auto', 'loaded-node'], now: 'loaded-node'},
    'profile-auto': {now: 'loaded-node', type: 'URLTest'},
    'loaded-node': {type: 'VLESS', history: [{delay: 123}]}
  }}));
  mock('service', 'exit 0\n');
  const curl = mock('curl', '');
  fs.writeFileSync(curl, `#!/usr/bin/env node
const fs=require('node:fs'), file=process.env.TEST_SELECTOR, state=JSON.parse(fs.readFileSync(file));
if(process.argv.some(arg=>arg.endsWith('/delay'))) {
  const firstFailure=process.env.TEST_DELAY_FAIL_ONCE && !fs.existsSync(file+'.retry');
  if(firstFailure) fs.writeFileSync(file+'.retry','1');
  console.log(JSON.stringify(process.env.TEST_DELAY_FAIL || firstFailure ? {} : {delay:14}));
}
else if(process.argv.includes('PUT')) {
  const value=JSON.parse(fs.readFileSync(0,'utf8')).name;
  if(!process.env.TEST_REJECT_SELECTION) { state.proxies['vpn-out'].now=value; fs.writeFileSync(file,JSON.stringify(state)); }
} else console.log(JSON.stringify(state));
`);
  const selectorEnv = {...env, TEST_SELECTOR: selector};
  const select = tag => spawnSync('sh', [safeCli, 'node', tag], {env: selectorEnv, encoding: 'utf8'});
  assert.equal(select('auto').status, 0);
  let state = spawnSync('sh', [safeCli, 'snapshot'], {env: selectorEnv, encoding: 'utf8'});
  assert.deepEqual(JSON.parse(state.stdout).selection, {tag: 'profile-auto', mode: 'auto'});
  assert.equal(select('loaded-node').status, 0);
  state = spawnSync('sh', [safeCli, 'snapshot'], {env: selectorEnv, encoding: 'utf8'});
  assert.deepEqual(JSON.parse(state.stdout).selection, {tag: 'loaded-node', mode: 'manual'});
  selectorEnv.TEST_REJECT_SELECTION = '1';
  assert.equal(select('auto').status, 1);
  assert.equal(select('not-loaded').status, 1);
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{"old":"working-config"}');
  // Переключение из панели требует свежего результата и повторной проверки реального загруженного узла.
  delete selectorEnv.TEST_REJECT_SELECTION;
  write('profiles/active', 'black');
  const api = JSON.parse(fs.readFileSync(selector));
  api.proxies['vpn-out'].all.push(cached.tag);
  fs.writeFileSync(selector, JSON.stringify(api));
  selectorEnv.VPN_TEST_ROOT = path.join(root, 'probe-jobs');
  const revision = snapshot().revision;
  const checkedSelect = () => spawnSync('sh', [safeCli, 'node-checked', cached.tag, 'black', 'job-1', revision], {env: selectorEnv, encoding: 'utf8'});
  const now = Math.floor(Date.now()/1000);
  function proof(start, ok) {
    write('probe-jobs/job-1/job.json', JSON.stringify({state:'done', started_at:start, target:{url:'https://example.com/check'},
      results:[{tag:cached.tag, ok, attempts:2, passed:ok ? 2 : 1}]}));
  }
  write('probe-jobs/job-1/catalog.sha256', revision);
  write('probe-jobs/job-1/config.sha256', require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root,'config.json'))).digest('hex'));
  proof(now-400, true); assert.notEqual(checkedSelect().status, 0);
  proof(now, false); assert.notEqual(checkedSelect().status, 0);
  proof(now, true); selectorEnv.TEST_DELAY_FAIL = '1'; assert.notEqual(checkedSelect().status, 0);
  assert.equal(JSON.parse(fs.readFileSync(selector)).proxies['vpn-out'].now, 'loaded-node');
  delete selectorEnv.TEST_DELAY_FAIL;
  // Разовый тайм-аут живой проверки не блокирует выбор: вторая попытка отвечает.
  selectorEnv.TEST_DELAY_FAIL_ONCE = '1';
  const switched = checkedSelect(); assert.equal(switched.status, 0, switched.stderr);
  assert.ok(fs.existsSync(selector+'.retry'));
  assert.equal(JSON.parse(fs.readFileSync(selector)).proxies['vpn-out'].now, cached.tag);
  // Ручное подтверждение обходит тест, но не проверки активного профиля, ревизии и загруженного узла.
  const manual = (tag, profile, rev) => spawnSync('sh', [safeCli, 'node-manual', tag, profile, rev], {env: selectorEnv, encoding: 'utf8'});
  const selected = JSON.parse(fs.readFileSync(selector));
  selected.proxies['vpn-out'].now = 'loaded-node';
  fs.writeFileSync(selector, JSON.stringify(selected));
  proof(now, false); selectorEnv.TEST_DELAY_FAIL = '1';
  for (const [tag, profile, rev] of [[cached.tag, 'wrong-profile', revision], [cached.tag, 'black', 'stale'], [second.tag, 'black', revision]]) {
    assert.notEqual(manual(tag, profile, rev).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(selector)).proxies['vpn-out'].now, 'loaded-node');
  }
  const manualSwitch = manual(cached.tag, 'black', revision);
  assert.equal(manualSwitch.status, 0, manualSwitch.stderr);
  assert.equal(JSON.parse(fs.readFileSync(selector)).proxies['vpn-out'].now, cached.tag);
  // Подписка заменила оба загруженных узла. Текущий остаётся в статусе, но в каталоге и ручном выборе доступны только свежие.
  const live = JSON.stringify({outbounds: [cached, second]});
  write('config.json', live);
  write('profiles/loaded-titles.json', JSON.stringify({
    config: require('node:crypto').createHash('sha256').update(live).digest('hex'),
    items: {[cached.tag]: 'Прежний узел'}
  }));
  const latest = {...second, tag: 'test-source-new', server: 'new.example.com'};
  write('profiles/cache/test-source.nodes', JSON.stringify(latest) + ',\n');
  write('profiles/cache/test-source.titles', latest.tag + '\tСвежий узел\n');
  const refreshed = JSON.parse(spawnSync('sh', [safeCli, 'snapshot'], {env: selectorEnv, encoding: 'utf8'}).stdout);
  assert.deepEqual(refreshed.nodes.filter(n => n.subscription === 'test-source').map(n => n.tag), [latest.tag]);
  assert.equal(refreshed.effective.title, 'Прежний узел');
  assert.equal(refreshed.effective.tag, cached.tag);
  assert.equal(manual(cached.tag, 'black', revision).status, 1);
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), live);
  console.log('PASS: clean catalog initialization, stable node IDs, arbitrary profiles, stale revision, invalid refs, rule CRUD, no config restart');
} finally { fs.rmSync(work, {recursive: true, force: true}); }
