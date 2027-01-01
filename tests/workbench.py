"""After npm run build, run python tests/workbench.py with Playwright and Chromium."""

import json
import shutil
import subprocess
import traceback

from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


# Render the actual Hono assets without opening a port or loading an installation.
assets = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", """
import { Hono } from 'hono';
import { web } from './dist/apps/server/src/web.js';
const app = new Hono();
web(app);
const assets = {};
for (const path of ['/', '/app.js', '/app.css']) {
  const r = await app.request(path);
  assets[path] = {body: await r.text(), headers: Object.fromEntries(r.headers)};
}
console.log(JSON.stringify(assets));
"""]))

# Drive polling explicitly. Hold a single fetch until the test releases it.
fixture = """
window.setInterval = fn => { window.poll = fn; };
window.goals = [];
window.posts = [];
window.proofOpens = 0;
const show = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function() {
  if (this.id === 'proof') window.proofOpens++;
  return show.call(this);
};
window.fetch = async (path, options) => {
  if (path === '/goals' && options.method === 'GET')
    return Response.json({goals, presence:'idle'});
  if (path === '/goals') posts.push(JSON.parse(options.body));
  if (path === window.hold) await new Promise(resolve => window.release = resolve);
  if (path === '/goals') {
    goals.push({id:'A', objective:'A', state:'completed', label:'完成', budget:{}, steps:[]});
    return Response.json({id:'A'});
  }
  if (path === '/memory/uses/event') return Response.json({data:'private'});
  if (path === '/goals/A/objects/photo')
    return Response.json({type:'capture', digest:'match', content:'AA=='});
  if (path === '/evidence/a') return Response.json({text:'synthetic proof'});
  throw Error('Unexpected request ' + path);
};
"""


def track_handler(locator, name):
    # Await the actual handler after releasing a response, without a timing sleep.
    locator.evaluate("""(element, name) => {
      const handler = element[name];
      element[name] = event => { window.done = handler(event); };
    }""", name)


def run(browser, case):
    page = browser.new_page()
    page.set_default_timeout(3000)
    page.route("**/*", lambda route: route.fulfill(**assets[urlsplit(route.request.url).path]))
    page.add_init_script(fixture)
    page.goto("http://127.0.0.1/")
    if case.startswith("UI-CR01"):
        page.evaluate("""() => {
          goals = ['A','B'].map(id => ({id, objective:id, label:'完成', ordinal:1,
            count:1, integrity:true, state:'completed', budget:{}, steps:[]}));
          goals[0].delivery = "delivered";
          goals[0].steps.push({ordinal:1, evidence:'a', digest:'x'});
        }""")
        if case.endswith("memory"):
            page.evaluate("""() => {
              goals[0].result = 'memory';
              goals[0].steps[0].event = 'event';
              window.hold = '/memory/uses/event';
            }""")
        if case.endswith("decode"):
            page.evaluate("""() => {
              goals[0].objects = [{period:1, key:'photo', type:'capture', digest:'match'}];
              window.createImageBitmap = () => new Promise(resolve => {
                const canvas = new OffscreenCanvas(1,1);
                canvas.getContext("2d");
                window.release = () => resolve(canvas.transferToImageBitmap());
                document.body.dataset.decoding = "true";
              });
            }""")
    page.fill("#token", "synthetic")
    page.press("#token", "Enter")
    page.wait_for_selector("#board")
    if case.startswith("UI-CR01"):
        if case.endswith("late"):
            page.evaluate("window.hold = '/evidence/a'")
        label = "查看私有成果"
        if case.endswith(("memory", "decode")):
            page.click("#details summary")
            label = "本期记忆使用记录" if case.endswith("memory") else "核对标题截图"
        button = page.get_by_text(label)
        track_handler(button, "onclick")
        button.click()
        if case.endswith("decode"):
            page.wait_for_selector("body[data-decoding]")
        if case.endswith(("late", "memory", "decode")):
            assert page.evaluate("!!window.release")
        else:
            page.evaluate("done")
            page.wait_for_selector("#proof[open]")
            assert page.inner_text("#proofText") == "synthetic proof"
            # A pending search can finish after the dialog opens.
            page.evaluate("() => { document.querySelector('#search').value='B'; poll() }")
            page.wait_for_selector("#details h2:text-is('B')")
        page.evaluate("""async () => {
          goals[0] = {id:'A', restricted:true, label:'撤权'};
          poll();
        }""")
        page.wait_for_selector("[data-filter=delivered] span:text-is('0')")
        page.evaluate("""async () => {
          if (window.release) release();
          await done;
        }""")
        # Even a transient re-open before the next refresh exposes the result.
        assert page.evaluate("proofOpens") == (1 if case.endswith("open") else 0)
        assert not page.locator("#proof").is_visible()
        assert page.text_content("#proofText") == ""
    else:
        page.fill("#draft", "A")
        page.click("#compose button")
        if case.startswith("UI-CR03"):
            track_handler(page.locator("#create"), "onsubmit")
            page.evaluate("window.hold = '/goals'")
            page.click("#create .primary")
            assert page.evaluate("!!window.release")
        if case.endswith("settings"):
            page.fill("#runs", "7")
            page.evaluate("async () => { release(); await done }")
            assert page.is_visible("#editor")
            assert page.input_value("#runs") == "7"
        else:
            page.click("#close")
            page.fill("#draft", "B")
            if case.startswith("UI-CR03"):
                page.evaluate("async () => { release(); await done }")
                assert page.input_value("#draft") == "B"
            page.click("#new")
            assert page.input_value("#objective") == "B"
        if case == "UI-CR02":
            page.click("#create .primary")
            page.wait_for_selector("#editor", state="hidden")
            assert page.evaluate("posts.map(p => p.objective)") == ["B"]
            assert page.input_value("#draft") == ""
    page.close()


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    failures = []
    for case in [
        "UI-CR01 open", "UI-CR01 late", "UI-CR01 memory", "UI-CR01 decode",
        "UI-CR02", "UI-CR03", "UI-CR03 settings",
    ]:
        try:
            run(browser, case)
            print("PASS", case)
        except AssertionError:
            traceback.print_exc()
            failures.append(case)
    browser.close()
    if failures:
        raise AssertionError(failures)
