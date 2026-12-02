// Chromium smoke test: bundles client/web.ts for the browser, mounts the real ghostty-webgpu
// terminal in headless Chrome and checks that it renders, parses output, answers queries and
// searches its buffer without logging an error. It needs no GPU: ghostty-webgpu falls back from
// WebGPU to WebGL2 to Canvas 2D.
//
//   npm run smoke
//   CHROME_PATH=/path/to/chrome npm run smoke
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT_MS = 90_000;
const EVALUATE_TIMEOUT_MS = 20_000;
/** Lets the watchdog stop Chrome when the script has to give up. */
let liveChrome = null;

// `client/web.ts` imports `copyText` from the Paseo host. Outside Paseo that module does not exist,
// so the bundle gets a stand-in that records what was copied.
const HOST_UI_STUB = `export async function copyText(text) { window.__copied = text; }`;

function findChrome() {
  if (process.env.CHROME_PATH) {
    if (!existsSync(process.env.CHROME_PATH)) throw new Error(`CHROME_PATH does not exist: ${process.env.CHROME_PATH}`);
    return process.env.CHROME_PATH;
  }
  const candidates = [];
  if (process.platform === "win32") {
    for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      if (base) candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
    }
    for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]]) {
      if (base) candidates.push(path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
  } else {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
      for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
        if (dir) candidates.push(path.join(dir, name));
      }
    }
  }
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new Error("No Chrome or Chromium found. Set CHROME_PATH to its executable.");
  return found;
}

