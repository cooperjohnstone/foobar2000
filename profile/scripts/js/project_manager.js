// Project Manager panel (Spider Monkey Panel)
// Shows the mix and master versions of a beat project and runs the pipeline in
// scripts\python\beats.py: new beat, new mix/master version, publish FLACs.
//
// The project follows the selected / playing track when it lives in projects_dir,
// or pick one by clicking the project name.
// Double-click: sessions open in FL Studio / REAPER, renders play in foobar,
// version rows open their folder. Right-click for more.
// Paths come from scripts\python\beats_config.json (shared with beats.py).

'use strict';

const TITLE = 'Project Manager';
const SCRIPTS = fb.ProfilePath + 'scripts\\';
const BEATS_PY = SCRIPTS + 'python\\beats.py';
const CONFIG_PATH = SCRIPTS + 'python\\beats_config.json';
const LOG_PATH = SCRIPTS + 'temp\\beats_panel.log';
const PLAYLIST_NAME = 'Project Manager';
const KINDS = ['mix', 'master'];
const SESSION_EXT = { mix: '.flp', master: '.rpp' };
const AUDIO_RE = /\.(wav|flac|aif|aiff|mp3)$/i;
const NAME_RE = /^(.+?)_(mix|master)_(\d+)_v(\d+)$/i;
const VERSION_DIR_RE = /^v(\d+)$/i;
const DEFAULT_CONFIG = {
    projects_dir: 'O:\\beats\\projects',
    library_mixes: 'O:\\beats\\library\\mixes',
    library_masters: 'O:\\beats\\library\\masters',
    python: 'python.exe',
};

const DT_LEFT = 0x0, DT_CENTER = 0x1, DT_RIGHT = 0x2, DT_VCENTER = 0x4, DT_SINGLELINE = 0x20,
    DT_NOPREFIX = 0x800, DT_END_ELLIPSIS = 0x8000, DT_WORDBREAK = 0x10;
const TEXT_LINE = DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS;
const MF_STRING = 0x0, MF_GRAYED = 0x1, MF_CHECKED = 0x8;
const IDC_ARROW = 32512, IDC_HAND = 32649;
const VK_SHIFT = 0x10;

function RGB(r, g, b) { return (0xff000000 | (r << 16) | (g << 8) | b); }
const C = {
    bg: RGB(30, 30, 30), header: RGB(37, 37, 37), line: RGB(55, 55, 55),
    text: RGB(220, 220, 220), dim: RGB(150, 150, 150), faint: RGB(100, 100, 100),
    hover: RGB(44, 44, 44), selected: RGB(52, 62, 78),
    btn: RGB(52, 52, 52), btnHover: RGB(70, 70, 70), btnBorder: RGB(82, 82, 82),
    mix: RGB(120, 200, 255), master: RGB(255, 180, 90), published: RGB(120, 220, 140),
};
const F = {
    title: gdi.Font('Segoe UI', 16, 1), sub: gdi.Font('Segoe UI', 11),
    section: gdi.Font('Segoe UI', 12, 1), version: gdi.Font('Segoe UI', 12, 1),
    file: gdi.Font('Segoe UI', 12), small: gdi.Font('Segoe UI', 10), btn: gdi.Font('Segoe UI', 11),
    tag: gdi.Font('Consolas', 9, 1),
};
const HEADER_H = 52, FOOTER_H = 22, BTN_H = 26, PAD = 10;

const FSO = new ActiveXObject('Scripting.FileSystemObject');
const WSH = new ActiveXObject('WScript.Shell');

let cfg = loadConfig();
let projectDir = window.GetProperty('PM.last_project', '');
let follow = window.GetProperty('PM.follow_selection', true);
let data = null;
let dataKey = '';
let rows = [];
let contentH = 0;
let scroll = 0;
let bodyTop = HEADER_H;
let buttons = [];
let hoverRow = null;
let hoverBtn = null;
let selectedId = '';
let status = '';
let pendingPlay = -1;
const rppCache = {};
const libCache = {};

