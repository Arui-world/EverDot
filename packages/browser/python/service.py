"""Single-action browser-use endpoint. The container has no network interface other than lo."""
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import importlib.metadata

# Keep SDK logs, exception text and raw webpage content out of the protocol.
wire = os.fdopen(os.dup(1), "w", buffering=1)
with open(os.devnull,"w") as sink:
    os.dup2(sink.fileno(), 1)
    os.dup2(sink.fileno(), 2)

from browser_use import BrowserSession

ROOT = Path("/tmp/user")
ORIGIN = "http://activity.invalid"


def send(value):
    wire.write(json.dumps(value, separators=(",", ":")) + "\n")


def read():
    line = sys.stdin.buffer.readline(262145)
    if not line or len(line)>262144:
        raise EOFError()
    return json.loads(line)


def check(value):
    if not value:
        raise ValueError("rejected")


def sandbox():
    renderers = 0
    for file in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            args = file.read_bytes().replace(b"\0", b" ").split()
            check(b"--no-sandbox" not in args and b"--disable-web-security" not in args)
            if b"--type=renderer" not in args:
                continue
            status = dict(line.split(":",1) for line in file.with_name("status").read_text().splitlines())
            check(int(status["CapEff"],16)==0 and int(status["NoNewPrivs"])==1)
            check(int(status["Seccomp"])==2 and int(status["Seccomp_filters"])>=2)
            renderers+=1
        except FileNotFoundError:
            continue
    check(renderers > 0)


