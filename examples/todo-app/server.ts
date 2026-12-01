// SPDX-License-Identifier: Apache-2.0
//
// Minimal plantable demo for bbta. The point of this app is to provide a
// reproducible target for the bbta example demo + Bar A acceptance harness.
//
// Run:        bun examples/todo-app/server.ts          (default port 18800)
// Run alt:    PORT=18888 bun examples/todo-app/server.ts
//
// Plants (M7+ uses these in the Bar A acceptance harness):
//   ?plant=console-error  — emits a console.error() when the Add button is clicked
//   ?plant=slow-add       — adds a 2s delay to the Add handler (duration-drift)
//   ?plant=network-500    — makes /api/items return 500 on submit
//   ?plant=baseline-warn  — emits a console.warn() on page load (no act required).
//                           Iter 14: forces warningCursorBefore > 0 in bar-b so
//                           the per-class cursor split is exercised against
//                           non-zero baseline noise (Advisor iter-13 caveat 2).
//
// The plant flag is read once at page load and embedded in the HTML; bbta
// reads the deployed page state, not the server flag.

const PORT = Number(process.env["PORT"] ?? 18800);

// bbta-demo control (iter-47): interactive elements whose id is in this set are
// omitted from the rendered HTML, simulating a "deploy" that removed a control at
// the SAME URL. Toggled at runtime via POST /__demo/hide?id=<id> and /__demo/reset.
// This is the fixture for the selector-vanished oracle's live positive-catch (ISC-463).
const hiddenIds = new Set<string>();

// bbta-demo control (iter-48): when "toolbar" is present, render a group of 5 extra
// buttons — a large, single-shot shape change (7 buttons → 2) for the dom-shape-drift
// oracle's live positive-catch (ISC-473). Default-empty, so the default page is
// unchanged for every other test (same additive discipline as hiddenIds). Toggled via
// POST /__demo/extra?id=toolbar and cleared by /__demo/reset.
const demoExtras = new Set<string>();

function renderExtras(): string {
  if (!demoExtras.has("toolbar")) return "";
  return Array.from(
    { length: 5 },
    (_v, i) => `<button id="extra-${i}" type="button" data-testid="extra-${i}">Extra ${i}</button>`,
  ).join("\n  ");
}