// ------------------------------------------------------------------ config & files

function loadConfig() {
    const conf = Object.assign({}, DEFAULT_CONFIG);
    try {
        if (utils.IsFile(CONFIG_PATH)) Object.assign(conf, JSON.parse(utils.ReadTextFile(CONFIG_PATH, 65001)));
    } catch (e) {
        console.log(TITLE + ': could not read ' + CONFIG_PATH + ': ' + e.message);
    }
    conf.projects_dir = conf.projects_dir.replace(/[\\/]+$/, '');
    return conf;
}

function eachItem(collection, fn) {
    for (let e = new Enumerator(collection); !e.atEnd(); e.moveNext()) fn(e.item());
}

function baseName(path) { return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop(); }

function pad2(n) { return n < 10 ? '0' + n : String(n); }

// change marker for caches; never read Folder.Size (it walks the whole tree)
function stamp(item, withSize) {
    try { return String(item.DateLastModified) + (withSize ? '|' + item.Size : ''); } catch (e) { return ''; }
}

function sizeText(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function quote(s) { return '"' + String(s).replace(/\\+$/, '') + '"'; }

// "606_02" from any path inside projects_dir, else ''
function projectFromPath(path) {
    if (!path) return '';
    const root = cfg.projects_dir + '\\';
    const p = path.replace(/\//g, '\\');
    if (p.toLowerCase().indexOf(root.toLowerCase()) !== 0) return '';
    const first = p.substring(root.length).split('\\')[0];
    if (!first || first.charAt(0) === '_') return '';
    return cfg.projects_dir + '\\' + first;
}

function listProjects() {
    const out = [];
    try {
        if (!FSO.FolderExists(cfg.projects_dir)) return out;
        eachItem(FSO.GetFolder(cfg.projects_dir).SubFolders, (f) => {
            if (f.Name.charAt(0) !== '_') out.push(f.Name);
        });
    } catch (e) {
        console.log(TITLE + ': ' + e.message);
    }
    // newest numbers first: 610, 606_02, 606, 605 ...
    const num = (s) => { const m = /^\d+/.exec(s); return m ? parseInt(m[0], 10) : -1; };
    return out.sort((a, b) => (num(b) - num(a)) || (a < b ? 1 : a > b ? -1 : 0));
}

function suggestName() {
    const first = listProjects()[0];
    const m = first ? /^\d+/.exec(first) : null;
    return m ? String(parseInt(m[0], 10) + 1) : '';
}

// ------------------------------------------------------------------ scanning

function libraryNames(kind) {
    const dir = kind === 'mix' ? cfg.library_mixes : cfg.library_masters;
    try {
        if (!FSO.FolderExists(dir)) return [];
        const folder = FSO.GetFolder(dir);
        const key = stamp(folder);
        if (!libCache[kind] || libCache[kind].key !== key || libCache[kind].dir !== dir) {
            const names = [];
            eachItem(folder.Files, (f) => names.push(f.Name.toLowerCase()));
            libCache[kind] = { key, dir, names };
        }
        return libCache[kind].names;
    } catch (e) {
        return [];
    }
}

// mix version a master session plays, from the FILE lines in the .rpp
function masterSource(projectRoot, rppPath, item) {
    const key = stamp(item, true);
    if (!rppCache[rppPath] || rppCache[rppPath].key !== key) {
        let mixVer = null;
        try {
            const text = utils.ReadTextFile(rppPath, 65001);
            const mixDir = (projectRoot + '\\mix\\').toLowerCase();
            const re = /FILE\s+"([^"]+)"/g;
            let m;
            while ((m = re.exec(text))) {
                const p = m[1].toLowerCase();
                const v = /\\mix\\v(\d+)\\/.exec(p);
                if (v && p.indexOf(mixDir) === 0) { mixVer = parseInt(v[1], 10); break; }
            }
        } catch (e) { /* unreadable: no source shown */ }
        rppCache[rppPath] = { key, mixVer };
    }
    return rppCache[rppPath].mixVer;
}

