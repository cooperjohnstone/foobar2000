"""Beat project pipeline: new beats, versioned mixes and masters, FLAC publishing.

Project layout (one folder per beat inside projects_dir):

    <id>/setups/<id>_mix_<sr>_vNN.flp      FL Studio mix sessions
    <id>/setups/<id>_master_<sr>_vNN.rpp   REAPER mastering sessions
    <id>/mix/vNN/                          mix bounces for mix version NN
    <id>/master/vNN/                       master renders for master version NN
    <id>/notes.txt                         BPM / key / changelog

Commands (global options go before the command):

    beats.py new [name]               create a project from the template
    beats.py mix <path>               next mix version: copies the latest .flp
    beats.py master <path>            next master version: copies the latest .rpp,
                                      points it at the newest mix and renders into master/vNN
    beats.py publish <path> [--kind mix|master]
                                      convert a render to FLAC in the library
    beats.py tidy <path>              move renders saved in setups/ into their version folder

<path> is anything inside a project: the project folder, a session or a render.
If <path> is a render, master and publish use that file instead of the latest one.

Options: --gui shows dialogs (used by foobar Run services), --log FILE writes the
output to FILE (used by the Project Manager panel), --no-open skips opening the DAW.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "beats_config.json")

DEFAULTS = {
    "projects_dir": r"O:\beats\projects",
    "template_dir": r"O:\beats\projects\_template",
    "mix_template": r"O:\beats\projects\_template\setups\mix_template.flp",
    "master_template": r"O:\beats\projects\_template\setups\master_template.rpp",
    "library_mixes": r"O:\beats\library\mixes",
    "library_masters": r"O:\beats\library\masters",
    "default_samplerate": 48000,
    "artist": "",
    "python": "python.exe",
    "ffmpeg": r"C:\Applications\ffmpeg\ffmpeg.exe",
    "reaper": r"C:\Program Files\REAPER (x64)\reaper.exe",
    "open_after_create": True,
}

KINDS = ("mix", "master")
SESSION_EXT = {"mix": ".flp", "master": ".rpp"}
AUDIO_EXT = (".wav", ".flac", ".aif", ".aiff", ".mp3")
PROJECT_DIRS = ("audio", "samples", "stems", "setups", "mix", "master")
NAME_RE = re.compile(r"^(?P<id>.+?)_(?P<kind>mix|master)_(?P<sr>\d+)_v(?P<ver>\d+)$", re.I)
VERSION_DIR_RE = re.compile(r"^v(\d+)$", re.I)
INVALID_NAME_RE = re.compile(r'[\\/:*?"<>|]')
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

MESSAGES = []
STATE = {"opened": False}


class BeatsError(Exception):
    pass


def say(text):
    MESSAGES.append(text)


def load_config():
    cfg = dict(DEFAULTS)
    if os.path.exists(CONFIG_PATH):
        with open(CONFIG_PATH, encoding="utf-8") as f:
            cfg.update(json.load(f))
    return cfg


def same_path(a, b):
    return os.path.normcase(os.path.normpath(a)) == os.path.normcase(os.path.normpath(b))


def is_inside(path, folder):
    path = os.path.normcase(os.path.normpath(path))
    folder = os.path.normcase(os.path.normpath(folder))
    return path.startswith(folder + os.sep)


# --------------------------------------------------------------------------- project


class Project:
    def __init__(self, root, cfg):
        self.root = os.path.normpath(root)
        self.id = os.path.basename(self.root)
        self.cfg = cfg

    def path(self, *parts):
        return os.path.join(self.root, *parts)

    def file_name(self, kind, sr, version):
        return "{}_{}_{}_v{:02d}".format(self.id, kind, sr, version)

    def sessions(self, kind):
        """[(version, samplerate, path)] of the kind's DAW sessions in setups/, oldest first."""
        setups = self.path("setups")
        found = []
        if os.path.isdir(setups):
            for name in os.listdir(setups):
                stem, ext = os.path.splitext(name)
                match = NAME_RE.match(stem)
                if ext.lower() == SESSION_EXT[kind] and match and match.group("kind").lower() == kind:
                    found.append((int(match.group("ver")), int(match.group("sr")), os.path.join(setups, name)))
        found.sort()
        return found

    def version_dirs(self, kind):
        """{version: folder} for kind/vNN folders."""
        base = self.path(kind)
        found = {}
        if os.path.isdir(base):
            for name in os.listdir(base):
                match = VERSION_DIR_RE.match(name)
                if match and os.path.isdir(os.path.join(base, name)):
                    found[int(match.group(1))] = os.path.join(base, name)
        return found

    def version_dir(self, kind, version):
        folder = self.version_dirs(kind).get(version) or self.path(kind, "v{:02d}".format(version))
        os.makedirs(folder, exist_ok=True)
        return folder

    def renders(self, kind, version):
        """Audio files in kind/vNN, the most likely final render first."""
        folder = self.version_dirs(kind).get(version)
        if not folder:
            return []
        files = [os.path.join(folder, n) for n in os.listdir(folder) if n.lower().endswith(AUDIO_EXT)]

        def rank(path):
            stem = os.path.splitext(os.path.basename(path))[0]
            match = NAME_RE.match(stem)
            named = bool(match and int(match.group("ver")) == version and match.group("kind").lower() == kind)
            is_wav = path.lower().endswith(".wav")
            return (not named, not is_wav, -os.path.getmtime(path))

        return sorted(files, key=rank)

    def latest_render(self, kind):
        """(version, path) of the newest version that has a render, or None."""
        for version in sorted(self.version_dirs(kind), reverse=True):
            files = self.renders(kind, version)
            if files:
                return version, files[0]
        return None

    def next_version(self, kind):
        used = [v for v, _, _ in self.sessions(kind)] + list(self.version_dirs(kind))
        return max(used, default=0) + 1

    def render_location(self, path):
        """(kind, version) if path is inside kind/vNN of this project."""
        for kind in KINDS:
            for version, folder in self.version_dirs(kind).items():
                if is_inside(path, folder):
                    return kind, version
        return None

    def log(self, text):
        notes = self.path("notes.txt")
        if not os.path.exists(notes):
            write_notes(notes, self.id)
        with open(notes, "a", encoding="utf-8") as f:
            f.write("{}  {}\n".format(datetime.date.today().isoformat(), text))


