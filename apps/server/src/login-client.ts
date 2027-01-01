// UI-independent login lifetime. The caller renders only in synchronous
// accept callbacks. No credential, private response or queued command in Storage.
export function loginClient(
  clear: () => void,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  send: typeof fetch = fetch,
  clock = () => performance.now(),
) {
  type Session = { context: string; csrf: string };
  const pending = "everdot.pendingLogout";
  let current: Session | undefined;
  // Keep only the public client reference when an offline event locks the page
  // before the user asks to sign out.
  let known: string | undefined;
  let epoch = 0,
    latest = 0,
    since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function lock() {
    ++epoch;
    current = undefined;
    clearTimeout(timer);
    clear();
  }
  function valid() {
    if (!current) return false;
    const elapsed = clock() - since;
    if (
      !Number.isFinite(elapsed) ||
      elapsed < 0 ||
      elapsed >= 60000 ||
      storage.getItem(pending) !== null
    ) {
      lock();
      return false;
    }
    return true;
  }
  function call(path: string, session?: Session, body?: object) {
    const headers: Record<string, string> = { "x-everdot-client": "v1" };
    if (session) {
      headers["x-login-context"] = session.context;
      headers["x-login-csrf"] = session.csrf;
    }
    if (body) headers["content-type"] = "application/json";
    return send(path, {
      method: body ? "POST" : "GET",
      headers,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  async function finishLogout(session: Session) {
    const response = await call("/login/logout", session, {});
    if (!response.ok) return false;
    if (storage.getItem(pending) === session.context) storage.removeItem(pending);
    return true;
  }
  async function logout() {
    const session = current;
    lock();
    if (!known) return false;
    storage.setItem(pending, known);
    if (!session) return false;
    try {
      return await finishLogout(session);
    } catch {
      return false;
    }
  }
  async function recheck() {
    if (current && !valid()) return false;
    const outstanding = storage.getItem(pending);
    const ticket = epoch,
      request = ++latest,
      start = clock();
    try {
      const response = await call("/login");
      if (ticket !== epoch) return false;
      if (!response.ok) {
        lock();
        if (response.status === 401 && outstanding && storage.getItem(pending) === outstanding)
          storage.removeItem(pending);
        return false;
      }
      const session = (await response.json()).result;
      if (ticket !== epoch || request !== latest) return false;
      const elapsed = clock() - start;
      if (
        !session ||
        typeof session.context !== "string" ||
        typeof session.csrf !== "string" ||
        !Number.isFinite(elapsed) ||
        elapsed < 0 ||
        elapsed >= 60000 ||
        (current && (!valid() || current.context !== session.context))
      ) {
        lock();
        return false;
      }
      const id = storage.getItem(pending);
      if (id !== null) {
        lock();
        if (session.context === id) await finishLogout(session);
        return false;
      }
      known = session.context;
      current = session;
      since = start;
      clearTimeout(timer);
      timer = setTimeout(lock, 60000 - elapsed);
      return true;
    } catch {
      if (ticket === epoch) lock();
      return false;
    }
  }
  async function protectedCall(
    path: "/tasks" | "/login/clients" | "/login/revoke" | "/login/activity",
    body: object | undefined,
    accept: (result: unknown) => void,
  ) {
    if (
      !valid() ||
      !current ||
      !["/tasks", "/login/clients", "/login/revoke", "/login/activity"].includes(path)
    )
      return false;
    const ticket = epoch;
    try {
      const response = await call(path, current, body);
      if (ticket !== epoch) return false;
      if (!response.ok) {
        if (response.status !== 409) lock();
        return false;
      }
      const result = (await response.json()).result;
      if (ticket !== epoch || !valid()) return false;
      accept(result);
      return true;
    } catch {
      if (ticket === epoch) lock();
      return false;
    }
  }
  // A page must revalidate on resume. Notifications can only take access away.
  function attach() {
    const changed = (e: StorageEvent) => {
      if (e.key === pending || e.key === null) lock();
    };
    const refresh = setInterval(() => {
      if (!document.hidden && valid()) void recheck();
    }, 30000);
    window.addEventListener("storage", changed);
    window.addEventListener("pagehide", lock);
    window.addEventListener("offline", lock);
    document.addEventListener("visibilitychange", lock);
    return () => {
      clearInterval(refresh);
      window.removeEventListener("storage", changed);
      window.removeEventListener("pagehide", lock);
      window.removeEventListener("offline", lock);
      document.removeEventListener("visibilitychange", lock);
      lock();
    };
  }
  return { recheck, logout, protectedCall, lock, valid, attach };
}