function scanProject(dir) {
    if (!dir) return null;
    try {
        if (!FSO.FolderExists(dir)) return null;
    } catch (e) {
        return null;
    }
    const result = { dir, id: baseName(dir), kinds: { mix: {}, master: {} } };
    const version = (kind, n) => {
        const k = result.kinds[kind];
        if (!k[n]) k[n] = { kind, ver: n, sessions: [], renders: [], dir: '', published: false, fromMix: null };
        return k[n];
    };

    try {
        const setups = dir + '\\setups';
        if (FSO.FolderExists(setups)) {
            eachItem(FSO.GetFolder(setups).Files, (f) => {
                const dot = f.Name.lastIndexOf('.');
                if (dot < 0) return;
                const m = NAME_RE.exec(f.Name.substring(0, dot));
                const kind = m ? m[2].toLowerCase() : '';
                if (!m || f.Name.substring(dot).toLowerCase() !== SESSION_EXT[kind]) return;
                const v = version(kind, parseInt(m[4], 10));
                v.sessions.push({ path: f.Path, name: f.Name, size: f.Size });
                if (kind === 'master') v.fromMix = masterSource(dir, f.Path, f);
            });
        }
        KINDS.forEach((kind) => {
            const kindDir = dir + '\\' + kind;
            if (!FSO.FolderExists(kindDir)) return;
            eachItem(FSO.GetFolder(kindDir).SubFolders, (sub) => {
                const m = VERSION_DIR_RE.exec(sub.Name);
                if (!m) return;
                const v = version(kind, parseInt(m[1], 10));
                v.dir = sub.Path;
                eachItem(sub.Files, (f) => {
                    if (AUDIO_RE.test(f.Name)) v.renders.push({ path: f.Path, name: f.Name, size: f.Size });
                });
                v.renders.sort((a, b) => (a.name < b.name ? -1 : 1));
            });
        });
    } catch (e) {
        console.log(TITLE + ': scan failed: ' + e.message);
    }

    KINDS.forEach((kind) => {
        const names = libraryNames(kind);
        const prefix = (result.id + '_' + kind + '_').toLowerCase();
        Object.keys(result.kinds[kind]).forEach((n) => {
            const v = result.kinds[kind][n];
            if (!v.dir) v.dir = dir + '\\' + kind + '\\v' + pad2(v.ver);
            const suffix = '_v' + pad2(v.ver) + '.flac';
            v.published = names.some((x) => x.indexOf(prefix) === 0 && x.slice(-suffix.length) === suffix);
        });
    });
    return result;
}

function versionsOf(kind) {
    if (!data) return [];
    const k = data.kinds[kind];
    return Object.keys(k).map((n) => k[n]).sort((a, b) => b.ver - a.ver);
}

function latestRender(kind) {
    const v = versionsOf(kind).find((x) => x.renders.length);
    return v ? v.renders[0] : null;
}

function buildRows() {
    rows = [];
    if (data) {
        KINDS.forEach((kind) => {
            const versions = versionsOf(kind);
            rows.push({ type: 'section', kind, h: 30, id: 'section:' + kind });
            if (!versions.length) {
                rows.push({ type: 'hint', kind, h: 22, text: kind === 'mix' ? 'No mix versions yet: "+ Mix"' : 'No masters yet: "+ Master"' });
            }
            versions.forEach((v) => {
                rows.push({ type: 'version', kind, v, h: 26, id: v.dir });
                v.sessions.forEach((f) => rows.push({ type: 'file', role: 'session', kind, v, file: f, h: 22, id: f.path }));
                v.renders.forEach((f) => rows.push({ type: 'file', role: 'render', kind, v, file: f, h: 22, id: f.path }));
                if (!v.renders.length) {
                    rows.push({ type: 'hint', kind, v, h: 22, id: 'hint:' + v.dir,
                        text: kind === 'mix' ? 'not bounced yet (export into setups or mix\\v' + pad2(v.ver) + ')' : 'not rendered yet' });
                }
            });
            rows.push({ type: 'gap', h: 10 });
        });
    }
    let y = 0;
    rows.forEach((r) => { r.y = y; y += r.h; });
    contentH = y;
}