def write_notes(path, project_id):
    with open(path, "w", encoding="utf-8") as f:
        f.write("{}\n\nBPM:\nKey:\n\nChangelog\n---------\n".format(project_id))


def find_project(path, cfg):
    projects = cfg["projects_dir"]
    current = os.path.normpath(os.path.abspath(path))
    while True:
        parent = os.path.dirname(current)
        if same_path(parent, projects):
            if os.path.basename(current).startswith("_"):
                raise BeatsError("{} is a template, not a project.".format(current))
            return Project(current, cfg)
        if parent == current:
            raise BeatsError("{}\nis not inside a project in {}".format(path, projects))
        current = parent


def suggest_name(cfg):
    highest = 0
    if os.path.isdir(cfg["projects_dir"]):
        for name in os.listdir(cfg["projects_dir"]):
            match = re.match(r"\d+", name)
            if match:
                highest = max(highest, int(match.group(0)))
    return str(highest + 1)


# --------------------------------------------------------------------------- audio


def wav_info(path):
    """dict(samplerate, bits, float, seconds) from a RIFF/RF64 WAVE header, or None."""
    try:
        with open(path, "rb") as f:
            size_on_disk = os.fstat(f.fileno()).st_size
            head = f.read(12)
            if len(head) < 12 or head[:4] not in (b"RIFF", b"RF64") or head[8:12] != b"WAVE":
                return None
            fmt = None
            ds64_data = None
            while True:
                chunk = f.read(8)
                if len(chunk) < 8:
                    return None
                cid, size = chunk[:4], struct.unpack("<I", chunk[4:])[0]
                if cid == b"data":
                    if size == 0xFFFFFFFF and ds64_data:
                        size = ds64_data
                    size = min(size, size_on_disk - f.tell())
                    break
                body = f.read(size + (size & 1))
                if cid == b"fmt ":
                    tag, channels, rate, _, align, bits = struct.unpack("<HHIIHH", body[:16])
                    if tag == 0xFFFE and len(body) >= 26:
                        tag = struct.unpack("<H", body[24:26])[0]
                    fmt = (tag, rate, align, bits)
                elif cid == b"ds64" and len(body) >= 16:
                    ds64_data = struct.unpack("<Q", body[8:16])[0]
            if not fmt or not fmt[1] or not fmt[2]:
                return None
            tag, rate, align, bits = fmt
            return {"samplerate": rate, "bits": bits, "float": tag == 3, "seconds": size / float(rate * align)}
    except (OSError, struct.error):
        return None


