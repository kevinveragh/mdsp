import { META } from "./protocol.js";

const LISTS = {
  toolsListChanged: "notifications/tools/list_changed",
  promptsListChanged: "notifications/prompts/list_changed",
  resourcesListChanged: "notifications/resources/list_changed",
};

/**
 * MCP's subscriptions/listen on the server's side, whichever transport the request came over: on a socket the
 * notices are frames on it, on HTTP they are events on the request's SSE stream.
 *
 *   case "subscriptions/listen": return listeners.serve(request, ctx);
 *   listeners.toolsChanged();   // after the menu changed: only listeners that asked hear it
 */
export class Listeners {
  constructor({ supports = { toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true, resourceSubscriptions: true } } = {}) {
    this.supports = supports;
    this.active = new Set();
  }

  /** Answers when the server ends the subscription; a client ends it by cancelling the request. */
  serve(request, ctx) {
    const asked = request.params?.notifications ?? {};
    const honored = {};
    for (const name of Object.keys(LISTS)) if (asked[name] === true && this.supports[name]) honored[name] = true;
    if (Array.isArray(asked.resourceSubscriptions) && this.supports.resourceSubscriptions) {
      honored.resourceSubscriptions = asked.resourceSubscriptions.filter((u) => typeof u === "string");
    }
    const id = request.id;
    return new Promise((resolve) => {
      const listener = {
        id, honored, ctx,
        end: () => { this.active.delete(listener); resolve({ resultType: "complete", _meta: { [META.subscription]: id } }); },
      };
      // The acknowledgement comes first: nothing is sent on a subscription before it.
      ctx.notify("notifications/subscriptions/acknowledged", { _meta: { [META.subscription]: id }, notifications: honored });
      this.active.add(listener);
      ctx.signal.addEventListener("abort", () => { this.active.delete(listener); resolve(undefined); }, { once: true });
    });
  }

  /** `to(principal)` picks whose menus changed; by default everyone's. */
  toolsChanged(to) { return this.#publish((h) => h.toolsListChanged, LISTS.toolsListChanged, {}, to); }
  promptsChanged(to) { return this.#publish((h) => h.promptsListChanged, LISTS.promptsListChanged, {}, to); }
  resourcesChanged(to) { return this.#publish((h) => h.resourcesListChanged, LISTS.resourcesListChanged, {}, to); }
  resourceUpdated(uri, to) { return this.#publish((h) => h.resourceSubscriptions?.includes(uri), "notifications/resources/updated", { uri }, to); }

  /** End every subscription, as a server does before it goes away. */
  end() { for (const l of [...this.active]) l.end(); }

  #publish(wants, method, params, to = () => true) {
    let sent = 0;
    for (const l of this.active) {
      if (wants(l.honored) && to(l.ctx.principal) && l.ctx.notify(method, { ...params, _meta: { [META.subscription]: l.id } })) sent++;
    }
    return sent;
  }
}