function refresh(force) {
    if (force) cfg = loadConfig();
    const next = scanProject(projectDir);
    const key = JSON.stringify(next);
    if (force || key !== dataKey) {
        data = next;
        dataKey = key;
        buildRows();
        clampScroll();
        window.Repaint();
    }
}

function setProject(dir) {
    if (!dir || dir === projectDir) return;
    projectDir = dir;
    window.SetProperty('PM.last_project', dir);
    scroll = 0;
    selectedId = '';
    status = '';
    refresh(true);
}

function followHandle(handle) {
    if (!follow || !handle) return;
    const p = projectFromPath(fb.TitleFormat('%path%').EvalWithMetadb(handle));
    if (p) setProject(p);
}

// ------------------------------------------------------------------ actions

function runBeats(args, label) {
    try { if (FSO.FileExists(LOG_PATH)) FSO.DeleteFile(LOG_PATH); } catch (e) { /* stale log is fine */ }
    // through cmd so Python's own errors (missing interpreter, crashes) land in the log too
    const inner = [cfg.python, BEATS_PY].concat(args).map(quote).join(' ');
    const command = 'cmd.exe /s /c "set PYTHONIOENCODING=utf-8&& ' + inner + ' > ' + quote(LOG_PATH) + ' 2>&1"';
    let code;
    window.SetCursor(32514); // IDC_WAIT
    try {
        code = WSH.Run(command, 0, true);
    } catch (e) {
        fb.ShowPopupMessage('Could not run:\n' + command + '\n\n' + e.message, TITLE);
        return false;
    }
    const out = utils.IsFile(LOG_PATH) ? utils.ReadTextFile(LOG_PATH, 65001).trim() : '';
    if (code !== 0) {
        fb.ShowPopupMessage(out || ('Exit code ' + code + '\n' + command), TITLE + ': ' + label + ' failed');
        status = label + ' failed';
    } else {
        status = out.split(/\r?\n/).filter((l) => l.trim())[0] || label + ' done';
    }
    refresh(true);
    return code === 0;
}

function newBeat() {
    let name;
    try {
        name = utils.InputBox(window.ID, 'Project name (folder in ' + cfg.projects_dir + '):', TITLE + ': New beat', suggestName(), true);
    } catch (e) {
        return; // cancelled
    }
    name = (name || '').trim();
    if (!name) return;
    if (runBeats(['new', name], 'New beat')) setProject(cfg.projects_dir + '\\' + name);
}

function shellOpen(path) {
    try {
        new ActiveXObject('Shell.Application').ShellExecute(path, '', '', 'open', 1);
    } catch (e) {
        fb.ShowPopupMessage('Could not open ' + path + '\n' + e.message, TITLE);
    }
}

function showInExplorer(path) { WSH.Run('explorer.exe /select,' + quote(path), 1, false); }

function openFolder(path) {
    if (!FSO.FolderExists(path)) { status = 'Folder does not exist yet: ' + path; window.Repaint(); return; }
    WSH.Run('explorer.exe ' + quote(path), 1, false);
}

function playPaths(paths, append) {
    if (!paths.length) return;
    const idx = plman.FindOrCreatePlaylist(PLAYLIST_NAME, true);
    if (!append) {
        plman.ClearPlaylist(idx);
        pendingPlay = idx;
    }
    plman.AddLocations(idx, paths);
    status = (append ? 'Added ' : 'Playing ') + paths.length + ' file' + (paths.length > 1 ? 's' : '');
    window.Repaint();
}

function compareVersions(kind) {
    playPaths(versionsOf(kind).filter((v) => v.renders.length).map((v) => v.renders[0].path), false);
}

// ------------------------------------------------------------------ menus

