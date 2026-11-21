/* The explorer indexes names and relative paths. Drawing samples are optional per document. */
window.WorkbenchProjects = (() => {
  const kinds = {
    kicad_sch: ['sch', 'Схемы'],
    kicad_pcb: ['board', 'Платы'],
    kicad_sym: ['sym', 'Библиотеки'],
    kicad_mod: ['fp', 'Библиотеки']
  };
  const basename = path => path.split('/').at(-1);
  const dirname = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  function kindOf(path) {
    const name = basename(path), dot = name.lastIndexOf('.');
    if (dot < 0)
      return null;
    const extension = name.slice(dot + 1).toLowerCase();
    return Object.hasOwn(kinds, extension) ? kinds[extension] : null;
  }
  const examples = [
    {
      id: 'atlas',
      name: 'Atlas Control',
      manifest: 'atlas-control.kicad_pro',
      files: Object.entries(WorkbenchDraw.docs).map(([scene, doc]) => ({
        path: doc.name, scene, parentSheet: scene === 'power' ? 'control.kicad_sch' : null
      })),
      // Review fixtures. Lengths are illustrative values, not measurements of the canvas.
      nets: [
        {name: '+3V3', netClass: 'Power', length: 28.4, vias: 2, pads: 4, pins: [
          {sheet: 'power', item: 'reg', number: '5', signal: 'VOUT'},
          {sheet: 'power', item: 'cout', number: '1'},
          {sheet: 'power', item: 'res', number: '1'},
          {sheet: 'control', item: 'control', number: '24', signal: 'VDD'}
        ]},
        {name: 'GND', netClass: 'Power', length: 46.8, vias: 5, pads: 4, pins: [
          {sheet: 'power', item: 'reg', number: '2', signal: 'GND'},
          {sheet: 'power', item: 'cin', number: '2'},
          {sheet: 'power', item: 'cout', number: '2'},
          {sheet: 'control', item: 'control', number: '23', signal: 'VSS'}
        ]}
      ]
    },
    {
      id: 'sensor',
      name: 'Sensor Node',
      manifest: 'sensor-node.kicad_pro',
      files: [
        {path: 'power.kicad_sch', scene: 'power'}, {path: 'sensor-node.kicad_pcb'},
        {path: 'lib/MCU.kicad_sym', scene: 'symbol'}
      ]
    },
    {
      id: 'supply',
      name: 'Power Module',
      manifest: 'power-module.kicad_pro',
      files: [
        {path: 'power.kicad_sch', scene: 'power'}, {path: 'power-module.kicad_pcb'},
        {path: 'lib/LQFP-48.kicad_mod', scene: 'footprint'}
      ]
    }
  ];
  function documents(project) {
    return project.files.map(({path, scene, parentSheet}) => {
      const [kind, group] = kindOf(path);
      // Keep Atlas document IDs compatible with previously saved browser edits.
      const id = project.id === 'atlas' ? scene : project.id + '/' + encodeURIComponent(path);
      return {
        id,
        projectId: project.id,
        path,
        name: basename(path),
        kind,
        group,
        scene,
        parentSheet,
        view: WorkbenchDraw.docs[scene]?.view
      };
    });
  }
  function fromDirectory(fileList) {
    const paths = Array.from(fileList, file => file.webkitRelativePath).filter(Boolean);
    const byFolder = new Map();
    const projects = [];
    for (const path of paths) {
      if (!path.toLowerCase().endsWith('.kicad_pro'))
        continue;
      const folder = dirname(path);
      if (!byFolder.has(folder))
        byFolder.set(folder, []);
      const key = crypto.randomUUID?.() ||
          Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join('-');
      const project =
          {id: 'local-' + key, name: basename(path).slice(0, -10), manifest: path, files: []};
      byFolder.get(folder).push(project);
      projects.push(project);
    }
    for (const path of paths) {
      const type = kindOf(path);
      if (!type)
        continue;
      let folder = dirname(path);
      while (folder && !byFolder.has(folder))
        folder = dirname(folder);
      // Files in a nested project belong to the nearest project directory.
      const roots = byFolder.get(folder) || [];
      const nativeDocument = type[0] === 'sch' || type[0] === 'board';
      const stem = basename(path).replace(/\.[^.]+$/, '');
      const matchingRoots = roots.length > 1 && dirname(path) === folder && nativeDocument ?
          roots.filter(p => basename(p.manifest).slice(0, -10) === stem) :
          [];
      for (const project of matchingRoots.length ? matchingRoots : roots) {
        project.files.push({path: path.slice(folder.length + (folder ? 1 : 0))});
      }
    }
    for (const project of projects)
      project.files.sort((a, b) => a.path.localeCompare(b.path));
    return projects.sort((a, b) => a.manifest.localeCompare(b.manifest));
  }
  const storageKey = 'kicad-workbench.workspace.v1';
  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (!saved || !Array.isArray(saved.projects))
        return null;
      const projects = [];
      for (const record of saved.projects) {
        const example = examples.find(p => p.id === record.id);
        if (example) {
          projects.push(
              {...example, name: typeof record.name === 'string' ? record.name : example.name});
          continue;
        }
        if (!/^local-[a-z\d-]+$/.test(record.id) || typeof record.name !== 'string' ||
            typeof record.manifest !== 'string' || !Array.isArray(record.files))
          continue;
        const files = record.files.filter(f => typeof f?.path === 'string' && kindOf(f.path))
                          .map(f => ({path: f.path}));
        projects.push({id: record.id, name: record.name, manifest: record.manifest, files});
      }
      return {...saved, projects};
    } catch {
      return null;
    }
  }
  function persist(projects, tabs, active, folded) {
    const records = Array.from(
        projects,
        ({id, name, manifest, files}) =>
            id.startsWith('local-') ? {id, name, manifest, files} : {id, name});
    try {
      localStorage.setItem(
          storageKey, JSON.stringify({projects: records, tabs, active, folded: [...folded]}));
    } catch { /* The open workspace is also usable in memory. */
    }
  }
  return {examples, documents, fromDirectory, dirname, kindOf, restore, persist};
})();
