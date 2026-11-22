"""Run against the built editor with Chromium, Python websockets and KiCad CLI installed."""

import argparse
import json
import shutil
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path
from urllib.request import urlopen
from xml.etree import ElementTree

from websockets.sync.client import connect


def wait_for(read, timeout=45):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = read()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError(f"Timeout waiting for {read}")


class Browser:
    def __init__(self, connection):
        self.connection = connection
        self.sequence = 0

    def send(self, method, **params):
        self.sequence += 1
        self.connection.send(json.dumps({"id": self.sequence, "method": method, "params": params}))
        while True:
            message = json.loads(self.connection.recv(timeout=90))
            if message.get("id") == self.sequence:
                if "error" in message:
                    raise RuntimeError(message["error"])
                return message["result"]

    def evaluate(self, expression):
        value = self.send("Runtime.evaluate", expression=expression, awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in value:
            raise RuntimeError(value["result"].get("description", value["exceptionDetails"]))
        return value["result"].get("value")

    def wait(self, expression):
        return wait_for(lambda: self.evaluate(expression), 90)

    def click(self, selector):
        self.evaluate(f"document.querySelector({json.dumps(selector)}).click()")

    def sheet(self, name):
        self.evaluate(f"[...document.querySelectorAll('#projects .doc')].find(n => n.dataset.label === {json.dumps(name)}).click()")


def edit_project(browser, origin, output):
    browser.send("Browser.setDownloadBehavior", behavior="allow", downloadPath=str(output))
    browser.send("Page.navigate", url=origin)
    browser.wait("document.readyState === 'complete' && !!window.ProjectFiles")
    browser.click("#welcome [data-do=example]")
    browser.wait("!!document.querySelector('#sheet-symbols')")
    browser.sheet("ampli_ht_vertical")
    browser.wait("[...document.querySelectorAll('#sheet-symbols option')].some(o=>o.text==='R201')")
    browser.evaluate("""window.frameForTest=document.querySelector('iframe:not([hidden])');
      window.nativeForTest=frameForTest.contentWindow.Module;
      window.resistor=JSON.parse(nativeForTest.kicadSheetSymbols()).find(s=>s.ref==='R201');
      nativeForTest.kicadCollabFitViewport(resistor.x,resistor.y,150000,100000)""")
    browser.wait("JSON.parse(nativeForTest.kicadCollabGetViewport()).scale > .0005")
    point = browser.evaluate("""(()=>{const f=frameForTest, r=f.contentDocument.querySelector('[id^=glcanvas-]').getBoundingClientRect(),
      a=f.getBoundingClientRect(), v=JSON.parse(nativeForTest.kicadCollabGetViewport()), q=r.width/v.w;
      return {x:a.x+r.x+((resistor.x-v.cx)*v.scale+v.w/2)*q,y:a.y+r.y+((resistor.y-v.cy)*v.scale+v.h/2)*q}})()""")
    for event in ("mouseMoved", "mousePressed", "mouseReleased"):
        browser.send("Input.dispatchMouseEvent", **point, type=event,
                     button="none" if event == "mouseMoved" else "left", clickCount=int(event != "mouseMoved"))
    browser.wait("document.querySelector('#fields h3')?.textContent==='R201'")
    browser.evaluate("document.querySelector('#value').value='47k';document.querySelector('#fields form').requestSubmit()")
    browser.wait("document.querySelector('#status').textContent.includes('изменил')")
    for action, expected in (("undo", "1K"), ("redo", "47k")):
        browser.click(f"[data-do={action}]")
        browser.wait(f"document.querySelector('#value')?.value === {json.dumps(expected)}")
    browser.sheet("ampli_ht_horizontal")
    browser.wait("[...document.querySelectorAll('#sheet-symbols option')].some(o=>o.text==='R301')")
    browser.evaluate("""const select=document.querySelector('#sheet-symbols');
      select.value=[...select.options].find(o=>o.text==='R301').value; select.dispatchEvent(new Event('change'))""")
    browser.wait("document.querySelector('#fields h3')?.textContent==='R301' && document.querySelector('#value')?.value==='47k'")
    browser.click("header .save")
    archive = wait_for(lambda: next(output.glob("*.zip"), None))
    browser.sheet("complex_hierarchy.kicad_pcb")
    browser.wait("document.querySelector('iframe:not([hidden])')?.contentWindow?.KiCadFrame?.ready && document.querySelector('iframe:not([hidden])').contentDocument.title.includes('PCB Editor')")
    return archive


def nested_project(browser, destination):
    fixture = Path(__file__).resolve().parents[1] / "output/kicad-workbench/complex-hierarchy.zip"
    folder = "hardware/A/"
    project = folder + "complex_hierarchy.kicad_pro"
    child = folder + "sheets/power/ampli_ht.kicad_sch"
    extra_root = "Power.kicad_sch"
    extra_id = "dfb82d6f-57cf-4e1d-a092-aa27647ca49b"
    archive = destination / "bundle.zip"
    with zipfile.ZipFile(fixture) as original, zipfile.ZipFile(archive, "w") as bundle:
        for name in original.namelist():
            data = original.read(name)
            if name == "complex_hierarchy.kicad_sch":
                data = data.replace(b'"Sheetfile" "ampli_ht.kicad_sch"', b'"Sheetfile" "sheets/power/ampli_ht.kicad_sch"')
            if name == "complex_hierarchy.kicad_pro":
                config = json.loads(data)
                config["schematic"]["top_level_sheets"].append({"name": "Power", "filename": extra_root, "uuid": extra_id})
                data = json.dumps(config).encode()
            bundle.writestr(child if name == "ampli_ht.kicad_sch" else folder + name, data)
        bundle.writestr(folder + extra_root, f'(kicad_sch (version 20260306) (generator "eeschema") '
                                            f'(uuid "{extra_id}") (paper "A4") (lib_symbols) '
                                            '(sheet_instances (path "/" (page "4"))) (embedded_fonts no))')
        foreign = {
            folder + "archive/spare.kicad_pcb": original.read("complex_hierarchy.kicad_pcb"),
            folder + "archive/ampli_ht.kicad_sch": original.read("ampli_ht.kicad_sch"),
            folder + "unregistered.kicad_sym": original.read("complex_hierarchy.kicad_sym"),
            folder + "complex_hierarchy-backups/preserved.zip": b"existing backup",
            folder + "fabrication/output.gbr": b"output",
            "hardware/B/other.kicad_pro": b"{}",
            "hardware/B/other.kicad_pcb": original.read("complex_hierarchy.kicad_pcb"),
        }
        for name, data in foreign.items():
            bundle.writestr(name, data)

    node = browser.send("DOM.querySelector", nodeId=browser.send("DOM.getDocument")["root"]["nodeId"],
                        selector="#zip-input")["nodeId"]
    browser.send("DOM.setFileInputFiles", nodeId=node, files=[str(archive)])
    browser.wait("document.querySelector('#choose-project').open")
    browser.click(f'#project-choices button[value="{project}"]')
    selector = f'#projects details[data-project="{project}"]'
    browser.wait(f'document.querySelectorAll(\'{selector} .doc[data-file="{child}"]\').length === 2')
    browser.evaluate(f"void Object.defineProperty(window, 'nestedExplorer', {{get:()=>document.querySelector({json.dumps(selector)})}})")
    listed = browser.evaluate("[...nestedExplorer.querySelectorAll('.doc')].map(n=>n.dataset.file)")
    assert sorted(listed) == sorted([folder + "complex_hierarchy.kicad_sch", child, child, folder + extra_root,
                                     folder + "complex_hierarchy.kicad_pcb"])
    assert not set(foreign).intersection(browser.evaluate("[...nestedExplorer.querySelectorAll('[data-file]')].map(n=>n.dataset.file)"))
    browser.evaluate("nestedExplorer.querySelector('.disclosure').click()")
    browser.wait(f"!nestedExplorer.querySelector('[data-file=\"{child}\"]').checkVisibility()")
    browser.evaluate("nestedExplorer.querySelector('.disclosure').click()")
    for filename in (extra_root, "complex_hierarchy.kicad_sch"):
        browser.evaluate(f"nestedExplorer.querySelector('[data-label=\"{filename}\"]').click()")
        browser.wait(f"document.querySelector('iframe:not([hidden])').contentDocument.title.startsWith({json.dumps(Path(filename).stem)})"
                     f" && [...document.querySelectorAll('#fields dd')].some(n=>n.textContent==={json.dumps(folder + filename)})")
    browser.evaluate("nestedExplorer.querySelector('[data-label=ampli_ht_vertical]').click()")
    browser.wait("document.querySelector('#fields').textContent.includes('sheets/power/ampli_ht.kicad_sch') && "
                 "[...document.querySelectorAll('#sheet-symbols option')].some(o=>o.text==='R201')")
    browser.evaluate("[...nestedExplorer.querySelectorAll('summary')].find(n=>n.textContent==='Библиотеки проекта').click()")
    footprint = folder + "complex_hierarchy.pretty/TO-92_HandSolder.kicad_mod"
    browser.evaluate(f"nestedExplorer.querySelector('[data-file=\"{footprint}\"]').closest('details').querySelector('summary').click()")
    assert browser.evaluate(f"nestedExplorer.querySelector('[data-file=\"{footprint}\"]').checkVisibility()")
    assert browser.evaluate("[...nestedExplorer.querySelectorAll('small')].filter(n=>n.textContent==='Внешняя ссылка').length") == 4

    downloads = destination / "nested-download"
    downloads.mkdir()
    browser.send("Browser.setDownloadBehavior", behavior="allow", downloadPath=str(downloads))
    browser.click("header .save")
    saved = wait_for(lambda: next(downloads.glob("*.zip"), None))
    with zipfile.ZipFile(saved) as exported:
        assert all(exported.read(name) == data for name, data in foreign.items())
    print("Nested sheet instances, project choice, library members and original archive contents verified")


def netlist(archive, destination):
    archive.extractall(destination)
    data = destination / "netlist.xml"
    subprocess.run(["kicad-cli", "sch", "export", "netlist", "--format", "kicadxml", "-o", str(data),
                    str(destination / "complex_hierarchy.kicad_sch")], check=True)
    tree = ElementTree.parse(data)
    parts = {n.get("ref"): n.findtext("value") for n in tree.findall("components/comp")}
    nets = {n.get("name"): sorted((p.get("ref"), p.get("pin")) for p in n.findall("node"))
            for n in tree.findall("nets/net")}
    return parts, nets


def verify(archive, root):
    fixture = Path(__file__).resolve().parents[1] / "output/kicad-workbench/complex-hierarchy.zip"
    with zipfile.ZipFile(fixture) as before, zipfile.ZipFile(archive) as after:
        assert set(before.namelist()) == set(after.namelist())
        for name in before.namelist():
            if not name.endswith((".kicad_pro", ".kicad_sch")):
                assert before.read(name) == after.read(name), name
        original, nets = netlist(before, root / "original")
        edited, updated_nets = netlist(after, root / "edited")
        assert edited == {**original, "R201": "47k", "R301": "47k"} and nets == updated_nets
        print(f"{len(edited)} components, {len(nets)} matching nets, {len(after.namelist())} project files")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:8097/")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp:
        root = Path(temp)
        profile = root / "profile"
        process = subprocess.Popen([shutil.which("chromium") or "google-chrome", "--headless", "--use-gl=angle",
                                    "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-dev-shm-usage",
                                    "--remote-debugging-port=0", "--window-size=1536,900", f"--user-data-dir={profile}",
                                    "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            wait_for(lambda: (profile / "DevToolsActivePort").is_file())
            port = (profile / "DevToolsActivePort").read_text().splitlines()[0]
            with urlopen(f"http://127.0.0.1:{port}/json/list") as response:
                target = next(p for p in json.load(response) if p["type"] == "page")
            with connect(target["webSocketDebuggerUrl"]) as connection:
                browser = Browser(connection)
                archive = edit_project(browser, args.url, root)
                nested_project(browser, root)
            verify(archive, root)
        finally:
            process.terminate()
            process.wait(timeout=15)


if __name__ == "__main__":
    main()
