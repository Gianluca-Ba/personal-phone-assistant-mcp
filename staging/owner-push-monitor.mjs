// The monitor stores only synthetic question pointers. It shares neither
// credentials nor data with the telephone or production Workers.
const internal = "https://owner-push.internal";
const key = "monitor-state";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const noStore = { "Cache-Control": "no-store" };
const empty = (status) => new Response(null, { status, headers: noStore });
const initial = { revision: 0, questions: [] };
const encoder = new TextEncoder();

export function stageMonitor(env) {
  const ns = env.OWNER_PUSH_REGISTRY;
  return ns.get(ns.idFromName("owner-push:monitor"));
}

export async function routeStageMonitor(request, env) {
  const match = /^\/owner\/monitor\/(state|events)$/.exec(
    new URL(request.url).pathname,
  );
  if (!match) return null;
  if (request.method !== "GET") return empty(405);
  return stageMonitor(env).fetch(internal + "/monitor/" + match[1]);
}

export async function updateStageMonitor(env, action, question) {
  const response = await stageMonitor(env).fetch(
    internal + "/monitor/" + action,
    {
      method: "POST",
      body: JSON.stringify(question),
    },
  );
  if (response.status !== 204)
    throw new Error("Synthetic monitor update failed");
}

function view(snapshot) {
  const question = snapshot.questions.find(
    ({ expiresAt }) => expiresAt > Date.now(),
  );
  return {
    revision: snapshot.revision,
    panelUrl: question ? "/owner/calls/" + question.id : null,
    openedAt: question?.openedAt ?? null,
    expiresAt: question?.expiresAt ?? null,
    kind: question?.kind ?? null,
  };
}

export class StageMonitor {
  constructor(storage) {
    this.storage = storage;
    this.listeners = new Set();
  }

  async handle(request) {
    const url = new URL(request.url);
    if (url.origin !== internal || !url.pathname.startsWith("/monitor/"))
      return null;
    const route = url.pathname.slice("/monitor/".length);
    if (request.method === "GET") {
      if (route === "state")
        return Response.json(view(await this.read()), { headers: noStore });
      if (route === "events") return this.events();
      return empty(404);
    }
    if (request.method !== "POST") return empty(405);
    if (route === "reset-streams") {
      for (const listener of this.listeners) listener.close();
      return empty(204);
    }
    if (!["publish", "extend", "finish"].includes(route)) return empty(404);
    const question = await request.json().catch(() => null);
    if (
      typeof question?.id !== "string" ||
      !uuid.test(question.id) ||
      (route === "publish" &&
        (!["question", "follow_up"].includes(question.kind) ||
          !Number.isSafeInteger(question.openedAt))) ||
      (route !== "finish" &&
        (!Number.isSafeInteger(question.expiresAt) ||
          question.expiresAt <= Date.now() ||
          question.expiresAt >
            Date.now() + (route === "publish" ? 31000 : 121000)))
    )
      return empty(400);
    const next = await this.storage.transaction(async (tx) => {
      const old = (await tx.get(key)) ?? initial;
      const current = old.questions.find(({ id }) => id === question.id);
      if (Boolean(current) === (route === "publish")) return null;
      if (route === "extend" && current.expiresAt >= question.expiresAt)
        return null;
      const active = old.questions
        .map((entry) =>
          route === "extend" && entry.id === question.id
            ? { ...entry, expiresAt: question.expiresAt }
            : entry,
        )
        .filter(
          ({ id, expiresAt }) =>
            !(route === "finish" && id === question.id) &&
            expiresAt > Date.now(),
        );
      if (route === "publish")
        active.unshift({
          id: question.id,
          kind: question.kind,
          openedAt: question.openedAt,
          expiresAt: question.expiresAt,
        });
      const next = {
        revision: old.revision + 1,
        questions: active.slice(0, 20),
      };
      await tx.put(key, next);
      return next;
    });
    if (next) {
      const event = view(next);
      for (const listener of this.listeners) listener.send(event);
    }
    return empty(204);
  }

  async read() {
    return (await this.storage.get(key)) ?? initial;
  }

  events() {
    if (this.listeners.size >= 24) return empty(503);
    let listener, timeout;
    const cleanup = () => {
      clearTimeout(timeout);
      this.listeners.delete(listener);
    };
    const body = new ReadableStream({
      start: (controller) => {
        let revision = -1;
        listener = {
          close: () => {
            cleanup();
            try {
              controller.close();
            } catch {}
          },
          send: (state) => {
            if (state.revision <= revision) return;
            revision = state.revision;
            try {
              controller.enqueue(
                encoder.encode(
                  "event: update\ndata: " + JSON.stringify(state) + "\n\n",
                ),
              );
            } catch {
              cleanup();
            }
          },
        };
        this.listeners.add(listener);
        timeout = setTimeout(listener.close, 25000);
        return this.read().then(
          (snapshot) => listener.send(view(snapshot)),
          listener.close,
        );
      },
      cancel: cleanup,
    });
    return new Response(body, {
      headers: {
        ...noStore,
        "Content-Type": "text/event-stream; charset=utf-8",
      },
    });
  }
}