function projectMenu(x, y) {
    const menu = window.CreatePopupMenu();
    const projects = listProjects();
    if (!projects.length) menu.AppendMenuItem(MF_GRAYED, 1, 'No projects in ' + cfg.projects_dir);
    projects.slice(0, 60).forEach((name, i) => {
        menu.AppendMenuItem(MF_STRING | (data && data.id === name ? MF_CHECKED : 0), 1000 + i, name);
    });
    menu.AppendMenuSeparator();
    menu.AppendMenuItem(MF_STRING, 2, 'New beat...');
    const id = menu.TrackPopupMenu(x, y);
    if (id >= 1000) setProject(cfg.projects_dir + '\\' + projects[id - 1000]);
    else if (id === 2) newBeat();
}

function panelMenu(x, y) {
    const has = !!data;
    const menu = window.CreatePopupMenu();
    menu.AppendMenuItem(MF_STRING, 1, 'New beat...');
    menu.AppendMenuItem(MF_STRING, 2, 'Switch project...');
    menu.AppendMenuSeparator();
    menu.AppendMenuItem(has ? MF_STRING : MF_GRAYED, 3, 'Open project folder');
    menu.AppendMenuItem(has ? MF_STRING : MF_GRAYED, 4, 'Open notes.txt');
    menu.AppendMenuItem(has ? MF_STRING : MF_GRAYED, 5, 'Tidy renders (move exports out of setups)');
    menu.AppendMenuItem(MF_STRING, 6, 'Refresh');
    menu.AppendMenuSeparator();
    menu.AppendMenuItem(MF_STRING, 7, 'Open library: masters');
    menu.AppendMenuItem(MF_STRING, 8, 'Open library: mixes');
    menu.AppendMenuSeparator();
    menu.AppendMenuItem(MF_STRING | (follow ? MF_CHECKED : 0), 9, 'Follow selected track');
    menu.AppendMenuItem(MF_STRING, 10, 'Edit config');
    const id = menu.TrackPopupMenu(x, y);
    switch (id) {
        case 1: newBeat(); break;
        case 2: projectMenu(x, y); break;
        case 3: openFolder(data.dir); break;
        case 4: shellOpen(data.dir + '\\notes.txt'); break;
        case 5: runBeats(['tidy', data.dir], 'Tidy'); break;
        case 6: refresh(true); break;
        case 7: openFolder(cfg.library_masters); break;
        case 8: openFolder(cfg.library_mixes); break;
        case 9: follow = !follow; window.SetProperty('PM.follow_selection', follow); break;
        case 10: WSH.Run('notepad.exe ' + quote(CONFIG_PATH), 1, false); break;
    }
}

