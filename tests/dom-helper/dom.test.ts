/// <reference lib="dom.iterable" />
// Smoke tests for the minimal DOM in tests/dom-helper. These keep the test
// environment itself honest: message-list and chat tests lean on these
// behaviors (innerHTML round-trip, dataset proxy, bubbling events, selectors).
// Iteration over querySelector()/children results needs dom.iterable.

import { describe, it, expect } from "bun:test";
import { FakeWebSocket } from "./index.ts";

describe("dom-helper", () => {
  it("installs document and window globals", () => {
    expect(typeof document).toBe("object");
    expect(typeof window).toBe("object");
    expect(document.body.tagName).toBe("BODY");
  });

  it("creates, inserts, moves and removes nodes", () => {
    const el = document.createElement("div");
    const a = document.createElement("span");
    const b = document.createElement("b");
    el.appendChild(a);
    el.insertBefore(b, a);
    expect(el.innerHTML).toBe("<b></b><span></span>");
    b.remove();
    expect(el.children).toHaveLength(1);
    expect(a.parentNode).toBe(el);
  });

  it("parses innerHTML with attributes, entities, void tags and comments", () => {
    const el = document.createElement("div");
    el.innerHTML = `<p class="a b" data-x="1 &amp; 2">hi &lt;there&gt;<br><img src="/x.png"><!-- note --></p>`;
    const p = el.querySelector("p")!;
    expect(p.classList.contains("a")).toBe(true);
    expect(p.dataset.x).toBe("1 & 2");
    expect(p.textContent).toBe("hi <there>");
    expect([...p.children].map((c) => c.tagName)).toEqual(["BR", "IMG"]);
    expect(el.innerHTML).toContain("<!-- note -->");
  });

  it("textContent setter replaces children; getter concatenates", () => {
    const el = document.createElement("div");
    el.innerHTML = "<b>one</b><i>two</i>";
    expect(el.textContent).toBe("onetwo");
    el.textContent = "plain <tag>";
    expect(el.innerHTML).toBe("plain &lt;tag&gt;");
  });

  // Ops legend for the bench (bench-instrument.ts): one op per call of a
  // public mutator -- 0 createElement, 1 appendChild, 2 insertBefore,
  // 3 remove, 4 setAttribute, 5 textContent, 6 innerHTML, 7 dataWrite (a
  // text node's `data` write + one per document.createTextNode; the
  // mount's text paths, unmeasured before this op existed -- see the
  // bench-instrument.ts header). The fake-DOM half of that contract:
  //   - `data` must stay a PROTOTYPE ACCESSOR. A plain instance field is
  //     invisible to the instrument's prototype hook and would read zero.
  //   - a node's BIRTH must not double-charge. createTextNode is the
  //     counted event; the constructor, the textContent setter's own
  //     `new DText` and the innerHTML parser materialize text WITHOUT a
  //     data write.
  describe("text node data (the bench's dataWrite op)", () => {
    it("`data` is a prototype accessor, not an own instance field", () => {
      const t = document.createTextNode("hello");
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(t), "data");
      expect(typeof desc?.get).toBe("function");
      expect(typeof desc?.set).toBe("function");
      expect(Object.prototype.hasOwnProperty.call(t, "data")).toBe(false);
      expect(t.data).toBe("hello");
    });

    it("every `data` write is observable through the accessor, exactly once", () => {
      const proto = Object.getPrototypeOf(document.createTextNode("")) as { data: string };
      const orig = Object.getOwnPropertyDescriptor(proto, "data")!;
      const writes: string[] = [];
      Object.defineProperty(proto, "data", {
        ...orig,
        set(this: unknown, v: string) {
          writes.push(v);
          orig.set!.call(this, v);
        },
      });
      try {
        const t = document.createTextNode("birth"); // birth: the constructor, NOT a write
        expect(writes).toEqual([]);
        t.data = "patched";
        t.data = "patched again";
        expect(writes).toEqual(["patched", "patched again"]);
        expect(t.textContent).toBe("patched again");
        const host = document.createElement("p");
        host.appendChild(t);
        expect(host.innerHTML).toBe("patched again"); // serialization reads the same slot
      } finally {
        Object.defineProperty(proto, "data", orig);
      }
    });

    it("birth is not a write: createTextNode, the textContent setter and the parser add no data write", () => {
      const proto = Object.getPrototypeOf(document.createTextNode("")) as { data: string };
      const orig = Object.getOwnPropertyDescriptor(proto, "data")!;
      let writes = 0;
      Object.defineProperty(proto, "data", {
        ...orig,
        set(this: unknown, v: string) {
          writes++;
          orig.set!.call(this, v);
        },
      });
      try {
        document.createTextNode("x");
        const el = document.createElement("div");
        el.textContent = "one"; // replace children with a fresh text node
        el.innerHTML = "<b>two</b> three"; // parse path materializes two text nodes
        expect(writes).toBe(0);
        expect(el.textContent).toBe("two three");
      } finally {
        Object.defineProperty(proto, "data", orig);
      }
    });

    it("a text node's own textContent write hits the same single slot", () => {
      const t = document.createTextNode("a");
      t.textContent = "b";
      expect(t.data).toBe("b");
    });
  });

  it("classList toggles and stays in sync with the class attribute", () => {
    const el = document.createElement("div");
    el.classList.add("x", "y");
    expect(el.getAttribute("class")).toBe("x y");
    el.classList.toggle("hidden");
    expect(el.classList.contains("hidden")).toBe(true);
    el.classList.remove("x", "hidden");
    expect(el.getAttribute("class")).toBe("y");
  });

  it("dataset proxies data-* attributes both directions", () => {
    const el = document.createElement("div");
    el.dataset.blockIndex = "3";
    expect(el.getAttribute("data-block-index")).toBe("3");
    expect(el.dataset.blockIndex).toBe("3");
    delete el.dataset.blockIndex;
    expect(el.hasAttribute("data-block-index")).toBe(false);
  });

  // Boolean reflection (hidden/disabled/checked): the JSX runtime writes
  // ATTRIBUTES while imperative webui code reads/writes PROPERTIES, so the
  // fake DOM reflects the accessors onto the attributes (index.ts). The
  // presence semantics and both write paths are pinned here.
  describe("boolean attribute reflection (hidden, disabled, checked)", () => {
    it("property set writes the empty-string attribute; property get reads presence", () => {
      const btn = document.createElement("button");
      expect(btn.hidden).toBe(false); // absent attribute reads false, never undefined
      btn.hidden = true;
      expect(btn.getAttribute("hidden")).toBe(""); // presence-based: empty string
      expect(btn.hidden).toBe(true);
      btn.hidden = false;
      expect(btn.hasAttribute("hidden")).toBe(false); // setting false removes it
      expect(btn.hidden).toBe(false);
    });

    it("setAttribute / removeAttribute keep the property in sync", () => {
      const box = document.createElement("input");
      box.setAttribute("checked", "");
      expect(box.checked).toBe(true);
      box.setAttribute("disabled", "false"); // HTML truth: presence is presence, any value
      expect(box.disabled).toBe(true);
      box.removeAttribute("disabled");
      expect(box.disabled).toBe(false);
    });

    it("both write paths serialize identically", () => {
      const h1 = document.createElement("div");
      const h2 = document.createElement("div");
      const byProp = document.createElement("button");
      const byAttr = document.createElement("button");
      byProp.disabled = true;
      byAttr.setAttribute("disabled", "");
      h1.appendChild(byProp);
      h2.appendChild(byAttr);
      expect(h1.innerHTML).toBe('<button disabled=""></button>');
      expect(h1.innerHTML).toBe(h2.innerHTML);
    });

    it("a disabled control ignores click() through either write path", () => {
      let fires = 0;
      const byAttr = document.createElement("button");
      const byProp = document.createElement("button");
      byAttr.addEventListener("click", () => fires++);
      byProp.addEventListener("click", () => fires++);
      byAttr.setAttribute("disabled", "");
      byProp.disabled = true;
      byAttr.click();
      byProp.click();
      expect(fires).toBe(0);
      byProp.disabled = false; // re-enabling drops the attribute and re-arms the click
      byProp.click();
      expect(fires).toBe(1);
    });
  });

  it("dispatches events with bubbling and removal", () => {
    const parent = document.createElement("div");
    const child = document.createElement("button");
    parent.appendChild(child);
    const seen: string[] = [];
    const onChild = () => seen.push("child");
    const onParent = () => seen.push("parent");
    child.addEventListener("click", onChild);
    parent.addEventListener("click", onParent);
    child.click();
    expect(seen).toEqual(["child", "parent"]);
    child.removeEventListener("click", onChild);
    child.click();
    expect(seen).toEqual(["child", "parent", "parent"]);
  });

  it("supports stopPropagation and preventDefault", () => {
    const parent = document.createElement("div");
    const child = document.createElement("span");
    parent.appendChild(child);
    let parentFired = false;
    parent.addEventListener("click", () => (parentFired = true));
    child.addEventListener("click", (ev: unknown) => {
      (ev as { stopPropagation(): void }).stopPropagation();
      (ev as { preventDefault(): void }).preventDefault();
    });
    const handled = child.dispatchEvent(new Event("click"));
    expect(parentFired).toBe(false);
    expect(handled).toBe(false);
  });

  it("matches compound and :not selectors", () => {
    const el = document.createElement("div");
    el.innerHTML = `
      <div class="tool-call-block"><span>one</span></div>
      <div class="tool-call-block answered"><span>two</span></div>
      <div class="card question-card" data-task-id="t/1"></div>`;
    expect(el.querySelectorAll(".question-card")).toHaveLength(1);
    expect(el.querySelectorAll(".question-card:not(.answered)")).toHaveLength(1);
    expect(el.querySelectorAll('[data-task-id="t/1"]')).toHaveLength(1);
    expect(el.querySelector("span")!.textContent).toBe("one");
  });

  it("createDocumentFragment children move out on appendChild", () => {
    const frag = document.createDocumentFragment();
    frag.appendChild(document.createElement("i"));
    frag.appendChild(document.createElement("b"));
    const host = document.createElement("div");
    while (frag.firstChild) host.appendChild(frag.firstChild);
    expect(host.innerHTML).toBe("<i></i><b></b>");
    expect(frag.childNodes).toHaveLength(0);
  });

  // Surface the app-wiring suites (app-*.test.tsx) added; the composer, the
  // context-menu dismiss and the sidebar resize all lean on these.
  describe("form + style + document surface", () => {
    it("form-associated elements carry a form back-reference; requestSubmit submits it", () => {
      const form = document.createElement("form");
      const box = document.createElement("textarea");
      form.appendChild(box);
      let submitted = 0;
      form.addEventListener("submit", () => submitted++);
      expect((box as unknown as { form: unknown }).form).toBe(form);
      (form as unknown as { requestSubmit: () => void }).requestSubmit();
      expect(submitted).toBe(1);
      // Outside a form: null, and `el.form?.requestSubmit()` stays a no-op.
      expect((document.createElement("input") as unknown as { form: unknown }).form).toBeNull();
    });

    it("value and the caret are plain fields; setSelectionRange moves the caret", () => {
      const box = document.createElement("textarea") as unknown as {
        value: string;
        selectionStart: number | null;
        selectionEnd: number | null;
        setSelectionRange: (a: number, b: number) => void;
      };
      expect(box.value).toBe("");
      box.value = "hello";
      box.setSelectionRange(3, 3);
      expect(box.selectionStart).toBe(3);
      expect(box.selectionEnd).toBe(3);
    });

    it("style.setProperty/getProperty round-trips custom properties", () => {
      const style = (document.documentElement as unknown as {
        style: { setProperty: (n: string, v: string) => void; getPropertyValue: (n: string) => string };
      }).style;
      style.setProperty("--x", "12px");
      expect(style.getPropertyValue("--x")).toBe("12px");
      expect(style.getPropertyValue("--nope")).toBe("");
    });

    it("contains() matches self and descendants only", () => {
      const outer = document.createElement("div");
      const inner = document.createElement("span");
      outer.appendChild(inner);
      expect(outer.contains(inner as unknown as Node)).toBe(true);
      expect(outer.contains(outer as unknown as Node)).toBe(true);
      expect(inner.contains(outer as unknown as Node)).toBe(false);
    });

    it("document-level listeners fire for direct dispatch, and plain payloads keep their fields", () => {
      const seen: unknown[] = [];
      const listener = (e: unknown) => seen.push(e);
      document.addEventListener("ctrl-shift-l-test", listener);
      const prevented = document.dispatchEvent({ type: "ctrl-shift-l-test", ctrlKey: true, shiftKey: true } as unknown as Event);
      document.removeEventListener("ctrl-shift-l-test", listener);
      expect(seen).toHaveLength(1);
      expect((seen[0] as { ctrlKey?: boolean }).ctrlKey).toBe(true);
      expect(prevented).toBe(true);
    });
  });

  it("FakeWebSocket records sends and fires handlers", () => {
    const ws = new FakeWebSocket("ws://example/ws");
    let opened = false;
    ws.onopen = () => (opened = true);
    ws.fireOpen();
    expect(opened).toBe(true);
    ws.send(JSON.stringify({ a: 1 }));
    expect(ws.sent).toEqual(['{"a":1}']);
    ws.close();
    expect(ws.readyState).toBe(3);
  });
});
