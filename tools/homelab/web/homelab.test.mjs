import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('./homelab.js', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

test('shared storage contains only Linux and Windows links to the same share', () => {
  const html = readFileSync(new URL('./homelab.html', import.meta.url), 'utf8');
  const section = html.split('aria-labelledby="shared-heading"')[1].split('</section>')[0];
  assert.deepEqual(Array.from(section.matchAll(/href="([^"]+)"/g), match => match[1]), [
    'smb://shared.mathijs.se/shared', 'file://shared.mathijs.se/shared',
  ]);
  assert.match(section, /Linux:/);
  assert.match(section, /Windows:/);
  assert.ok(section.includes(String.raw`\\shared.mathijs.se\shared`));
  assert.doesNotMatch(section, /<p>|<button/);
});

async function page() {
  const element = (tagName) => ({ tagName, text: '', dataset: {}, style: {}, children: [], attributes: {},
    get textContent() { return this.text; },
    set textContent(value) { this.text = value; this.children = []; },
    get lastElementChild() { return this.children.at(-1); },
    setAttribute(name, value) { this.attributes[name] = value; },
    append(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(name, fn) { this[name] = fn; },
  });
  const ids = new Map(['refresh', 'message', 'cpu', 'memory', 'uptime', 'load', 'disks', 'services', 'service-summary', 'machine-model', 'cpu-model', 'cpu-topology', 'ram-total']
    .map(id => [id, element()]));
  const requests = [];
  const options = { fail: false, wait: null, partial: false, memoryUsed: 1024 ** 3,
    diskUsed: 1024 ** 3, diskAvailable: 2 * 1024 ** 3, diskTotal: 3 * 1024 ** 3, diskStatus: 'Mounted',
    serviceState: 'exited', serviceStatus: 'Exited',
    specs: { machine: 'Example PC', cpu_model: 'Example CPU', cores: 4, threads: 8 } };
  vm.runInNewContext(source, {
    document: { getElementById: id => ids.get(id), createElement: element },
    AbortSignal,
    fetch: async (path, init) => {
      requests.push({ path, init });
      if (options.wait) await options.wait;
      if (options.fail) throw new Error('Unavailable');
      return { ok: true, json: async () => ({ ok: true, result: {
        sampled_at: '2026-11-07T12:00:00Z',
        host: options.partial ? null : { specs: options.specs, cpu_percent: 25, memory_used_bytes: options.memoryUsed,
          memory_total_bytes: 2 * 1024 ** 3, uptime_seconds: 90000, load_average: [0.1, 0.2, 0.3] },
        services: options.services ?? [{ name: '<img src=x onerror=alert(1)>', state: options.serviceState, status: options.serviceStatus, cpu: null }],
        disks: [
          { name: 'System / SSD', mount: '/', device: '/dev/sda1', status: options.diskStatus,
            used_bytes: options.diskUsed, available_bytes: options.diskAvailable, total_bytes: options.diskTotal },
          { name: 'Storage / RAID', mount: '/srv/storage', device: null, status: 'Not mounted',
            used_bytes: null, available_bytes: null, total_bytes: null, used_percent: null },
        ],
        warnings: options.partial ? ['Host statistics unavailable.'] : [],
      } }) };
    },
    // Deliberately no timers: any attempt to add polling fails these tests.
  });
  await flush();
  return { ids, requests, options };
}

test('one load request, explicit refresh, text-only values and missing metrics', async () => {
  const { ids, requests } = await page();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/metrics');
  assert.equal(requests[0].init.cache, 'no-store');
  assert.equal(ids.get('cpu').textContent, '25.0%');
  assert.equal(ids.get('cpu').children.length, 0);
  assert.match(ids.get('memory').textContent, /50.0%/);
  const memoryMeter = ids.get('memory').children[0];
  assert.equal(memoryMeter.tagName, 'meter');
  assert.equal(memoryMeter.value, 50);
  assert.equal(memoryMeter.max, 100);
  assert.equal(memoryMeter.attributes['aria-label'], 'Host memory: 50.0% used');
  const disk = ids.get('disks').children[0];
  assert.equal(disk.className, 'disk-row');
  const legend = disk.children[3];
  assert.equal(legend.children[0].textContent, '1.00 GiB used');
  assert.equal(legend.children[1].textContent, '2.00 GiB available');
  assert.equal(legend.children[2].textContent, '3.00 GiB total');
  const diskMeter = disk.children[2];
  assert.equal(diskMeter.attributes.role, 'meter');
  assert.ok(Math.abs(Number(diskMeter.attributes['aria-valuenow']) - 100 / 3) < 0.001);
  assert.equal(diskMeter.attributes['aria-label'], 'System / SSD disk space');
  assert.equal(ids.get('disks').children[1].children[2].className, 'disk-error');
  assert.equal(ids.get('disks').children[1].children[2].textContent, 'Not mounted — space unavailable.');
  assert.equal(ids.get('disks').children[1].children.length, 3);
  ids.get('services').children[0].children[0].children[0].click();
  const container = ids.get('services').children[1].children[0].children[0].children[1].children[0];
  assert.equal(container.children[0].children[0].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(container.children[3].textContent, '—');
  await ids.get('refresh').click();
  assert.equal(requests.length, 2);
});

test('failed refresh retains visibly stale snapshot and permits retry', async () => {
  const { ids, options } = await page();
  options.fail = true;
  await ids.get('refresh').click();
  assert.match(ids.get('message').textContent, /Previous snapshot retained/);
  assert.equal(ids.get('cpu').textContent, '25.0%');
  assert.equal(ids.get('refresh').disabled, false);
  options.fail = false;
  options.partial = true;
  await ids.get('refresh').click();
  assert.equal(ids.get('cpu').textContent, '—');
  assert.equal(ids.get('memory').textContent, '—');
  assert.equal(ids.get('memory').children.length, 0);
  assert.match(ids.get('message').textContent, /Host statistics unavailable/);
});

test('capacity meters handle empty, full and unknown values without indeterminate bars', async () => {
  const { ids, options } = await page();
  for (const percent of [0, 100]) {
    options.memoryUsed = 2 * 1024 ** 3 * percent / 100;
    options.diskUsed = options.diskTotal * percent / 100;
    options.diskAvailable = options.diskTotal - options.diskUsed;
    await ids.get('refresh').click();
    assert.equal(ids.get('memory').children[0].value, percent);
    assert.equal(ids.get('disks').children[0].children[2].children[0].style.width, `${percent}%`);
  }
  options.diskUsed = null;
  await ids.get('refresh').click();
  assert.equal(ids.get('disks').children[0].children[2].textContent, 'Cannot read disk space.');
  assert.equal(ids.get('disks').children[0].children.length, 3);
});

test('stacked disk bar accounts for reserves and suppresses normal mount status', async () => {
  const { ids, options } = await page();
  options.diskTotal = 4 * 1024 ** 3;
  await ids.get('refresh').click();
  const disk = ids.get('disks').children[0];
  assert.deepEqual(Array.from(disk.children[2].children, s => s.style.width), ['25%', '50%', '25%']);
  assert.equal(disk.children[3].children[2].textContent, '1.00 GiB reserved');
  assert.match(disk.children[2].attributes['aria-valuetext'], /1.00 GiB reserved/);
  assert.ok(!JSON.stringify(disk).includes('Mounted'));
  options.diskStatus = 'Statistics unavailable';
  await ids.get('refresh').click();
  assert.equal(ids.get('disks').children[0].children[2].textContent, 'Cannot read disk space.');
});

test('overlapping refreshes cannot start duplicate requests', async () => {
  const { ids, requests, options } = await page();
  let release;
  options.wait = new Promise(resolve => { release = resolve; });
  const pending = ids.get('refresh').click();
  await ids.get('refresh').click();
  assert.equal(requests.length, 2);
  assert.equal(ids.get('refresh').disabled, true);
  release();
  await pending;
  assert.equal(ids.get('refresh').disabled, false);
});

test('service status avoids redundant state prefixes with a fallback when status is missing', async () => {
  const { ids, options } = await page();
  ids.get('services').children[0].children[0].children[0].click();
  const statusCell = () => ids.get('services').children[1].children[0].children[0].children[1].children[0].children[1];
  for (const [state, status] of [['running', 'Up 3 hours (healthy)'], ['exited', 'Exited (0) 2 hours ago'], ['restarting', 'Restarting (1) 5 seconds ago'], ['paused', 'Up 3 hours (Paused)']]) {
    options.serviceState = state;
    options.serviceStatus = status;
    await ids.get('refresh').click();
    assert.equal(statusCell().textContent, status);
  }
  options.serviceState = 'created';
  options.serviceStatus = '';
  await ids.get('refresh').click();
  assert.equal(statusCell().textContent, 'created');
});

test('friendly groups, expected missing components and truthful update rollups', async () => {
  const { ids, options } = await page();
  const make = (component, extra = {}) => ({
    project: 'homelab-immich', component, name: `homelab-immich-${component}-1`,
    image: 'example/image:v1', state: 'running', status: 'Up (healthy)',
    update: { status: 'current', checked_at: '2026-11-29T03:00:00Z', target: 'example/image:release' },
    ...extra,
  });
  options.services = [make('immich-server'), make('immich-machine-learning'), make('database'), make('redis')];
  await ids.get('refresh').click();
  const summary = () => ids.get('services').children[0];
  assert.equal(summary().children[0].children[0].textContent, '▸ Immich');
  assert.equal(summary().children[1].textContent, '4');
  assert.equal(summary().children[2].textContent, 'OK');
  assert.equal(summary().children[3].textContent, '✓ Up to date');
  options.services[0].status = 'Up (unhealthy)';
  options.services[1].update.status = 'available';
  await ids.get('refresh').click();
  assert.equal(summary().children[2].textContent, '1/4 unhealthy');
  assert.equal(summary().children[3].textContent, '↑ Update available');
  options.services.pop();
  options.services[1].update.status = 'current';
  await ids.get('refresh').click();
  assert.equal(summary().children[1].textContent, '3');
  assert.equal(summary().children[2].textContent, '2/4 need attention');
  assert.equal(summary().children[3].textContent, '? Not checked');
  summary().children[0].children[0].click();
  assert.equal(summary().children[0].children[0].attributes['aria-expanded'], 'true');
  assert.equal(ids.get('services').children[1].children[0].children[0].children[1].children.length, 4);
  await ids.get('refresh').click();
  assert.equal(summary().children[0].children[0].attributes['aria-expanded'], 'true');
  summary().children[0].children[0].click();
  assert.equal(ids.get('services').children.length, 1);
});

test('all requested groups, unknown non-Compose containers and stopped Valheim', async () => {
  const { ids, options } = await page();
  options.services = [
    { project: 'homelab', component: 'proxy', name: 'proxy', state: 'running', status: 'Up' },
    { project: 'homelab', component: 'pihole', name: 'pihole', state: 'running', status: 'Up (health: starting)' },
    { project: 'homelab', component: 'website', name: 'website', state: 'restarting', status: 'Restarting' },
    { project: 'valheim', component: 'valheim', name: 'valheim-server', state: 'exited', status: 'Exited' },
    { project: 'homelab-local-ai', component: 'assistant', name: 'homelab-local-ai-assistant-1', state: 'running', status: 'Up' },
    { name: 'unmanaged', state: 'running', status: 'Up' },
    { project: 'unrecognised', component: 'database', name: 'custom-db', state: 'running', status: 'Up' },
  ];
  await ids.get('refresh').click();
  const rows = ids.get('services').children;
  assert.deepEqual(rows.map(row => row.children[0].children[0].textContent), [
    '▸ Network', '▸ Pi-hole', '▸ mathijs.se', '▸ Valheim Dedicated Server', '▸ Local AI', '▸ Other',
  ]);
  assert.deepEqual(rows.map(row => row.children[2].textContent), [
    'OK', '1/1 starting', '1/1 restarting', 'Stopped', 'OK', 'OK',
  ]);
  assert.equal(rows[5].children[1].textContent, '2');
});

test('update diagnostics distinguish pending, failed, stale, unsupported and partial checks', async () => {
  const { ids, options } = await page();
  const service = (status, reason = '') => ({
    project: 'homelab', component: 'pihole', name: 'pihole', image: 'pihole/pihole:latest',
    state: 'running', status: 'Up', update: { status, reason, checked_at: null },
  });
  for (const [status, label] of [
    ['not_checked', '? Not checked'], ['unknown', '? Check failed'],
    ['stale', '? Stale'], ['unsupported', 'N/A'],
  ]) {
    options.services = [service(status, '<script>reason is text</script>')];
    await ids.get('refresh').click();
    assert.equal(ids.get('services').children[0].children[3].textContent, label);
  }
  ids.get('services').children[0].children[0].children[0].click();
  const detail = ids.get('services').children[1].children[0].children[0].children[1].children[0];
  assert.equal(detail.children[2].children[0].textContent, '<script>reason is text</script>');
  assert.ok(!JSON.stringify(detail).includes('1970'));
  options.services = [
    { ...service('current'), project: '', component: '', name: 'one' },
    { ...service('unsupported'), project: '', component: '', name: 'two' },
  ];
  await ids.get('refresh').click();
  assert.equal(ids.get('services').children[0].children[3].textContent, '? Partial');
});

test('host specifications render as text and missing facts do not hide live readings', async () => {
  const { ids, options } = await page();
  assert.equal(ids.get('machine-model').textContent, 'Example PC');
  assert.equal(ids.get('cpu-model').textContent, 'Example CPU');
  assert.equal(ids.get('cpu-topology').textContent, '4 / 8');
  assert.equal(ids.get('ram-total').textContent, '2.00 GiB');
  options.specs = { machine: '<script>text only</script>', threads: 8 };
  await ids.get('refresh').click();
  assert.equal(ids.get('machine-model').textContent, '<script>text only</script>');
  assert.equal(ids.get('cpu-model').textContent, '—');
  assert.equal(ids.get('cpu-topology').textContent, '— / 8');
  assert.equal(ids.get('cpu').textContent, '25.0%');
  options.partial = true;
  await ids.get('refresh').click();
  assert.equal(ids.get('machine-model').textContent, '—');
  assert.equal(ids.get('ram-total').textContent, '—');
});