def ffprobe_info(path, cfg):
    probe = os.path.join(os.path.dirname(cfg["ffmpeg"]), "ffprobe.exe")
    if not os.path.exists(probe):
        probe = shutil.which("ffprobe")
    if not probe:
        return None
    result = subprocess.run(
        [probe, "-v", "error", "-select_streams", "a:0", "-show_entries",
         "stream=sample_rate,bits_per_raw_sample,bits_per_sample,sample_fmt:format=duration", "-of", "json", path],
        capture_output=True, text=True, creationflags=NO_WINDOW)
    if result.returncode != 0:
        return None
    data = json.loads(result.stdout or "{}")
    stream = (data.get("streams") or [{}])[0]
    bits = int(stream.get("bits_per_raw_sample") or stream.get("bits_per_sample") or 0)
    return {
        "samplerate": int(stream.get("sample_rate") or 0),
        "bits": bits,
        "float": str(stream.get("sample_fmt", "")).startswith(("flt", "dbl")),
        "seconds": float(data.get("format", {}).get("duration") or 0),
    }


def audio_info(path, cfg):
    return wav_info(path) or ffprobe_info(path, cfg) or {}


# --------------------------------------------------------------------------- REAPER project text


def read_rpp(path):
    with open(path, "rb") as f:
        text = f.read().decode("utf-8", errors="surrogateescape")
    newline = "\r\n" if "\r\n" in text else "\n"
    return text.splitlines(), newline


def write_rpp(path, lines, newline):
    with open(path, "wb") as f:
        f.write((newline.join(lines) + newline).encode("utf-8", errors="surrogateescape"))


def rpp_blocks(lines):
    """[(name, start, end, depth)] for every <BLOCK ... > in the project."""
    stack, blocks = [], []
    for i, line in enumerate(lines):
        s = line.strip()
        if s.startswith("<"):
            stack.append((s[1:].split(" ")[0], i))
        elif s == ">" and stack:
            name, start = stack.pop()
            blocks.append((name, start, i, len(stack)))
    return blocks


def rpp_value(line):
    """The value after the key, unquoted."""
    parts = line.strip().split(" ", 1)
    value = parts[1].strip() if len(parts) > 1 else ""
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'`":
        value = value[1:-1]
    return value


def rpp_set(lines, key, value):
    """Replace the first project-level `key ...` line, or add it after the header."""
    for i, line in enumerate(lines):
        if line.strip().split(" ", 1)[0] == key:
            lines[i] = line[: len(line) - len(line.lstrip())] + key + " " + value
            return
    lines.insert(1, "  " + key + " " + value)


def rpp_quote(text):
    return '"{}"'.format(text)


def rpp_source_type(path):
    ext = os.path.splitext(path)[1].lower()
    return {".flac": "FLAC", ".mp3": "MP3"}.get(ext, "WAVE")


def item_lines(indent, media, seconds):
    pad = " " * indent
    return [
        pad + "<ITEM",
        pad + "  POSITION 0",
        pad + "  LENGTH {:.10g}".format(seconds),
        pad + "  NAME " + rpp_quote(os.path.basename(media)),
        pad + "  <SOURCE " + rpp_source_type(media),
        pad + "    FILE " + rpp_quote(media),
        pad + "  >",
        pad + ">",
    ]


def rpp_insert_media(lines, media, seconds):
    """Put the media on the first track (or a new one) at position 0."""
    tracks = [b for b in rpp_blocks(lines) if b[0] == "TRACK" and b[3] == 1]
    if tracks:
        _, start, end, _ = min(tracks, key=lambda b: b[1])
        indent = len(lines[start]) - len(lines[start].lstrip()) + 2
        lines[end:end] = item_lines(indent, media, seconds)
        return
    end = max(i for i, line in enumerate(lines) if line.strip() == ">")
    lines[end:end] = ["  <TRACK", '    NAME "mix"'] + item_lines(4, media, seconds) + ["  >"]