function rowMenu(row, x, y) {
    const menu = window.CreatePopupMenu();
    const kindName = row.kind === 'mix' ? 'mix' : 'master';
    const hasMix = !!latestRender('mix');
    const hasKindRender = !!latestRender(row.kind);
    if (row.type === 'file' && row.role === 'render') {
        menu.AppendMenuItem(MF_STRING, 1, 'Play');
        menu.AppendMenuItem(MF_STRING, 2, 'Add to "' + PLAYLIST_NAME + '" playlist');
        menu.AppendMenuSeparator();
        menu.AppendMenuItem(MF_STRING, 3, 'Publish this ' + kindName + ' (FLAC to library)');
        if (row.kind === 'mix') menu.AppendMenuItem(MF_STRING, 4, 'New master from this mix');
        menu.AppendMenuSeparator();
        menu.AppendMenuItem(MF_STRING, 5, 'Open with default app');
        menu.AppendMenuItem(MF_STRING, 6, 'Show in Explorer');
    } else if (row.type === 'file') {
        menu.AppendMenuItem(MF_STRING, 7, row.kind === 'mix' ? 'Open in FL Studio' : 'Open in REAPER');
        menu.AppendMenuItem(MF_STRING, 6, 'Show in Explorer');
    } else if (row.type === 'version' || row.type === 'hint') {
        menu.AppendMenuItem(row.v ? MF_STRING : MF_GRAYED, 8, 'Open v' + (row.v ? pad2(row.v.ver) : '') + ' folder');
        if (row.v && row.v.renders.length) menu.AppendMenuItem(MF_STRING, 9, 'Publish v' + pad2(row.v.ver));
    } else if (row.type === 'section') {
        menu.AppendMenuItem(versionsOf(row.kind).length ? MF_STRING : MF_GRAYED, 10, 'Compare versions (play latest render of each)');
        menu.AppendMenuSeparator();
        menu.AppendMenuItem(row.kind === 'master' && !hasMix ? MF_GRAYED : MF_STRING, 11, 'New ' + kindName + ' version');
        menu.AppendMenuItem(hasKindRender ? MF_STRING : MF_GRAYED, 12, 'Publish latest ' + kindName);
        menu.AppendMenuItem(MF_STRING, 13, 'Open ' + kindName + ' folder');
    }
    const id = menu.TrackPopupMenu(x, y);
    const path = row.file ? row.file.path : '';
    switch (id) {
        case 1: playPaths([path], false); break;
        case 2: playPaths([path], true); break;
        case 3: runBeats(['publish', path], 'Publish'); break;
        case 4: runBeats(['master', path], 'New master'); break;
        case 5: shellOpen(path); break;
        case 6: showInExplorer(path); break;
        case 7: shellOpen(path); break;
        case 8: openFolder(row.v.dir); break;
        case 9: runBeats(['publish', row.v.renders[0].path], 'Publish'); break;
        case 10: compareVersions(row.kind); break;
        case 11: runBeats([row.kind, data.dir], 'New ' + kindName); break;
        case 12: runBeats(['publish', data.dir, '--kind', row.kind], 'Publish ' + kindName); break;
        case 13: openFolder(data.dir + '\\' + row.kind); break;
    }
}

function activate(row) {
    if (row.type === 'file' && row.role === 'render') playPaths([row.file.path], false);
    else if (row.type === 'file') { status = 'Opening ' + row.file.name; shellOpen(row.file.path); window.Repaint(); }
    else if (row.v) openFolder(row.v.dir);
}

// ------------------------------------------------------------------ toolbar

function toolbarButtons() {
    const has = !!data;
    return [
        { id: 'new', label: 'New Beat', enabled: true, run: newBeat },
        { id: 'mix', label: '+ Mix', enabled: has, run: () => runBeats(['mix', data.dir], 'New mix') },
        { id: 'master', label: '+ Master', enabled: has && !!latestRender('mix'), run: () => runBeats(['master', data.dir], 'New master') },
        { id: 'pubmix', label: 'Publish Mix', enabled: has && !!latestRender('mix'), run: () => runBeats(['publish', data.dir, '--kind', 'mix'], 'Publish mix') },
        { id: 'pubmaster', label: 'Publish Master', enabled: has && !!latestRender('master'), run: () => runBeats(['publish', data.dir, '--kind', 'master'], 'Publish master') },
        { id: 'folder', label: 'Folder', enabled: has, run: () => openFolder(data.dir) },
    ];
}

function layoutToolbar(gr) {
    const list = toolbarButtons();
    let x = PAD;
    let y = HEADER_H + 6;
    list.forEach((b) => {
        const w = Math.ceil(gr.CalcTextWidth(b.label, F.btn)) + 22;
        if (x + w > window.Width - PAD && x > PAD) { x = PAD; y += BTN_H + 6; }
        b.x = x; b.y = y; b.w = w; b.h = BTN_H;
        x += w + 6;
    });
    buttons = list;
    bodyTop = y + BTN_H + 10;
}

// ------------------------------------------------------------------ painting

function clampScroll() {
    const visible = window.Height - bodyTop - FOOTER_H;
    scroll = Math.max(0, Math.min(scroll, Math.max(0, contentH - visible)));
}

