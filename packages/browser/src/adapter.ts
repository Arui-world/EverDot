import { randomUUID } from "node:crypto";
import { containers } from "../../computer/src/docker.js";
import { plan, type BrowserGoal, type BrowserStep } from "../../core/src/browser.js";
import { checkedBytes, sha256 } from "../../evidence/src/browser-content.js";
import { hash } from "../../evidence/src/vault.js";
import { formBody, origin, type Conditions, type Permit, type station } from "./station.js";
import { render } from "./template.js";

export type Attempt = {
  id: string;
  execution: string;
  context: string;
  step: BrowserStep;
  expires: number;
  request: string | null;
};
export type Held = { network: string; request: string; digest: string };
export type Gate = {
  begin(a: Attempt): { generation: number; expires: number };
  admit(a: Attempt, send: () => void): void;
  held(a: Attempt, h: Held): void;
  consume(a: Attempt, h: Held): Permit | undefined;
};
function verify(ok: unknown): asserts ok {
  if (!ok) throw Error("invalid browser action");
}
export function target(step: BrowserStep, spec: BrowserGoal) {
  const base = `/${spec.activityId}`;
  if (step === "list" || step === "detail") return `${base}/${step}`;
  if (step === "download") return `${base}/notes`;
  if (step === "submit") return `/join${base}`;
  return null;
}
export function expectedRequest(step: BrowserStep, spec: BrowserGoal) {
  const path = target(step, spec);
  if (!path) return null;
  const url = origin + path;
  if (step === "submit") {
    verify(spec.result === "browser_register");
    return ["formSubmissionPost", url, "POST", formBody(spec), "application/x-www-form-urlencoded"];
  }
  return [step === "list" ? null : "anchorClick", url, "GET", "", ""];
}
export async function preview(
  root: string,
  site: ReturnType<typeof station>,
  spec: BrowserGoal,
  period: number,
  c: Conditions,
) {
  const steps = plan(spec, period);
  const page = render(c),
    conditions = hash(JSON.stringify(c));
  const driver = await containers(root);
  const peer = await site.listen().catch(async () => {
    await driver.close();
    throw Error("station unavailable");
  });
  const context = JSON.stringify([driver.endpoint, driver.sid, driver.frame]);
  let cursor = 0,
    busy = false,
    closed = false,
    dom = "";
  const seen = new Set<string>();
  async function close() {
    if (!closed) {
      closed = true;
      peer.close();
    }
    await driver.close();
  }
  async function perform(step: BrowserStep, gate: Gate) {
    verify(!closed && !busy && step === steps[cursor]);
    busy = true;
    const id = randomUUID(),
      start = performance.now();
    const path = target(step, spec),
      request = expectedRequest(step, spec);
    const a = Object.freeze({
      id,
      execution: driver.execution,
      context,
      step,
      expires: Date.now() + 15000,
      request: request ? hash(JSON.stringify(request)) : null,
    });
    function active() {
      verify(
        !closed &&
          Date.now() < a.expires &&
          performance.now() - start < 15000 &&
          hash(JSON.stringify(site.conditions(spec.activityId))) === conditions,
      );
    }
    try {
      const alias = spec.result === "browser_register" ? spec.alias : "";
      const slot = spec.result === "browser_register" ? spec.slot : "";
      const fields = [
        ["alias", alias],
        ["slot", step === "alias" ? "" : slot],
        ["", ""],
      ];
      const arg =
        step === "alias" ? alias : step === "slot" ? slot : step === "submit" ? fields : null;
      active();
      const { generation, expires } = gate.begin(a);
      verify(Number.isSafeInteger(expires) && expires <= a.expires && Date.now() < expires);
      // No action or arguments on the wire until the endpoint is ready and
      // the host has ordered admission against stop under the control lock.
      const ticket = [id, driver.execution, generation, expires];
      driver.send(["prepare", ...ticket]);
      const ready = await driver.receive();
      verify(JSON.stringify(ready) === JSON.stringify(["ready", ...ticket]));
      active();
      gate.admit(a, () => {
        verify(Date.now() < expires && performance.now() - start < 15000);
        driver.send(["execute", ...ticket, step, spec.activityId, arg]);
      });
      if (path && request) {
        const msg = await driver.receive();
        verify(
          Array.isArray(msg) &&
            msg.length === 11 &&
            msg[0] === "held" &&
            msg[1] === id &&
            msg[2] === driver.sid &&
            msg[3] === driver.frame &&
            JSON.stringify(msg.slice(6)) === JSON.stringify(request),
        );
        for (const token of msg.slice(4, 6)) {
          verify(
            typeof token === "string" && /^[a-zA-Z0-9._:-]{1,160}$/.test(token) && !seen.has(token),
          );
          seen.add(token);
        }
        const h = Object.freeze({
          network: String(msg[4]),
          request: String(msg[5]),
          digest: hash(JSON.stringify(msg)),
        });
        active();
        gate.held(a, h);
        active();
        const permit = gate.consume(a, h);
        if (step === "submit")
          verify(
            permit &&
              permit.attempt === id &&
              permit.body === msg[9] &&
              permit.activity === spec.activityId &&
              permit.conditions === conditions &&
              permit.version === c.version &&
              permit.subject === c.subjects[alias],
          );
        else verify(permit === undefined);
        const bytes = await peer.exchange(path, permit);
        if (step !== "submit") {
          active();
          if (step === "download") checkedBytes([bytes], page.download);
          verify(
            bytes.equals(
              Buffer.from(
                step === "download" ? c.summary : step === "list" ? page.list : page.detail,
              ),
            ),
          );
        }
        verify(!closed);
        driver.send(["release", id, bytes.toString("base64")]);
      }
      const result = await driver.receive();
      const url =
        origin +
        (step === "submit" ? path : `/${spec.activityId}${cursor < 2 ? "/list" : "/detail"}`);
      verify(
        Array.isArray(result) &&
          result.length === 5 &&
          result[0] === "done" &&
          result[1] === id &&
          result[2] === url &&
          typeof result[3] === "string" &&
          /^[0-9a-f]{64}$/.test(result[3]),
      );
      if (step !== "list" && step !== "detail" && step !== "submit") verify(dom === result[3]);
      dom = result[3];
      const value: unknown = result[4];
      let data: Buffer | undefined;
      if (step === "download" || step === "capture") {
        verify(typeof value === "string");
        data = checkedBytes([Buffer.from(value, "base64")], page[step]);
        verify(data.toString("base64") === value && (await driver.digest(value)) === sha256(data));
      } else {
        const expected =
          step === "read-list"
            ? `/${spec.activityId}/detail`
            : step === "read-detail"
              ? page.title
              : step === "alias" || step === "slot"
                ? fields
                : "";
        verify(JSON.stringify(value) === JSON.stringify(expected));
      }
      if (step !== "submit") active();
      cursor++;
      busy = false;
      return { attempt: a, dom, url, data };
    } catch {
      await close();
      throw Error(`browser stopped at ${step}`);
    }
  }
  return {
    perform,
    close,
    skipObjects(until: 5 | 6 = 6) {
      verify(!closed && !busy && cursor === 4 && (until === 5 || period === 2));
      cursor = until;
    },
  };
}