def rpp_repoint_mix(lines, rpp_dir, project, mix, mix_seconds, cfg):
    """Point the item(s) playing an older mix at `mix`. Returns how many were changed."""
    items = []
    for name, start, end, _ in rpp_blocks(lines):
        if name != "ITEM":
            continue
        for i in range(start + 1, end):
            if lines[i].strip().startswith("FILE "):
                path = rpp_value(lines[i])
                if not os.path.isabs(path):
                    path = os.path.normpath(os.path.join(rpp_dir, path))
                items.append((start, end, i, path))
                break
    targets = [it for it in items if is_inside(it[3], project.path("mix"))]
    if not targets and len(items) == 1:
        targets = items  # a single item is the mix, wherever it came from
    changed = 0
    for start, end, file_line, old in targets:
        if same_path(old, mix):
            continue
        indent = lines[file_line][: len(lines[file_line]) - len(lines[file_line].lstrip())]
        lines[file_line] = indent + "FILE " + rpp_quote(mix)
        old_seconds = audio_info(old, cfg).get("seconds") if os.path.exists(old) else None
        for i in range(start + 1, end):
            s = lines[i].strip()
            pad = lines[i][: len(lines[i]) - len(lines[i].lstrip())]
            if s.startswith("LENGTH ") and old_seconds and mix_seconds:
                try:
                    untrimmed = abs(float(s.split()[1]) - old_seconds) < 0.01
                except ValueError:
                    untrimmed = False
                if untrimmed:  # leave trimmed items alone
                    lines[i] = pad + "LENGTH {:.10g}".format(mix_seconds)
            elif s.startswith("NAME ") and rpp_value(s) == os.path.basename(old):
                lines[i] = pad + "NAME " + rpp_quote(os.path.basename(mix))
            elif s.startswith("<"):
                break  # stop at the first sub-block (SOURCE / takes)
        changed += 1
    return changed


# --------------------------------------------------------------------------- helpers


def open_in_daw(path, cfg, enabled):
    if not enabled:
        return
    if path.lower().endswith(".rpp") and os.path.exists(cfg["reaper"]):
        subprocess.Popen([cfg["reaper"], path], close_fds=True)
    else:
        os.startfile(path)
    STATE["opened"] = True
    say("Opened {}".format(os.path.basename(path)))


def template_ignore(cfg):
    skip = {os.path.basename(cfg["mix_template"]).lower(), os.path.basename(cfg["master_template"]).lower()}

    def ignore(_folder, names):
        return [n for n in names if n.lower() in skip]
    return ignore


def ffmpeg_path(cfg):
    if os.path.exists(cfg["ffmpeg"]):
        return cfg["ffmpeg"]
    found = shutil.which("ffmpeg")
    if not found:
        raise BeatsError("ffmpeg not found. Set \"ffmpeg\" in {}".format(CONFIG_PATH))
    return found


# --------------------------------------------------------------------------- commands


def cmd_new(cfg, name, samplerate, open_daw):
    name = (name or "").strip()
    if not name:
        raise BeatsError("No project name given.")
    if INVALID_NAME_RE.search(name) or name.startswith("_") or name.endswith((".", " ")):
        raise BeatsError("'{}' is not a valid project name.".format(name))
    dest = os.path.join(cfg["projects_dir"], name)
    if os.path.exists(dest):
        raise BeatsError("{} already exists.".format(dest))

    if os.path.isdir(cfg["template_dir"]):
        shutil.copytree(cfg["template_dir"], dest, ignore=template_ignore(cfg))
    for folder in PROJECT_DIRS:
        os.makedirs(os.path.join(dest, folder), exist_ok=True)
    project = Project(dest, cfg)
    if not os.path.exists(project.path("notes.txt")):
        write_notes(project.path("notes.txt"), project.id)
    say("Created {}".format(dest))

    sr = samplerate or cfg["default_samplerate"]
    if os.path.exists(cfg["mix_template"]):
        session = project.path("setups", project.file_name("mix", sr, 1) + ".flp")
        shutil.copyfile(cfg["mix_template"], session)
        project.version_dir("mix", 1)
        project.log("created project, mix v01 from template")
        open_in_daw(session, cfg, open_daw)
    else:
        project.log("created project")
        say("Save your FL project as:\nsetups\\{}.flp".format(project.file_name("mix", sr, 1)))
    return project


def cmd_tidy(project, quiet=False):
    moved = 0
    for folder in (project.path("setups"), project.root):
        if not os.path.isdir(folder):
            continue
        for name in os.listdir(folder):
            stem, ext = os.path.splitext(name)
            match = NAME_RE.match(stem)
            src = os.path.join(folder, name)
            if not (match and ext.lower() in AUDIO_EXT and os.path.isfile(src)):
                continue
            dest = os.path.join(project.version_dir(match.group("kind").lower(), int(match.group("ver"))), name)
            if os.path.exists(dest):
                say("Skipped {}: already in {}".format(name, os.path.dirname(dest)))
                continue
            shutil.move(src, dest)
            moved += 1
            say("Moved {} -> {}".format(name, os.path.relpath(dest, project.root)))
    if not quiet and not moved:
        say("Nothing to tidy in {}".format(project.id))
    return moved