function drawTag(gr, x, y, h, text, color) {
    const w = 34;
    gr.FillSolidRect(x, y + 4, w, h - 8, RGB(48, 48, 48));
    gr.GdiDrawText(text, F.tag, color, x, y, w, h, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    return w;
}

function drawPill(gr, xRight, y, h, text, color) {
    const w = Math.ceil(gr.CalcTextWidth(text, F.small)) + 14;
    const x = xRight - w;
    gr.DrawRoundRect(x, y + 4, w, h - 9, 4, 4, 1, color);
    gr.GdiDrawText(text, F.small, color, x, y + 4, w, h - 9, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    return w + 6;
}

function drawRow(gr, r, y, w) {
    const kindColor = r.kind === 'mix' ? C.mix : C.master;
    if (r.id && r.id === selectedId) gr.FillSolidRect(0, y, w, r.h, C.selected);
    else if (r === hoverRow && r.type !== 'gap') gr.FillSolidRect(0, y, w, r.h, C.hover);

    if (r.type === 'section') {
        const count = versionsOf(r.kind).length;
        gr.GdiDrawText(r.kind.toUpperCase(), F.section, kindColor, PAD, y, w - PAD * 2, r.h, TEXT_LINE);
        gr.GdiDrawText(count + ' version' + (count === 1 ? '' : 's'), F.small, C.faint, PAD, y, w - PAD * 2, r.h, TEXT_LINE | DT_RIGHT);
        gr.DrawLine(PAD, y + r.h - 3, w - PAD, y + r.h - 3, 1, C.line);
    } else if (r.type === 'version') {
        let right = w - PAD;
        if (r.v.published) right -= drawPill(gr, right, y, r.h, 'published', C.published);
        if (r.kind === 'master' && r.v.fromMix !== null) right -= drawPill(gr, right, y, r.h, 'mix v' + pad2(r.v.fromMix), C.mix);
        gr.GdiDrawText('v' + pad2(r.v.ver), F.version, kindColor, PAD + 6, y, right - PAD - 6, r.h, TEXT_LINE);
    } else if (r.type === 'file') {
        const ext = r.file.name.split('.').pop().toUpperCase();
        const x = PAD + 22;
        const tagW = drawTag(gr, x, y, r.h, ext, r.role === 'render' ? C.published : kindColor);
        const sizeW = 70;
        gr.GdiDrawText(sizeText(r.file.size), F.small, C.faint, w - PAD - sizeW, y, sizeW, r.h, TEXT_LINE | DT_RIGHT);
        gr.GdiDrawText(r.file.name, F.file, C.text, x + tagW + 8, y, w - (x + tagW + 8) - sizeW - PAD, r.h, TEXT_LINE);
    } else if (r.type === 'hint') {
        gr.GdiDrawText(r.text, F.small, C.faint, PAD + 22, y, w - PAD * 2 - 22, r.h, TEXT_LINE);
    }
}

function on_paint(gr) {
    const w = window.Width;
    const h = window.Height;
    gr.FillSolidRect(0, 0, w, h, C.bg);
    layoutToolbar(gr);
    clampScroll();

    // body first, then the fixed header/toolbar/footer paint over anything that scrolled under them
    if (data) {
        const bottom = h - FOOTER_H;
        rows.forEach((r) => {
            const y = bodyTop + r.y - scroll;
            if (y + r.h > bodyTop && y < bottom) drawRow(gr, r, y, w);
        });
        const visible = bottom - bodyTop;
        if (contentH > visible && visible > 0) {
            const thumb = Math.max(24, visible * visible / contentH);
            const top = bodyTop + (visible - thumb) * scroll / (contentH - visible);
            gr.FillSolidRect(w - 4, top, 3, thumb, C.btnBorder);
        }
    } else {
        const msg = projectDir
            ? 'Project folder not found:\n' + projectDir
            : 'No project selected.\n\nSelect or play a track inside\n' + cfg.projects_dir + '\nor click the title to pick a project.';
        gr.GdiDrawText(msg, F.file, C.dim, PAD, bodyTop + PAD, w - PAD * 2, h - bodyTop - FOOTER_H - PAD, DT_LEFT | DT_WORDBREAK | DT_NOPREFIX);
    }

    gr.FillSolidRect(0, 0, w, bodyTop, C.header);
    gr.GdiDrawText((data ? data.id : 'Project Manager') + '  \u25BE', F.title, C.text, PAD, 6, w - PAD * 2, 26, TEXT_LINE);
    gr.GdiDrawText(data ? data.dir : cfg.projects_dir, F.sub, C.faint, PAD, 30, w - PAD * 2, 18, TEXT_LINE);
    buttons.forEach((b) => {
        const hot = b === hoverBtn && b.enabled;
        gr.FillRoundRect(b.x, b.y, b.w, b.h, 4, 4, hot ? C.btnHover : C.btn);
        gr.DrawRoundRect(b.x, b.y, b.w, b.h, 4, 4, 1, C.btnBorder);
        gr.GdiDrawText(b.label, F.btn, b.enabled ? C.text : C.faint, b.x, b.y, b.w, b.h, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
    });
    gr.DrawLine(0, bodyTop - 1, w, bodyTop - 1, 1, C.line);

    gr.FillSolidRect(0, h - FOOTER_H, w, FOOTER_H, C.header);
    gr.GdiDrawText(status, F.small, C.dim, PAD, h - FOOTER_H, w - PAD * 2, FOOTER_H, TEXT_LINE);
}

// ------------------------------------------------------------------ hit testing & mouse

function rowAt(y) {
    if (!data || y < bodyTop || y >= window.Height - FOOTER_H) return null;
    const cy = y - bodyTop + scroll;
    return rows.find((r) => cy >= r.y && cy < r.y + r.h && r.type !== 'gap') || null;
}

function buttonAt(x, y) {
    return buttons.find((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) || null;
}

function inTitle(x, y) { return y < HEADER_H && y >= 4; }

function on_mouse_move(x, y) {
    const b = buttonAt(x, y);
    const r = b ? null : rowAt(y);
    window.SetCursor((b && b.enabled) || inTitle(x, y) ? IDC_HAND : IDC_ARROW);
    if (b !== hoverBtn || r !== hoverRow) {
        hoverBtn = b;
        hoverRow = r;
        window.Repaint();
    }
}

function on_mouse_leave() {
    if (hoverBtn || hoverRow) {
        hoverBtn = null;
        hoverRow = null;
        window.Repaint();
    }
}

function on_mouse_lbtn_up(x, y) {
    const b = buttonAt(x, y);
    if (b) {
        if (b.enabled) b.run();
        return;
    }
    if (inTitle(x, y)) {
        projectMenu(x, y);
        return;
    }
    const r = rowAt(y);
    selectedId = r && r.id ? r.id : '';
    window.Repaint();
}

function on_mouse_lbtn_dblclk(x, y) {
    const r = rowAt(y);
    if (r) activate(r);
}

function on_mouse_rbtn_up(x, y) {
    if (utils.IsKeyPressed(VK_SHIFT)) return false; // default SMP menu
    const r = rowAt(y);
    if (r) {
        if (r.id) { selectedId = r.id; window.Repaint(); }
        rowMenu(r, x, y);
    } else {
        panelMenu(x, y);
    }
    return true;
}

function on_mouse_wheel(step) {
    const before = scroll;
    scroll -= step * 48;
    clampScroll();
    if (scroll !== before) window.Repaint();
}

function on_size() { window.Repaint(); }

// ------------------------------------------------------------------ foobar callbacks

function on_item_focus_change() { followHandle(fb.GetFocusItem()); }

function on_playback_new_track(handle) { followHandle(handle); }

function on_playlist_items_added(playlistIndex) {
    if (playlistIndex !== pendingPlay) return;
    pendingPlay = -1;
    plman.ActivePlaylist = playlistIndex;
    plman.ExecutePlaylistDefaultAction(playlistIndex, 0);
}

// ------------------------------------------------------------------ start

followHandle(fb.GetFocusItem());
refresh(true);
window.SetInterval(() => refresh(false), 3000);
