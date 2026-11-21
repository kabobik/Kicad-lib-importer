/* Run with node --test tests/web_editor_catalog.test.cjs. No runtime dependencies. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function client(routes, protocol = 'https:') {
  const calls = [];
  const scope = vm.createContext({
    URL, window: {}, WorkbenchDraw: {docs: {}}, location: {protocol, origin: 'https://site.example'},
    async fetch(url, options) {
      calls.push({url, options});
      const result = routes[url];
      assert.ok(result, 'Unexpected fetch ' + url);
      return {ok: !result.status, status: result.status || 200, redirected: result.redirected,
        headers: {get: () => 'application/json'}, arrayBuffer: async () => Uint8Array.from(result.bytes || []).buffer, json: async () => result};
    }
  });
  function load(filename) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../output/kicad-workbench', filename), 'utf8'), scope);
  }
  load('projects.js');
  scope.WorkbenchProjects = scope.window.WorkbenchProjects;
  load('project-files.js');
  scope.ProjectFiles = scope.window.ProjectFiles;
  load('eda-core.js');
  return {connect: scope.window.WorkbenchCore.connect, projects: scope.WorkbenchProjects, calls};
}
const config = {catalog: '/kicad/api/workspaces', files: '/kicad/api/workspaces/0/files', viewer: '/kicad/workspaces/0/viewer'};

test('standalone and file mode need no catalog', async () => {
  const file = client({}, 'file:');
  assert.equal(await file.connect(), null);
  assert.equal(file.calls.length, 0);
  assert.equal(await client({'site.json': {}}).connect(), null);
});

test('the same path in two workspaces opens two documents without sample geometry', async () => {
  const data = {'site.json': config};
  const children = [11, 22].map(id => ({node_type: 'project', source_id: id, name: 'Project ' + id}));
  data[config.catalog] = {roots: [{node_type: 'root', name: 'Area', children}]};
  for (const row of children) {
    data[config.files.replace('/0/', '/' + row.source_id + '/')] = {
      source: {id: row.source_id, name: row.name}, latest_snapshot: {id: 7},
      files: ['main.kicad_pro', 'main.kicad_sch', 'main.kicad_pcb', 'lib/M.kicad_sym',
        'lib/M.kicad_mod', 'main.kicad_sch', 'notes.md'].map(relative_path => ({relative_path}))
    };
  }
  const ui = client(data), core = await ui.connect();
  const rows = await core.catalog();
  assert.deepEqual(Array.from(rows, row => row.hint), ['Area', 'Area']);
  const ids = new Set();
  for (const row of rows) {
    const project = await core.open(row.id);
    const docs = ui.projects.documents(project);
    assert.deepEqual(Array.from(docs, doc => doc.kind), ['sch', 'board', 'sym', 'fp']);
    assert.equal(project.viewer, '/kicad/workspaces/' + row.id + '/viewer');
    assert.ok(docs.every(doc => !doc.scene));
    for (const doc of docs) ids.add(doc.id);
  }
  assert.equal(ids.size, 8);
  assert.ok(ui.calls.every(call => call.options.credentials === 'same-origin' && call.options.cache === 'no-store'));
});

test('cross-origin discovery and unreadable projects cannot supply documents', async () => {
  await assert.rejects(client({'site.json': {...config, files: '//elsewhere.example/files'}}).connect());
  const ui = client({'site.json': config, '/kicad/api/workspaces/11/files': {status: 403}});
  const core = await ui.connect();
  await assert.rejects(core.open(11), /Нет доступа/);
  await assert.rejects(core.open(-1), /адрес/);
  assert.equal(ui.calls.length, 2);
});

test('native project reads only eligible file IDs from one exact snapshot', async () => {
  const files = [
    {id: 9, source_id: 11, snapshot_id: 7, relative_path: 'main.kicad_sch', size_bytes: 2, viewer: {}},
    {id: 10, source_id: 11, snapshot_id: 7, relative_path: 'private.env', viewer: null}
  ];
  const data = {'site.json': {...config, raw:'/kicad/api/files/0/raw'},
    '/kicad/api/workspaces/11/files': {source:{id:11}, latest_snapshot:{id:7}, files},
    '/kicad/api/files/9/raw?remote_snapshot=7': {bytes:[65,66]}};
  const ui = client(data), core = await ui.connect();
  assert.deepEqual(Array.from((await core.readProject(11)).keys()), ['main.kicad_sch']);
  files[0].snapshot_id = 8;
  await assert.rejects(core.readProject(11), /Версия/);
  assert.equal(ui.calls.filter(c => c.url.includes('/raw?')).length, 1);
});

test('native project reports a revoked per-file permission without opening a partial copy', async () => {
  const ui = client({'site.json': {...config, raw:'/kicad/api/files/0/raw'},
    '/kicad/api/workspaces/11/files': {source:{id:11}, latest_snapshot:{id:7}, files:[
      {id:9,source_id:11,snapshot_id:7,relative_path:'main.kicad_sch',viewer:{}}
    ]}, '/kicad/api/files/9/raw?remote_snapshot=7': {status:403}});
  await assert.rejects((await ui.connect()).readProject(11), /Нет доступа/);
});

test('an unreadable child schematic cannot silently disappear from a working copy', async () => {
  const ui = client({'site.json': {...config, raw:'/kicad/api/files/0/raw'},
    '/kicad/api/workspaces/11/files': {source:{id:11}, latest_snapshot:{id:7}, files:[
      {id:9,source_id:11,snapshot_id:7,relative_path:'main.kicad_sch',entry_type:'schematic',viewer:{}},
      {id:10,source_id:11,snapshot_id:7,relative_path:'child.kicad_sch',entry_type:'schematic',viewer:null}
    ]}});
  await assert.rejects((await ui.connect()).readProject(11), /child\.kicad_sch/);
  assert.ok(ui.calls.every(c => !c.url.includes('/raw?')));
});