def cmd_mix(project, cfg, open_daw):
    cmd_tidy(project, quiet=True)
    sessions = project.sessions("mix")
    version = project.next_version("mix")
    if sessions:
        _, sr, source = sessions[-1]
    elif os.path.exists(cfg["mix_template"]):
        sr, source = cfg["default_samplerate"], cfg["mix_template"]
    else:
        raise BeatsError("No FL session in {}\\setups yet.\nSave your FL project as setups\\{}.flp "
                         "or put a mix_template.flp in the template folder.".format(
                             project.id, project.file_name("mix", cfg["default_samplerate"], 1)))
    session = project.path("setups", project.file_name("mix", sr, version) + ".flp")
    if os.path.exists(session):
        raise BeatsError("{} already exists.".format(session))
    shutil.copyfile(source, session)
    folder = project.version_dir("mix", version)
    project.log("mix v{:02d}: new session from {}".format(version, os.path.basename(source)))
    say("Mix v{:02d}: {}\nBounce to {}".format(version, os.path.basename(session), folder))
    open_in_daw(session, cfg, open_daw)


def cmd_master(project, cfg, source_path, open_daw):
    cmd_tidy(project, quiet=True)
    location = project.render_location(source_path) if source_path and os.path.isfile(source_path) else None
    if location and location[0] == "mix" and source_path.lower().endswith(AUDIO_EXT):
        mix_version, mix = location[1], os.path.normpath(source_path)
    else:
        latest = project.latest_render("mix")
        if not latest:
            raise BeatsError("No mix bounce found in {}\\mix\\vNN\\.\nBounce your mix there first.".format(project.id))
        mix_version, mix = latest
    info = audio_info(mix, cfg)
    seconds = info.get("seconds") or 0
    sr = info.get("samplerate") or cfg["default_samplerate"]

    version = project.next_version("master")
    session = project.path("setups", project.file_name("master", sr, version) + ".rpp")
    if os.path.exists(session):
        raise BeatsError("{} already exists.".format(session))

    sessions = project.sessions("master")
    if sessions:
        previous = sessions[-1][2]
        lines, newline = read_rpp(previous)
        if not rpp_repoint_mix(lines, os.path.dirname(previous), project, mix, seconds, cfg):
            say("Note: could not tell which item is the mix in {}; it was left as is.".format(
                os.path.basename(previous)))
        origin = os.path.basename(previous)
    else:
        if os.path.exists(cfg["master_template"]):
            lines, newline = read_rpp(cfg["master_template"])
            origin = "template"
        else:
            lines, newline = ['<REAPER_PROJECT 0.1 "7.0" 0', ">"], "\r\n"
            origin = "empty project"
        rpp_set(lines, "SAMPLERATE", "{} 1 0".format(sr))
        rpp_insert_media(lines, mix, seconds)

    out_dir = project.version_dir("master", version)
    rpp_set(lines, "RENDER_FILE", rpp_quote(out_dir))
    rpp_set(lines, "RENDER_PATTERN", "$project")
    write_rpp(session, lines, newline)

    project.log("master v{:02d}: from mix v{:02d} ({})".format(version, mix_version, origin))
    say("Master v{:02d} uses mix v{:02d}\nRenders to {}".format(version, mix_version, out_dir))
    open_in_daw(session, cfg, open_daw)