async function bundle() {
  const result = await build({
    stdin: {
      contents: `export { mountTerminal } from "./client/web";`,
      resolveDir: root,
      sourcefile: "smoke-entry.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "GhosttyWeb",
    platform: "browser",
    target: "es2022",
    logLevel: "warning",
    logOverride: { "empty-import-meta": "silent" },
    plugins: [
      {
        name: "host-ui-stub",
        setup(b) {
          b.onResolve({ filter: /^@getpaseo\/plugin\/client\/ui$/ }, () => ({ path: "host-ui", namespace: "host-ui-stub" }));
          b.onLoad({ filter: /.*/, namespace: "host-ui-stub" }, () => ({ contents: HOST_UI_STUB, loader: "js" }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>ghosty-terminal smoke</title>
<body style="margin:0;background:#1e1e1e">
<div id="term" style="position:relative;width:800px;height:400px"></div>
<script src="/bundle.js"></script>`;

function serve(script) {
  const server = createServer((request, response) => {
    const url = request.url?.split("?")[0];
    if (url === "/bundle.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end(script);
    } else if (url === "/") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(PAGE);
    } else {
      response.writeHead(204);
      response.end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function launchChrome(chromePath, userDataDir) {
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--mute-audio",
    "--hide-scrollbars",
    "--window-size=1000,700",
    "about:blank",
  ];
  if (process.platform === "linux") {
    // Sandboxing needs user namespaces that CI containers often forbid, and runners have no GPU.
    args.push("--no-sandbox", "--disable-dev-shm-usage", "--use-angle=swiftshader", "--enable-unsafe-swiftshader");
  }
  if (process.env.SMOKE_CHROME_ARGS) args.push(...process.env.SMOKE_CHROME_ARGS.split(/\s+/).filter(Boolean));
  const child = spawn(chromePath, args, { stdio: ["ignore", "ignore", "pipe"] });
  liveChrome = child;
  return new Promise((resolve, reject) => {
    let output = "";
    const fail = (message) => reject(new Error(`${message}\n${output.trim()}`));
    child.once("error", (error) => fail(`Could not start Chrome (${chromePath}): ${error.message}`));
    child.once("exit", (code) => fail(`Chrome exited early with code ${code}.`));
    child.stderr.on("data", (chunk) => {
      output += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match) {
        child.removeAllListeners("exit");
        resolve({ child, endpoint: match[1] });
      }
    });
  });
}

/** A minimal Chrome DevTools Protocol client over the browser's WebSocket endpoint. */
async function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error(`Could not connect to ${endpoint}`)), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  socket.addEventListener("close", () => {
    for (const entry of pending.values()) entry.reject(new Error(`${entry.method}: the browser closed the connection`));
    pending.clear();
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (!entry) return;
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
    } else {
      for (const listener of listeners) listener(message);
    }
  });
  return {
    send(method, params = {}, sessionId) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => pending.set(id, { method, resolve, reject }));
    },
    on(listener) {
      listeners.push(listener);
    },
    close() {
      socket.close();
    },
  };
}

const steps = [];
const failures = [];
let reported = 0;
const startedAt = Date.now();
/** Prints a step as passed unless a check since the previous step recorded a failure. */
function step(name, detail = "") {
  const passed = failures.length === reported;
  reported = failures.length;
  if (passed) steps.push(name);
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(5);
  console.log(`${passed ? "ok  " : "FAIL"} ${elapsed}s ${name}${detail ? `  ${detail}` : ""}`);
}

/** Runs in the page. `window.__smoke` keeps the terminal between evaluations. */
function mountScript(presentation) {
  return `(async () => {
  const smoke = (window.__smoke = { statuses: [], replies: [] });
  const colors = (background, foreground) => ({
    surface0: background, foreground, foregroundMuted: "#808080", accent: "#264f78", accentForeground: "#ffffff",
  });
  smoke.dark = { colors: colors("#1e1e1e", "#d4d4d4") };
  smoke.light = { colors: colors("#ffffff", "#1e1e1e") };
  smoke.font = (size) => ({ fontFamily: "monospace", fontSize: size, lineHeight: 1, fontLigatures: false });
  smoke.handle = await GhosttyWeb.mountTerminal({
    parent: document.getElementById("term"),
    theme: smoke.dark,
    font: smoke.font(14),
    presentation: ${JSON.stringify(presentation)},
    onData: (data) => smoke.replies.push(data),
    onResize: () => {},
    onExternalLink: () => {},
    resolveFile: async () => null,
    onOpenFile: () => {},
    onFindRequest: () => {},
    onFindStatus: (status) => smoke.statuses.push(status),
  });
  const canvas = document.querySelector("#term canvas");
  return { backend: smoke.handle.backend, cols: smoke.handle.cols, rows: smoke.handle.rows,
    canvas: canvas ? { width: canvas.width, height: canvas.height } : null };
})()`;
}

// Waits for two animation frames, but not forever: a throttled tab may skip them.
const FRAMES = `new Promise((resolve) => {
  const done = () => setTimeout(resolve, 100);
  setTimeout(done, 1000);
  requestAnimationFrame(() => requestAnimationFrame(done));
})`;

/** Searches the terminal buffer and returns the final status; this reads text back through the emulator. */
function findScript(query, regex) {
  return `(async () => {
    const smoke = window.__smoke;
    smoke.statuses.length = 0;
    smoke.handle.find(${JSON.stringify(query)}, { caseSensitive: true, regex: ${regex} });
    const deadline = performance.now() + 8000;
    for (;;) {
      const last = smoke.statuses[smoke.statuses.length - 1];
      if (last && last.state !== "searching") return last;
      if (performance.now() > deadline) throw new Error("find never finished for " + ${JSON.stringify(query)});
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })()`;
}

async function main() {
  const problems = [];
  const userDataDir = mkdtempSync(path.join(tmpdir(), "ghosty-smoke-"));
  let chrome;
  let http;
  let cdp;
  try {
    const chromePath = findChrome();
    step("find Chrome", chromePath);
    const script = await bundle();
    step("bundle client/web.ts for the browser", `${(script.length / 1024).toFixed(0)} KiB`);

    http = await serve(script);
    step("serve the page", `http://127.0.0.1:${http.port}/`);

    chrome = await launchChrome(chromePath, userDataDir);
    cdp = await connect(chrome.endpoint);
    const version = await cdp.send("Browser.getVersion");
    step("launch headless Chrome", version.product);

    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => cdp.send(method, params, sessionId);
    const evaluate = async (expression) => {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`page evaluation timed out: ${expression.trim().slice(0, 120)}`)), EVALUATE_TIMEOUT_MS);
      });
      const result = await Promise.race([
        page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
        timeout,
      ]).finally(() => clearTimeout(timer));
      if (result.exceptionDetails) {
        const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
        throw new Error(`page evaluation failed: ${detail}`);
      }
      return result.result.value;
    };

    cdp.on((message) => {
      if (message.sessionId !== sessionId) return;
      const { method, params } = message;
      if (method === "Runtime.consoleAPICalled") {
        const text = params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(" ");
        if (params.type === "error" || params.type === "assert") problems.push(`console.${params.type}: ${text}`);
        else if (params.type === "warning") console.log(`warn ${text}`);
      } else if (method === "Runtime.exceptionThrown") {
        problems.push(`uncaught exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
      } else if (method === "Log.entryAdded" && params.entry.level === "error") {
        problems.push(`browser log: ${params.entry.text} ${params.entry.url ?? ""}`.trim());
      }
    });
    await page("Runtime.enable");
    await page("Log.enable");
    await page("Page.enable");
    await page("Page.navigate", { url: `http://127.0.0.1:${http.port}/` });
    for (const deadline = Date.now() + 15_000; ; ) {
      if ((await evaluate("typeof GhosttyWeb")) === "object") break;
      if (Date.now() > deadline) throw new Error("The bundle did not load in the page.");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    step("load the bundle in the page");

    // `immediate` is the plugin default (low-latency, prefers WebGL2); `frame` syncs to the display.
    for (const presentation of ["immediate", "frame"]) {
      const label = (name) => `[${presentation}] ${name}`;

      const mounted = await evaluate(mountScript(presentation));
      if (!mounted.backend || mounted.backend === "unknown") failures.push(`no renderer backend reported (${mounted.backend})`);
      if (!(mounted.cols >= 20 && mounted.rows >= 5)) failures.push(`unexpected grid ${mounted.cols}x${mounted.rows}`);
      if (!mounted.canvas || mounted.canvas.width <= 0 || mounted.canvas.height <= 0) failures.push("no drawn canvas in the host element");
      step(label("mount the terminal"), `backend=${mounted.backend} grid=${mounted.cols}x${mounted.rows}`);

      await evaluate(`window.__smoke.handle.write("hello \\x1b[31mghosty\\x1b[0m smoke-12345\\r\\n")`);
      await evaluate(FRAMES);
      step(label("write text and wait for a rendered frame"));

      const plain = await evaluate(findScript("smoke-12345", false));
      if (plain.state !== "done" || plain.total !== 1) failures.push(`reading back written text: ${JSON.stringify(plain)}`);
      const styled = await evaluate(findScript("hello ghosty smoke", false));
      if (styled.total !== 1) failures.push(`styled text did not read back as plain text: ${JSON.stringify(styled)}`);
      const regex = await evaluate(findScript("gh[o]+sty", true));
      if (regex.total !== 1) failures.push(`regex find: ${JSON.stringify(regex)}`);
      const invalid = await evaluate(findScript("(", true));
      if (invalid.state !== "invalid") failures.push(`an invalid regex was not reported: ${JSON.stringify(invalid)}`);
      step(label("read the text back from the emulator buffer"));

      await evaluate(`(() => {
        const handle = window.__smoke.handle;
        handle.write("y".repeat(handle.cols - 4) + "wrapneedle\\r\\n");
      })()`);
      const crossing = await evaluate(findScript("wrapneedle", false));
      if (crossing.total !== 1) failures.push(`a match across a soft wrap was not found: ${JSON.stringify(crossing)}`);
      step(label("find a match that crosses a soft-wrapped row"));

      await evaluate(`(() => { window.__smoke.replies.length = 0; window.__smoke.handle.write("\\x1b[6n\\x1b_Gi=31,a=q;\\x1b\\\\"); })()`);
      const replies = await evaluate(`(async () => {
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          const joined = window.__smoke.replies.join("");
          if (/\\x1b\\[\\d+;\\d+R/.test(joined) && joined.includes("\\x1b_Gi=31;OK\\x1b\\\\")) return joined;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return window.__smoke.replies.join("");
      })()`);
      if (!/\x1b\[\d+;\d+R/.test(replies)) failures.push(`no cursor position report: ${JSON.stringify(replies)}`);
      if (!replies.includes("\x1b_Gi=31;OK\x1b\\")) failures.push(`no Kitty graphics capability reply: ${JSON.stringify(replies)}`);
      step(label("answer a cursor position request and a Kitty graphics query"));

      await evaluate(`(() => {
        const smoke = window.__smoke;
        smoke.handle.setTheme(smoke.light);
        smoke.handle.setFont(smoke.font(16));
        smoke.handle.fit();
      })()`);
      await evaluate(FRAMES);
      step(label("switch theme and font live"));

      await evaluate(`window.__smoke.handle.reset()`);
      await evaluate(FRAMES);
      const afterReset = await evaluate(findScript("smoke-12345", false));
      if (afterReset.total !== 0) failures.push(`reset left text behind: ${JSON.stringify(afterReset)}`);
      step(label("reset clears the screen and scrollback"));

      const left = await evaluate(`(() => {
        window.__smoke.handle.dispose();
        return document.getElementById("term").childNodes.length;
      })()`);
      if (left !== 0) failures.push(`dispose left ${left} node(s) in the host element`);
      step(label("dispose removes the terminal from the page"));
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    // Chrome may close the socket before it answers, so do not wait for the reply.
    cdp?.send("Browser.close").catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    cdp?.close();
    if (chrome) {
      await new Promise((resolve) => {
        if (chrome.child.exitCode !== null) return resolve();
        // Headless Chrome can take far longer than the test to shut down on its own.
        const timer = setTimeout(() => {
          chrome.child.kill("SIGKILL");
          resolve();
        }, 2000);
        chrome.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    http?.server.close();
    http?.server.closeAllConnections?.();
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Windows can keep a file locked for a moment after Chrome exits; the OS temp cleaner removes it.
    }
  }

  for (const problem of problems) failures.push(problem);
  if (failures.length > 0) {
    console.error(`\nSmoke test FAILED (${steps.length} step(s) passed):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    return 1;
  }
  console.log(`\nSmoke test passed: ${steps.length} steps, no errors logged.`);
  return 0;
}

const watchdog = setTimeout(() => {
  console.error(`Smoke test timed out after ${TIMEOUT_MS / 1000}s.`);
  liveChrome?.kill("SIGKILL");
  process.exit(1);
}, TIMEOUT_MS);

process.exit(await main());
