"""Offline browser-use/Chromium capability probe. All requests end in Fetch."""
import asyncio
import base64
import importlib.metadata
import os
from pathlib import Path
import subprocess
from browser_use import BrowserSession

ORIGIN = "http://activity.invalid"
ROOT = Path("/tmp/user")
HEAD = ('<meta charset=utf-8><link rel=icon href="data:,">'
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; form-action \'self\'">')
INDEX = HEAD + '<a id="garden" href="/garden">Garden</a>'
DETAIL = HEAD + """<a id="notes" href="/notes">Notes</a>
<form action="/submit" method="post">
<input name="alias"><input name="slot"><button>Join</button></form>"""


async def run():
    assert os.getuid() != 0 and os.listdir("/sys/class/net") == ["lo"]
    assert importlib.metadata.version("browser-use") == "0.13.14"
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
            assert chrome.poll() is None, "sandbox startup failed"
            await asyncio.sleep(.05)
        port = int(endpoint.read_text().splitlines()[0])
        session = BrowserSession(cdp_url=f"http://127.0.0.1:{port}", is_local=False,
                                 enable_default_extensions=False, accept_downloads=False,
                                 chromium_sandbox=True, disable_security=False,
                                 auto_download_pdfs=False, permissions=[])
        await session.start()
        try:
            await verify(session)
        finally:
            await session.stop()
    finally:
        if chrome.poll() is None:
            chrome.terminate()
            chrome.wait(timeout=5)


async def verify(session):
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
        assert len(items) == 1
        return items[0]

    async def step(operation, path, expected, body=None):
        assert requests.empty() and not navigations
        initiators.clear()
        action = asyncio.create_task(operation)
        event, src = await asyncio.wait_for(requests.get(), 5)
        req = event["request"]
        network = initiators.pop(event["networkId"])
        assert network["frameId"] == frame and network["request"]["url"] == req["url"]
        assert network["request"]["method"] == req["method"]
        assert network["hasUserGesture"] == (path != "/")
        assert event["resourceType"] == "Document" and network["initiator"]["type"] == "other"
        reason = "formSubmissionPost" if body else "anchorClick"
        assert navigations == ([] if path == "/" else [(frame, req["url"], reason)])
        navigations.clear()
        assert src == sid and event["frameId"] == frame
        assert event["requestId"] not in seen and not event.get("redirectedRequestId")
        seen.add(event["requestId"])
        assert req["url"] == ORIGIN + path and req["method"] == ("POST" if body else "GET")
        assert req.get("postData") == body
        if body:
            assert req["headers"]["Content-Type"] == "application/x-www-form-urlencoded"
            print("POST held before any station write")
        headers = [{"name":"Content-Type","value":"text/html; charset=utf-8"}]
        if path == "/notes":
            headers = [{"name":"Content-Type","value":"text/plain"},
                       {"name":"Content-Disposition","value":"attachment; filename=notes.txt"}]
        await client.send.Fetch.fulfillRequest({"requestId":event["requestId"],"responseCode":200,
          "responseHeaders":headers,"body":base64.b64encode(expected.encode()).decode()},session_id=sid)
        await action
        await asyncio.sleep(.25)
        assert requests.empty()
        print("intercepted",path)

    await step(page.goto(ORIGIN + "/"), "/", INDEX)
    link = await element("#garden")
    assert await link.get_attribute("href") == "/garden"
    await step(link.click(), "/garden", DETAIL)
    await step((await element("#notes")).click(), "/notes", "activity notes")
    print("download",len(session.downloaded_files))
    assert len(session.downloaded_files) == 1
    assert Path(session.downloaded_files[0]).read_bytes() == b"activity notes"
    png = base64.b64decode(await page.screenshot())
    assert png.startswith(bytes.fromhex("89504e470d0a1a0a"))
    for key, value in [("alias","guest"),("slot","am")]:
        await (await element(f"input[name={key}]")).fill(value)
        assert requests.empty()
    await step((await element("button")).click(), "/submit", HEAD + "done", "alias=guest&slot=am")
    # Identical URL and method, but no initiating anchor click. Never fulfill.
    other = asyncio.create_task(page.goto(ORIGIN + "/garden"))
    event, src = await asyncio.wait_for(requests.get(), 5)
    assert src == sid and event["request"]["url"] == ORIGIN + "/garden"
    assert not initiators[event["networkId"]]["hasUserGesture"] and not navigations
    await client.send.Fetch.failRequest({"requestId":event["requestId"],"errorReason":"Aborted"}, session_id=sid)
    result = await asyncio.gather(other,return_exceptions=True)
    assert isinstance(result[0], RuntimeError)
    print("unassociated request rejected")
    renderers = 0
    for file in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            args = file.read_bytes().replace(b"\0", b" ").split()
            if b"--type=renderer" not in args:
                continue
            assert b"--no-sandbox" not in args
            status = dict(line.split(":",1) for line in file.with_name("status").read_text().splitlines())
            assert int(status["CapEff"],16)==0 and int(status["NoNewPrivs"])==1
            assert int(status["Seccomp"])==2 and int(status["Seccomp_filters"])>=2
            renderers+=1
        except FileNotFoundError:
            continue
    assert renderers > 0
    print("renderers", renderers, "requests",len(seen),"screenshot",len(png))


async def main():
    async with asyncio.timeout(30):
        await run()


asyncio.run(main())