def cmd_publish(project, cfg, source_path, kind):
    cmd_tidy(project, quiet=True)
    location = project.render_location(source_path) if source_path and os.path.isfile(source_path) else None
    if location and source_path.lower().endswith(AUDIO_EXT):
        (kind, version), source = location, os.path.normpath(source_path)
    else:
        latest = project.latest_render(kind)
        if not latest:
            raise BeatsError("No {} render found in {}\\{}\\vNN\\.".format(kind, project.id, kind))
        version, source = latest

    info = audio_info(source, cfg)
    sr = info.get("samplerate") or cfg["default_samplerate"]
    library = cfg["library_masters" if kind == "master" else "library_mixes"]
    os.makedirs(library, exist_ok=True)
    name = project.file_name(kind, sr, version)
    out = os.path.join(library, name + ".flac")
    temp = out + ".part"

    if info.get("bits") == 16 and not info.get("float"):
        sample_args = ["-sample_fmt", "s16"]
    else:
        sample_args = ["-sample_fmt", "s32", "-bits_per_raw_sample", "24"]
    tags = {
        "title": name,
        "album": "Masters" if kind == "master" else "Mixes",
        "date": datetime.date.today().isoformat(),
        "comment": source,
    }
    if cfg.get("artist"):
        tags["artist"] = cfg["artist"]
    command = [ffmpeg_path(cfg), "-hide_banner", "-loglevel", "error", "-y", "-i", source,
               "-map", "0:a:0", "-map_metadata", "-1", "-c:a", "flac", "-compression_level", "8"] + sample_args
    for key, value in tags.items():
        command += ["-metadata", "{}={}".format(key, value)]
    command += ["-f", "flac", temp]

    result = subprocess.run(command, capture_output=True, text=True, creationflags=NO_WINDOW)
    if result.returncode != 0:
        if os.path.exists(temp):
            os.remove(temp)
        raise BeatsError("ffmpeg failed on {}:\n{}".format(source, result.stderr.strip()))
    os.replace(temp, out)
    project.log("published {} v{:02d} -> {}".format(kind, version, out))
    say("Published {} v{:02d}\n{}".format(kind, version, out))


# --------------------------------------------------------------------------- run services helpers


def first_run(key, seconds=10):
    """False if the same command ran in the last few seconds.

    foobar Run services can start one process per selected track; this keeps a
    multi-track selection from creating several versions at once.
    """
    lock = os.path.join(tempfile.gettempdir(), "beats_{}.lock".format(hashlib.md5(key.encode()).hexdigest()))
    for _ in range(2):
        try:
            os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            return True
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(lock) < seconds:
                    return False
                os.remove(lock)
            except OSError:
                return False
    return False


def tk_root():
    import tkinter
    root = tkinter.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    return root


def gui_ask(title, prompt, initial):
    from tkinter import simpledialog
    root = tk_root()
    try:
        return simpledialog.askstring(title, prompt, initialvalue=initial, parent=root)
    finally:
        root.destroy()


def gui_message(title, text, error):
    from tkinter import messagebox
    root = tk_root()
    try:
        (messagebox.showerror if error else messagebox.showinfo)(title, text, parent=root)
    finally:
        root.destroy()


# --------------------------------------------------------------------------- main


def run(args, cfg):
    open_daw = cfg.get("open_after_create", True) and not args.no_open
    if args.command == "new":
        name = args.name
        if not name and args.gui:
            name = gui_ask("New beat", "Project name:", suggest_name(cfg))
            if name is None:
                return False
        cmd_new(cfg, name, args.sr, open_daw)
        return True

    project = find_project(args.path, cfg)
    if args.gui and not first_run(args.command + "|" + project.root.lower()):
        return False
    if args.command == "mix":
        cmd_mix(project, cfg, open_daw)
    elif args.command == "master":
        cmd_master(project, cfg, args.path, open_daw)
    elif args.command == "publish":
        cmd_publish(project, cfg, args.path, args.kind)
    elif args.command == "tidy":
        cmd_tidy(project)
    return True


def main(argv=None):
    parser = argparse.ArgumentParser(description="Beat project pipeline")
    parser.add_argument("--gui", action="store_true", help="show dialogs (foobar Run services)")
    parser.add_argument("--log", help="write output to this file")
    parser.add_argument("--no-open", action="store_true", help="don't open the DAW")
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("new", help="create a project")
    p.add_argument("name", nargs="?")
    p.add_argument("--sr", type=int, help="sample rate for the first session name")
    for name in ("mix", "master", "tidy"):
        sub.add_parser(name).add_argument("path")
    p = sub.add_parser("publish", help="convert a render to FLAC in the library")
    p.add_argument("path")
    p.add_argument("--kind", choices=KINDS, default="master")
    args = parser.parse_args(argv)

    code, shown = 0, True
    try:
        shown = run(args, load_config())
    except BeatsError as e:
        say(str(e))
        code = 1
    except Exception:
        say(traceback.format_exc())
        code = 2

    output = "\n".join(MESSAGES)
    if output:
        print(output)
    if args.log:
        with open(args.log, "w", encoding="utf-8") as f:
            f.write(output + "\n")
    if args.gui and shown is not False and output and (code or not STATE["opened"]):
        gui_message("Beats: " + args.command, output, error=bool(code))
    return code


if __name__ == "__main__":
    sys.exit(main())