function renderHtml(plant: string | null): string {
  const plantScript = (() => {
    if (plant === "console-error") {
      return `console.error("[bbta-plant] console-error fired from Add button at " + new Date().toISOString());`;
    }
    if (plant === "baseline-warn") {
      // Iter 14: fires console.warn from the Add button (NOT page load) so
      // the captureScript — installed via interceptor eval AFTER navigation
      // completes — actually catches it. Bar B uses this to prove the
      // per-class cursor split matters: warning fires in act window →
      // warningDelta > 0 → console-error oracle must still return "ok".
      return `console.warn("[bbta-baseline] warning fired from Add button at " + new Date().toISOString());`;
    }
    if (plant === "probe-handler") {
      // Iter 15 probe: the Add button's click handler emits a console.error
      // whenever it fires, with the event's isTrusted flag and the actual
      // event.target tagName visible. The probe runs the SAME page through
      // two act paths (driver.act(ref) and selectorResolver-via-eval) and
      // compares the captured events. Falsifies hypotheses about why the
      // opaque-ref path doesn't fire handlers in Explore mode.
      return `console.error("[bbta-probe] add-handler fired isTrusted=" + (event && event.isTrusted) + " targetTag=" + (event && event.target && event.target.tagName) + " currentTargetTag=" + (event && event.currentTarget && event.currentTarget.tagName));`;
    }
    if (plant === "probe-handler-strict") {
      // Iter 15 probe (Advisor post-BUILD risk-1): same as probe-handler BUT
      // GATED on isTrusted. Frameworks (React forms, anti-bot guards, OAuth
      // popups, payment confirms) routinely filter synthetic events by
      // `if (!event.isTrusted) return;`. Any iter-16 eval-based click
      // workaround MUST also fail this gate; the probe encodes the
      // portability claim. CDP Input.dispatchMouseEvent at the driver layer
      // is the only path that produces isTrusted=true and bypasses the gate.
      return `if (event && !event.isTrusted) { return; } console.error("[bbta-probe-strict] handler fired with trusted event");`;
    }
    if (plant === "probe-handler-strict-enter") {
      // Iter 20 probe (Advisor risk-1 on `--keys`): empirical measurement of
      // whether Interceptor's `act <ref> --keys "Enter"` produces
      // isTrusted=true or inherits the same isTrusted=false ceiling as
      // act/actBySelector/actByRoleAndLabel/actByTestId. A keydown listener
      // attached to the textbox is GATED on event.isTrusted; if --keys
      // produces synthetic keystrokes (isTrusted=false), handler short-
      // circuits and errorDelta=0 — ceiling confirmed. If --keys produces
      // trusted keystrokes (isTrusted=true), handler fires and errorDelta=1
      // — unlock discovered, doctrine update needed. Probe asserts errorDelta=0
      // as the iter-19 doctrine-aligned expectation; failure surfaces the
      // unlock explicitly. Plant attaches in addition to the existing add-btn
      // click handler so the page shape (form, inputs, buttons) is unchanged.
      // The plant doesn't affect addBtn click handler (returns "" for
      // addBtn-injected plantScript when plant is probe-handler-strict-enter,
      // matching the form-existing default).
      return "";  // addBtn click handler unchanged; keydown listener added below in extraScripts
    }
    if (plant === "slow-add") {
      return `await new Promise(r => setTimeout(r, 2000));`;
    }
    return "";
  })();

  const networkPlant = plant === "network-500" ? "true" : "false";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>bbta example — todo</title>
  <meta name="bbta-plant" content="${plant ?? "none"}">
</head>
<body>
  <h1>bbta example app</h1>
  <p>Minimal plantable todo demo. <span data-testid="plant-tag">plant=${plant ?? "none"}</span></p>

  <form id="add-form">
    <label for="task-input">Task</label>
    <input id="task-input" name="task" type="text" data-testid="task-input" autocomplete="off">
    <input id="email-input" name="email" type="email" data-testid="email-input" autocomplete="off" placeholder="your@email">
    <button id="add-btn" type="button" data-testid="add-btn">Add</button>
  </form>

  <ul id="task-list" data-testid="task-list"></ul>

  ${hiddenIds.has("clear-btn") ? "" : '<button id="clear-btn" type="button" data-testid="clear-btn">Clear All</button>'}
  ${renderExtras()}

  <script>
    const list = document.getElementById("task-list");
    const taskInput = document.getElementById("task-input");
    const emailInput = document.getElementById("email-input");
    const addBtn = document.getElementById("add-btn");
    const clearBtn = document.getElementById("clear-btn");
    const networkPlant = ${networkPlant};

    addBtn.addEventListener("click", async (event) => {
      ${plantScript}
      const v = taskInput.value.trim();
      if (v.length === 0) return;
      const email = (emailInput.value || "").trim();
      if (networkPlant) {
        try {
          await fetch("/api/items?plant=500", { method: "POST" });
        } catch (e) { /* swallow — defect should already be observable in net log */ }
      }
      const li = document.createElement("li");
      li.dataset.testid = "task-row";
      li.textContent = v + (email.length > 0 ? " (" + email + ")" : "");
      list.appendChild(li);
      taskInput.value = "";
    });

    clearBtn.addEventListener("click", () => {
      list.innerHTML = "";
    });

    // Iter 20 probe: keydown(Enter) handler gated on isTrusted. Measures
    // whether Interceptor act --keys Enter produces synthetic
    // (isTrusted=false) or trusted (isTrusted=true) keystrokes. Attached
    // ONLY when plant=probe-handler-strict-enter so other probes are
    // unaffected.
    if (${JSON.stringify(plant)} === "probe-handler-strict-enter") {
      taskInput.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        if (!event.isTrusted) return;
        console.error("[bbta-probe-strict-enter] handler fired with trusted Enter event keyCode=" + event.keyCode);
      });
    }
  </script>
</body>
</html>`;
}

const server = Bun.serve({
  port: PORT,
  async fetch(req): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      return new Response("ok\n", { headers: { "content-type": "text/plain" } });
    }
    if (url.pathname === "/api/items" && req.method === "POST") {
      const plant = url.searchParams.get("plant");
      if (plant === "500") {
        return new Response(JSON.stringify({ error: "planted" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const plant = url.searchParams.get("plant");
      return new Response(renderHtml(plant), {
        headers: { "content-type": "text/html" },
      });
    }
    if (url.pathname === "/__demo/hide" && req.method === "POST") {
      const id = url.searchParams.get("id");
      if (id !== null) hiddenIds.add(id);
      return new Response(JSON.stringify({ hidden: [...hiddenIds] }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/__demo/extra" && req.method === "POST") {
      const id = url.searchParams.get("id");
      if (id !== null) demoExtras.add(id);
      return new Response(JSON.stringify({ extras: [...demoExtras] }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/__demo/reset" && req.method === "POST") {
      hiddenIds.clear();
      demoExtras.clear();
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }
    return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
  },
});

console.log(`bbta example todo-app listening at ${server.url.toString()}`);
console.log(`  plants: ?plant=console-error | ?plant=slow-add | ?plant=network-500`);
process.on("SIGINT", () => { server.stop(); process.exit(0); });