async def run():
    check(os.getuid() != 0 and os.listdir("/sys/class/net") == ["lo"])
    check(importlib.metadata.version("browser-use") == "0.13.14")
    ROOT.mkdir(exist_ok=True)
    profile = ROOT / "profile"
    chrome = subprocess.Popen([
        "/usr/bin/chromium", "--headless", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--disable-extensions",
        "--remote-debugging-port=0", f"--user-data-dir={profile}", "about:blank",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        endpoint = profile / "DevToolsActivePort"
        while not endpoint.exists():
            check(chrome.poll() is None)
            await asyncio.sleep(.05)
        port = int(endpoint.read_text().splitlines()[0])
        session = BrowserSession(cdp_url=f"http://127.0.0.1:{port}", is_local=False,
                                 enable_default_extensions=False, accept_downloads=False,
                                 chromium_sandbox=True, disable_security=False,
                                 auto_download_pdfs=False, permissions=[])
        await session.start()
        try:
            await serve(session)
        finally:
            await session.stop()
    finally:
        if chrome.poll() is None:
            chrome.terminate()
            chrome.wait(timeout=5)


async def serve(session):
    page = await session.get_current_page()
    cdp = await session.get_or_create_cdp_session()
    client, sid = cdp.cdp_client, cdp.session_id
    requests = asyncio.Queue()
    initiators = {}
    navigations = []

    def navigation(event, src):
        if src == sid:
            navigations.append((event["frameId"], event["url"], event["reason"]))

    def record(event, src):
        if src == sid:
            initiators[event["requestId"]] = event

    client.register.Page.frameRequestedNavigation(navigation)
    await client.send.Page.enable({},session_id=sid)
    client.register.Network.requestWillBeSent(record)
    await client.send.Network.enable({}, session_id=sid)
    client.register.Fetch.requestPaused(lambda event, src: requests.put_nowait((event, src)))
    await client.send.Fetch.enable({"patterns": [{"urlPattern": "*"}]}, session_id=sid)
    frame = (await client.send.Page.getFrameTree(session_id=sid))["frameTree"]["frame"]["id"]
    seen = set()

    async def element(selector):
        items = await page.get_elements_by_css_selector(selector)
        check(len(items) == 1)
        return items[0]

    async def navigate(cmd, operation, url, reason):
        check(requests.empty() and not navigations)
        initiators.clear()
        action = asyncio.create_task(operation)
        event,src = await asyncio.wait_for(requests.get(), 5)
        req=event["request"]
        net=initiators.pop(event["networkId"])
        check(event["requestId"] not in seen and not event.get("redirectedRequestId"))
        seen.add(event["requestId"])
        check(src==sid and event["frameId"]==frame and net["frameId"]==frame)
        check(net["request"]["url"]==req["url"]==url and net["request"]["method"]==req["method"])
        check(net["hasUserGesture"]==(reason is not None))
        check(net["initiator"]["type"]=="other" and event["resourceType"]=="Document")
        check(navigations==([(frame,url,reason)] if reason else []))
        navigations.clear()
        check(not any(k.lower() in ("cookie","authorization","proxy-authorization") for k in req["headers"]))
        check(len(await session.get_pages())==1)
        send(["held",cmd,sid,frame,event["networkId"],event["requestId"],reason,req["url"],
              req["method"],req.get("postData",""),req["headers"].get("Content-Type","")])
        reply=read()
        check(reply[:2]==["release",cmd] and len(reply)==3)
        headers=[{"name":"Content-Type","value":"text/html; charset=utf-8"}]
        if url.endswith("/notes"):
            headers=[{"name":"Content-Type","value":"text/plain"},
                     {"name":"Content-Disposition","value":"attachment; filename=notes.txt"}]
        await client.send.Fetch.fulfillRequest({"requestId":event["requestId"],"responseCode":200,
          "responseHeaders":headers,"body":reply[2]},session_id=sid)
        await action
        await asyncio.sleep(.2)
        check(requests.empty())

    async def document():
        root=await client.send.DOM.getDocument({},session_id=sid)
        html=await client.send.DOM.getOuterHTML({"nodeId":root["root"]["nodeId"]},session_id=sid)
        return hashlib.sha256(html["outerHTML"].encode()).hexdigest()

    async def fields():
        # Fixed read-only expression, no page-supplied selectors or code.
        result=await client.send.Runtime.evaluate({"expression":
            "Array.from(document.forms[0].elements, e => [e.name,e.value])",
            "returnByValue": True}, session_id=sid)
        return result["result"]["value"]

    sandbox()
    send(["ready",sid,frame])
    done=set()
    owner=None
    activity=None
    initial=None
    while True:
        line=read()
        if line==["stop"]:
            return
        kind,cmd,execution,generation,expires=line
        check(kind=="prepare" and cmd not in done and len(done)<24)
        check(type(generation) is int and type(expires) is int)
        if owner is None:
            owner=(execution,generation)
        check(owner==(execution,generation))
        def before_deadline():
            check(time.time_ns() // 1_000_000 < expires)
        before_deadline()
        done.add(cmd)
        send(["ready",*line[1:]])
        command=read()
        check(len(command)==8 and command[:5]==["execute",*line[1:]])
        before_deadline()
        step,item,arg=command[5:]
        check(item in ("garden","museum"))
        check(activity is None or activity==item)
        activity=item
        check(requests.empty() and not navigations and len(await session.get_pages())==1)
        base=ORIGIN+"/"+item
        if initial:
            check(await document()==initial)
        before_deadline()
        value=""
        if step=="list":
            await navigate(cmd,page.goto(base+"/list"),base+"/list",None)
        elif step=="read-list":
            link=await element("#activity")
            value=await link.get_attribute("href")
        elif step=="detail":
            await navigate(cmd,(await element("#activity")).click(),base+"/detail","anchorClick")
        elif step=="read-detail":
            value=await (await element("#banner")).get_attribute("aria-label")
            check(await fields()==[["alias",""],["slot",""],["",""]])
        elif step=="download":
            check(not session.downloaded_files)
            await navigate(cmd,(await element("#notes")).click(),base+"/notes","anchorClick")
            for _ in range(50):
                if session.downloaded_files:
                    break
                await asyncio.sleep(.04)
            check(len(session.downloaded_files)==1)
            path=Path(session.downloaded_files[0])
            check(path.name=="notes.txt" and path.is_relative_to("/tmp") and path.is_file()
                  and not path.is_symlink() and path.stat().st_size<=65536)
            value=base64.b64encode(path.read_bytes()).decode()
            path.unlink()
        elif step=="capture":
            value=await (await element("#banner")).screenshot(format="png")
            check(len(value)<=2796204)
        elif step in ("alias","slot"):
            check(arg in (("guest","visitor") if step=="alias" else ("am","pm")))
            field=await element(f"input[name={step}]")
            before_deadline()
            await field.fill(arg)
            value=await fields()
        elif step=="submit":
            check(await fields()==arg)
            button=await element("#join")
            before_deadline()
            await navigate(cmd,button.click(),ORIGIN+"/join/"+item,"formSubmissionPost")
        else:
            raise ValueError()
        observed=await document()
        if step not in ("list","detail","submit"):
            check(initial==observed)
        initial=observed
        check(requests.empty() and not navigations)
        sandbox()
        send(["done",cmd,await session.get_current_page_url(),observed,value])


try:
    asyncio.run(run())
except BaseException:
    send(["failed"])
    raise SystemExit(1)
