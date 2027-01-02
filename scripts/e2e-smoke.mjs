#!/usr/bin/env node
/**
 * Comprehensive live E2E test suite for the compiled native `t3-relay` binary.
 *
 * Exercises:
 *   - `t3-relay install --dir ...`
 *   - `t3-relay start -p PORT --token TOKEN` (detached daemon + log + PID + token via env)
 *   - Loopback HTTP endpoints (`/json/version`, `/json/list`, `/health`)
 *   - Security checks (constant-time `?token=` auth, `Origin` enforcement, no secret logging)
 *   - Discarded-tab safety (bulk `Target.setAutoAttach` NEVER wakes sleeping tabs; explicit
 *     single-tab attach sends `wake: true` for ONLY that tab)
 *   - Multi-client CDP multiplexing (supervisor + worker double-connection + tab->page auto-attach)
 *   - 2 MiB base64 screenshot transfer over both WebSocket legs (64-bit RFC 6455 framing)
 *   - Real OOPIF child session routing
 *   - Native Blood CLI browser commands (`eval`, `screenshot -o`, `snapshot`, `open`, `close`)
 *   - Live native stdio MCP server (`t3-relay mcp`: `initialize`, `tools/list`, `tools/call`)
 *   - Abrupt TCP disconnect resilience (SIGPIPE immunity)
 *   - Duplicate-bind adoption (`EADDRINUSE` -> adopt live relay)
 *   - `t3-relay status [--json]`, `t3-relay tabs [--json]`, and `t3-relay stop`
 */
import { rejects } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const BIN = path.resolve(process.argv[2] ?? "build/t3-relay");
const PORT = 19225;
const TOKEN = "e2e-secret-token+with/special chars";

function runBin(args, opts = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(BIN, args, { env, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", d => (stdout += d.toString()));
		child.stderr.on("data", d => (stderr += d.toString()));
		child.on("error", reject);
		child.on("close", code => {
			if (code !== 0) reject(new Error(`${BIN} ${args.join(" ")} exited ${code}: ${stderr || stdout}`));
			else resolve(stdout);
		});
		if (opts.input !== undefined) child.stdin.write(opts.input);
		child.stdin.end();
	});
}

function assert(cond, msg) {
	if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function httpGet(port, reqPath, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET", headers }, res => {
			let body = "";
			res.on("data", chunk => (body += chunk));
			res.on("end", () => resolve({ status: res.statusCode, body }));
		});
		req.on("error", reject);
		req.end();
	});
}

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, label, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const val = await predicate();
		if (val) return val;
		await sleep(25);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "t3-relay-e2e-"));
const env = { ...process.env, HOME: tmpHome };

let startedDaemon = false;

try {
	console.log(`==> Testing binary: ${BIN}`);

	// 1. Test `t3-relay install`
	const extDir = path.join(tmpHome, "custom-ext");
	const installOut = execFileSync(BIN, ["install", "--dir", extDir], { env, encoding: "utf8" });
	assert(installOut.includes(extDir), "install output should mention target dir");
	for (const file of ["manifest.json", "background.js", "options.html", "options.js"]) {
		assert(fs.existsSync(path.join(extDir, file)), `missing installed file: ${file}`);
	}
	console.log("  [ok] install");

	// 2. Start detached background daemon via `t3-relay start` (grouping is enabled by default)
	const startOut = execFileSync(BIN, ["start", "-p", String(PORT), "--token", TOKEN, "-v"], {
		env,
		encoding: "utf8",
	});
	startedDaemon = true;
	assert(startOut.includes(`http://127.0.0.1:${PORT}`), `unexpected start output: ${startOut}`);
	const pidFile = path.join(tmpHome, ".t3-relay", `relay-${PORT}.pid`);
	const logFile = path.join(tmpHome, ".t3-relay", `relay-${PORT}.log`);
	assert(fs.existsSync(pidFile), "PID file should exist after start");
	assert(fs.existsSync(logFile), "log file should exist after start");
	console.log("  [ok] start (detached daemon + PID + log)");

	// 3. Pre-extension readiness & security gates
	const v0 = await httpGet(PORT, "/json/version");
	assert(v0.status === 503, `expected 503 before extension, got ${v0.status}`);

	const wsHeaders = {
		Upgrade: "websocket",
		Connection: "Upgrade",
		"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
		"Sec-WebSocket-Version": "13",
	};
	assert((await httpGet(PORT, "/ext", wsHeaders)).status === 401, "missing token must be 401");
	assert((await httpGet(PORT, "/ext?token=wrong", wsHeaders)).status === 401, "wrong token must be 401");
	assert(
		(await httpGet(PORT, "/cdp", { ...wsHeaders, Origin: "https://evil.example" })).status === 403,
		"cross-origin /cdp must be 403",
	);
	assert(
		(await httpGet(PORT, `/ext?token=${encodeURIComponent(TOKEN)}`, { ...wsHeaders, Origin: "https://evil.example" }))
			.status === 403,
		"web origin /ext must be 403",
	);
	console.log("  [ok] security gates (401 token / 403 origin / 503 pre-ready)");

	// 4. Connect simulated extension with 1 live tab (42) + 1 discarded tab (43)
	const extWs = new WebSocket(`ws://127.0.0.1:${PORT}/ext?token=${encodeURIComponent(TOKEN)}`);
	await new Promise((res, rej) => {
		extWs.onopen = res;
		extWs.onerror = rej;
	});

	const BIG_SCREENSHOT_LEN = 2 * 1024 * 1024; // 2 MiB base64 payload
	const bigPayload = "A".repeat(BIG_SCREENSHOT_LEN);
	const smallPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
	const extRpcs = [];
	let useBigShot = true;

	function attachMockExtHandler(sock) {
		sock.onmessage = ev => {
			const msg = JSON.parse(ev.data);
			if (msg.t !== "rpc") return;
			extRpcs.push(msg);
			if (msg.op === "attach") {
				sock.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
			} else if (msg.op === "group") {
				sock.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { grouped: { "42": 700 } } }));
			} else if (msg.op === "createTab") {
				sock.send(
					JSON.stringify({
						t: "rpcResult",
						id: msg.id,
						ok: true,
						result: {
							tab: {
								tabId: 99,
								url: msg.url,
								title: "New Tab",
								active: true,
								windowId: 1,
								pinned: false,
								groupId: -1,
								discarded: false,
							},
						},
					}),
				);
			} else if (msg.op === "removeTab") {
				sock.send(JSON.stringify({ t: "tabRemoved", tabId: msg.tabId }));
				sock.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
			} else if (msg.op === "send" && msg.method === "Page.captureScreenshot") {
				const data = useBigShot ? bigPayload : smallPngB64;
				sock.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { data } }));
			} else if (msg.op === "send" && msg.method === "Runtime.evaluate") {
				const expr = String(msg.params?.expression ?? "");
				const value = expr.includes("elements")
					? { url: "https://example.com/", title: "Example Domain", text: "Hello world", elements: [] }
					: expr.includes("document.title")
						? `title-of-${msg.tabId}`
						: { expr, tabId: msg.tabId, sessionId: msg.sessionId ?? null };
				sock.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { result: { type: typeof value, value } } }));
			} else if (msg.op === "send") {
				sock.send(
					JSON.stringify({
						t: "rpcResult",
						id: msg.id,
						ok: true,
						result: { method: msg.method, sessionId: msg.sessionId ?? null },
					}),
				);
			} else {
				sock.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
			}
		};
	}
	attachMockExtHandler(extWs);

	extWs.send(
		JSON.stringify({
			t: "hello",
			userAgent: "Mozilla/5.0 Helium/1.0 Chrome/136.0.0.0",
			browserVersion: "Chrome/136.0.0.0",
			tabs: [
				{ tabId: 1, url: "chrome://extensions", title: "Extensions", active: false, windowId: 1, pinned: false, groupId: -1, discarded: false },
				{ tabId: 42, url: "https://example.com/", title: "Example Domain", active: true, windowId: 1, pinned: false, groupId: -1, discarded: false },
				{ tabId: 43, url: "https://t3.codes/", title: "T3 Code", active: false, windowId: 1, pinned: false, groupId: -1, discarded: true },
			],
			attachedTabIds: [],
		}),
	);

	await waitFor(async () => (await httpGet(PORT, "/json/version")).status === 200, "/json/version 200");

	// 5. CLI `status --json` and `tabs [--json]` (verifying discarded count & badge)
	const statusJson = JSON.parse(execFileSync(BIN, ["status", "-p", String(PORT), "--json"], { env, encoding: "utf8" }));
	assert(
		statusJson.running === true && statusJson.ready === true && statusJson.tabs === 2 && statusJson.discarded === 1,
		`bad status json: ${JSON.stringify(statusJson)}`,
	);
	const tabsJson = JSON.parse(execFileSync(BIN, ["tabs", "-p", String(PORT), "--json"], { env, encoding: "utf8" }));
	assert(tabsJson.length === 2, `expected 2 eligible tabs, got ${tabsJson.length}`);
	const tabsText = execFileSync(BIN, ["tabs", "-p", String(PORT)], { env, encoding: "utf8" });
	assert(tabsText.includes("PAGE42 [active]") && tabsText.includes("PAGE43 [discarded]"), `unexpected tabs output: ${tabsText}`);
	console.log("  [ok] status & tabs CLI (with [active] / [discarded] state)");

	// 6. Supervisor + Worker multiplexing & discarded-tab safety on bulk setAutoAttach
	const supWs = new WebSocket(`ws://127.0.0.1:${PORT}/cdp`);
	const wrkWs = new WebSocket(`ws://127.0.0.1:${PORT}/cdp`);
	await Promise.all([
		new Promise((res, rej) => { supWs.onopen = res; supWs.onerror = rej; }),
		new Promise((res, rej) => { wrkWs.onopen = res; wrkWs.onerror = rej; }),
	]);
	const supMsgs = [];
	const wrkMsgs = [];
	supWs.onmessage = ev => supMsgs.push(JSON.parse(ev.data));
	wrkWs.onmessage = ev => wrkMsgs.push(JSON.parse(ev.data));

	supWs.send(JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } }));
	supWs.send(JSON.stringify({ id: 2, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } }));
	const tab42Attached = await waitFor(
		() => supMsgs.find(m => m.method === "Target.attachedToTarget" && m.params?.targetInfo?.targetId === "TAB42"),
		"supervisor TAB42 attach",
	);
	await waitFor(() => supMsgs.find(m => m.id === 2), "setAutoAttach reply");
	// CRITICAL: Discarded tab 43 must NEVER be attached/woken during bulk setAutoAttach!
	assert(!extRpcs.some(r => r.op === "attach" && r.tabId === 43), "bulk setAutoAttach MUST NOT wake discarded tab 43");

	const tabSession = tab42Attached.params.sessionId;
	supWs.send(JSON.stringify({ id: 3, sessionId: tabSession, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } }));
	const page42Attached = await waitFor(
		() => supMsgs.find(m => m.method === "Target.attachedToTarget" && m.params?.targetInfo?.targetId === "PAGE42"),
		"supervisor PAGE42 attach",
	);
	assert(page42Attached.params.sessionId.startsWith("SP42."), "expected SP42.* page session");

	const attachCountBefore = extRpcs.filter(r => r.op === "attach").length;
	wrkWs.send(JSON.stringify({ id: 10, method: "Target.attachToTarget", params: { targetId: "PAGE42", flatten: true } }));
	const wrkAttach = await waitFor(() => wrkMsgs.find(m => m.id === 10), "worker attach reply");
	const wrkPageSession = wrkAttach.result.sessionId;
	assert(extRpcs.filter(r => r.op === "attach").length === attachCountBefore, "worker must reuse existing debugger attachment");

	wrkWs.send(JSON.stringify({ id: 11, sessionId: wrkPageSession, method: "T3.claimTarget" }));
	await waitFor(() => extRpcs.find(r => r.op === "group"), "group RPC");
	console.log("  [ok] supervisor + worker CDP multiplexing & discarded-tab bulk safety");

	// 7. 2 MiB base64 screenshot payload round-trip over both WS legs!
	wrkWs.send(JSON.stringify({ id: 12, sessionId: wrkPageSession, method: "Page.captureScreenshot" }));
	const shotReply = await waitFor(() => wrkMsgs.find(m => m.id === 12), "2 MiB screenshot reply", 5000);
	assert(shotReply.result.data.length === BIG_SCREENSHOT_LEN, `expected ${BIG_SCREENSHOT_LEN} bytes, got ${shotReply.result.data.length}`);
	console.log("  [ok] 2 MiB screenshot transfer (64-bit RFC 6455 framing)");

	// 8. Real OOPIF child session routing
	extWs.send(
		JSON.stringify({
			t: "cdpEvent",
			tabId: 42,
			method: "Target.attachedToTarget",
			params: { sessionId: "OOPIF_77", targetInfo: { targetId: "F77", type: "iframe" } },
		}),
	);
	await waitFor(() => wrkMsgs.find(m => m.method === "Target.attachedToTarget" && m.params?.sessionId === "OOPIF_77"), "OOPIF attach event");
	wrkWs.send(JSON.stringify({ id: 13, sessionId: "OOPIF_77", method: "Runtime.evaluate", params: { expression: "2+2" } }));
	const oopifReply = await waitFor(() => wrkMsgs.find(m => m.id === 13), "OOPIF command reply");
	assert(oopifReply.result.result.value.sessionId === "OOPIF_77", "OOPIF sessionId should pass through verbatim");
	console.log("  [ok] OOPIF child session routing");

	// 9. Native Blood CLI browser commands (including explicit wake of discarded tab 43!)
	useBigShot = false;
	const evalLive = (await runBin(["eval", "42", "document.title", "-p", String(PORT)])).trim();
	assert(evalLive === '"title-of-42"', `unexpected eval output: ${evalLive}`);

	const evalSleep = (await runBin(["eval", "43", "document.title", "-p", String(PORT)])).trim();
	assert(evalSleep === '"title-of-43"', `unexpected eval on sleeping tab: ${evalSleep}`);
	const wakeRpc = extRpcs.find(r => r.op === "attach" && r.tabId === 43);
	assert(wakeRpc && wakeRpc.wake === true, "explicit single-tab eval must send wake:true for discarded tab 43");

	const shotPath = path.join(tmpHome, "out.png");
	const shotOut = await runBin(["screenshot", "42", "-o", shotPath, "-p", String(PORT)]);
	assert(shotOut.includes("Saved") && fs.existsSync(shotPath), "screenshot file must be written");
	const pngBytes = fs.readFileSync(shotPath);
	assert(pngBytes[0] === 0x89 && pngBytes[1] === 0x50 && pngBytes[2] === 0x4e && pngBytes[3] === 0x47, "decoded output must have PNG magic bytes");

	const snapOut = JSON.parse(await runBin(["snapshot", "example.com", "-p", String(PORT)]));
	assert(snapOut.title === "Example Domain", `unexpected snapshot: ${JSON.stringify(snapOut)}`);

	const openJson = JSON.parse(await runBin(["open", "https://example.org", "--json", "-p", String(PORT)]));
	assert(openJson.targetId === "PAGE99", `unexpected open output: ${JSON.stringify(openJson)}`);
	const createRpc = extRpcs.find(r => r.op === "createTab");
	assert(createRpc && createRpc.background === true, `open must default to background:true, got ${JSON.stringify(createRpc)}`);
	await runBin(["close", "99", "-p", String(PORT)]);
	console.log("  [ok] native CLI verbs (eval, explicit wake, screenshot PNG decode, snapshot, background open, close)");

	// 9b. Background-mode focus-steal guard & debugger-free scripting + CSP fallback E2E
	wrkWs.send(JSON.stringify({ id: 14, sessionId: wrkPageSession, method: "Page.bringToFront" }));
	await waitFor(() => wrkMsgs.find(m => m.id === 14), "Page.bringToFront background reply");
	assert(!extRpcs.some(r => r.op === "send" && r.method === "Page.bringToFront"), "background mode must intercept Page.bringToFront");
	wrkWs.send(JSON.stringify({ id: 15, method: "Target.activateTarget", params: { targetId: "PAGE42" } }));
	await waitFor(() => wrkMsgs.find(m => m.id === 15), "Target.activateTarget background reply");
	assert(!extRpcs.some(r => r.op === "activateTab"), "background mode must not call activateTab without forceFocus");

	// Re-announce hello with scripting capability and verify ZERO debugger attach on snapshot/click/type/navigate/eval + CSP fallback!
	const extWs2 = new WebSocket(`ws://127.0.0.1:${PORT}/ext?token=${encodeURIComponent(TOKEN)}`);
	await new Promise((res, rej) => {
		extWs2.onopen = res;
		extWs2.onerror = rej;
	});
	const scriptRpcs = [];
	let rejectAttach = true;
	let loseSession = true;
	const uploadPath = path.join(tmpHome, 'tiny "file".PNG');
	fs.writeFileSync(uploadPath, Buffer.from([0, 128, 255]));
	extWs2.onmessage = ev => {
		const msg = JSON.parse(ev.data);
		if (msg.t !== "rpc") return;
		scriptRpcs.push(msg);
		if (msg.op === "snapshotTab") {
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { result: { url: "https://script.example/", title: "Silent Snapshot", text: "No banner", elements: [] } } }));
		} else if (msg.op === "group") {
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { grouped: { "44": 701 } } }));
		} else if (msg.op === "navigateTab") {
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { url: msg.url } }));
		} else if (msg.op === "clickSelector") {
			assert(msg.scroll === false && msg.focus === false, "click must default to scroll:false, focus:false");
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { result: { clicked: true, tag: "button", text: "Go" } } }));
		} else if (msg.op === "typeSelector") {
			assert(msg.scroll === false && msg.focus === false, "type must default to scroll:false, focus:false");
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { result: { typed: true, tag: "input", length: msg.text.length } } }));
		} else if (msg.op === "selectOption") {
			assert(msg.args.selector === "#country" && msg.args.index === 0, "zero index lost in transit");
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { result: { selected: true, index: 0 } } }));
		} else if (msg.op === "uploadFile") {
			assert(msg.args.files.length === 2 && msg.args.files.every(f =>
				f.type === "image/png" && f.name === path.basename(uploadPath) && f.data === "AID/"), "incorrect upload metadata or bytes");
			assert(!ev.data.includes(tmpHome), "inline payload exposed an absolute path");
			const result = msg.args.selector === "#strict" ? { fallback: true } : { result: { uploaded: true, count: 2 } };
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result }));
		} else if (msg.op === "attach" && rejectAttach) {
			rejectAttach = false;
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: false, error: "debugger busy" }));
		} else if (msg.op === "send" && msg.method === "Page.captureScreenshot") {
			if (loseSession) {
				loseSession = false;
				extWs2.send(JSON.stringify({ t: "detached", tabId: 44, reason: "target_closed" }));
				extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: false, error: "Unknown session id SP44.stale" }));
			} else {
				extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { data: "AQID" } }));
			}
		} else if (msg.op === "send" && msg.method.startsWith("DOM.")) {
			const results = {
				"DOM.getDocument": { root: { nodeId: 1 } },
				"DOM.querySelector": { nodeId: 2 },
				"DOM.describeNode": { node: { localName: "input", attributes: ["type", "file", "multiple", ""] } },
				"DOM.setFileInputFiles": {},
			};
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: results[msg.method] }));
		} else if (msg.op === "evalTab") {
			if (msg.expression.includes("CSP_BLOCK")) {
				extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { fallback: true, reason: "unsafe-eval blocked" } }));
			} else {
				extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { valueJson: JSON.stringify("silent-eval-ok") } }));
			}
		} else if (msg.op === "send" && msg.method === "Runtime.evaluate") {
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { result: { type: "string", value: "debugger-fallback-ok" } } }));
		} else {
			extWs2.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
		}
	};
	extWs2.send(
		JSON.stringify({
			t: "hello",
			userAgent: "Mozilla/5.0 Helium/1.0 Chrome/159.0.0.0",
			browserVersion: "Chrome/159.0.0.0",
			capabilities: ["scripting"],
			tabs: [
				{ tabId: 44, url: "https://script.example/", title: "Silent Page", active: false, windowId: 1, pinned: false, groupId: -1, discarded: false },
			],
			attachedTabIds: [],
		}),
	);
	await waitFor(async () => {
		const h = await httpGet(PORT, "/health");
		return h.status === 200 && JSON.parse(h.body).scripting === true;
	}, "scripting extension ready");

	const silentSnap = JSON.parse(await runBin(["snapshot", "44", "-p", String(PORT)]));
	assert(silentSnap.title === "Silent Snapshot", "silent snapshot failed");
	await runBin(["navigate", "44", "https://script.example/next", "-p", String(PORT)]);
	await runBin(["click", "44", "button.go", "-p", String(PORT)]);
	await runBin(["type", "44", "input#q", "hello", "-p", String(PORT)]);
	const silentEval = (await runBin(["eval", "44", "document.title", "-p", String(PORT)])).trim();
	assert(silentEval === '"silent-eval-ok"', `unexpected silent eval: ${silentEval}`);
	assert(!scriptRpcs.some(r => r.op === "attach"), "debugger-free scripting path MUST NOT attach chrome.debugger!");
	assert(scriptRpcs.some(r => r.op === "group" && r.tabIds.includes(44)), "scripting-driven tab must be grouped into relay tab group!");
	assert(!scriptRpcs.some(r => r.op === "ungroup"), "sticky-grouped tab must NOT ungroup after one-shot CLI calls!");

	const beforeInvalid = scriptRpcs.length;
	const form = (...args) => runBin([...args, "-p", String(PORT)]);
	await rejects(form("upload", "44", "#f", uploadPath, uploadPath + ".missing"), /not found or unreadable/);
	await rejects(form("upload", "44", "#f", tmpHome), /not a regular file/);
	await rejects(form("upload", "44", "#f", "relative"), /absolute file path/);
	await rejects(form("select", "44", "#country", "--label", "UK", "--index", "2"), /exactly one/);
	assert(scriptRpcs.length === beforeInvalid, "invalid input must not touch any tab");
	const input = [
		["select_option", { selector: "#country", index: 0 }],
		["upload_file", { selector: "#f", files: [uploadPath, uploadPath] }],
		["select_option", { selector: "#country", label: "UK", index: 0 }],
		["upload_file", { selector: "#f", files: [] }],
	].map(([name, args], id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
		params: { name, arguments: { target: "44", ...args } } })).join("\n") + "\n";
	const replies = (await runBin(["mcp", "-p", String(PORT)], { input })).trim().split("\n").map(line => JSON.parse(line).result);
	assert(JSON.parse(replies[0].content[0].text).selected && JSON.parse(replies[1].content[0].text).count === 2, "MCP form actions");
	assert(replies[2].isError && replies[3].isError, "MCP invalid selections and empty uploads must fail");
	assert(!scriptRpcs.some(r => r.op === "attach" || r.op === "activateTab"), "form tools must stay silent");
	console.log("  [ok] CLI preflight, MCP form actions, inline upload bytes and metadata");

	await rejects(form("eval", "44", "CSP_BLOCK"), /debugger busy/);
	assert(JSON.parse(await form("tabs", "--json")).some(t => t.id === "PAGE44"), "attach failed and tab vanished");
	assert(JSON.parse(await form("snapshot", "PAGE44")).title === "Silent Snapshot", "snapshot after attach failure");
	// Strict-CSP eval transparently falls back to chrome.debugger!
	const cspEval = (await runBin(["eval", "44", "CSP_BLOCK", "-p", String(PORT)])).trim();
	assert(cspEval === '"debugger-fallback-ok"', `CSP fallback failed: ${cspEval}`);
	assert(scriptRpcs.some(r => r.op === "attach" && r.tabId === 44), "CSP fallback must attach debugger");
	const restored = path.join(tmpHome, "recovered.png");
	await form("screenshot", "44", "-o", restored);
	assert(fs.readFileSync(restored).toString("hex") === "010203", "retry used stale screenshot");
	assert(scriptRpcs.filter(r => r.method === "Page.captureScreenshot").length === 2, "capture must retry once");
	assert(scriptRpcs.filter(r => r.op === "attach").length === 3, "expected fresh attach after lost session");
	assert(JSON.parse(await form("upload", "44", "#strict", uploadPath, uploadPath)).uploaded, "upload fallback failed");
	const native = scriptRpcs.find(r => r.method === "DOM.setFileInputFiles");
	assert(native.params.nodeId === 2 && native.params.files[1] === uploadPath, "CDP fallback lost paths");
	console.log("  [ok] failed attach recovery, stale screenshot session retry and pre-execution upload fallback");
	extWs2.close();

	// Reconnect original extWs for MCP / doctor checks below
	const extWs3 = new WebSocket(`ws://127.0.0.1:${PORT}/ext?token=${encodeURIComponent(TOKEN)}`);
	await new Promise((res, rej) => {
		extWs3.onopen = res;
		extWs3.onerror = rej;
	});
	attachMockExtHandler(extWs3);
	extWs3.send(
		JSON.stringify({
			t: "hello",
			userAgent: "Mozilla/5.0 Helium/1.0 Chrome/136.0.0.0",
			browserVersion: "Chrome/136.0.0.0",
			tabs: [
				{ tabId: 1, url: "chrome://extensions", title: "Extensions", active: false, windowId: 1, pinned: false, groupId: -1, discarded: false },
				{ tabId: 42, url: "https://example.com/", title: "Example Domain", active: true, windowId: 1, pinned: false, groupId: -1, discarded: false },
				{ tabId: 43, url: "https://t3.codes/", title: "T3 Code", active: false, windowId: 1, pinned: false, groupId: -1, discarded: true },
			],
			attachedTabIds: [],
		}),
	);
	await waitFor(async () => {
		const h = await httpGet(PORT, "/health");
		return h.status === 200 && JSON.parse(h.body).tabs === 2;
	}, "original mock extension reconnected");
	console.log("  [ok] background focus-steal guard + debugger-free scripting + CSP fallback");

	// 10. Live native stdio MCP server (`t3-relay mcp -p PORT`)
	const mcpInput = [
		JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
		JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
		JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "relay_status", arguments: {} } }),
		JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "eval_js", arguments: { target: "42", expression: "document.title" } } }),
		JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "screenshot", arguments: { target: "42" } } }),
	].join("\n") + "\n";
	const mcpStdout = await runBin(["mcp", "-p", String(PORT)], { input: mcpInput });
	const mcpLines = mcpStdout.trim().split("\n").map(l => JSON.parse(l));
	assert(mcpLines.length === 5, `expected 5 JSON-RPC replies (notification silent), got ${mcpLines.length}`);
	assert(mcpLines[0].result.serverInfo.name === "t3-relay", "bad MCP initialize");
	assert(mcpLines[0].result.instructions.includes("relay_doctor"), "MCP initialize should include agent feedback instructions");
	assert(mcpLines[1].result.tools.length === 14, `expected 14 MCP tools, got ${mcpLines[1].result.tools.length}`);
	assert(JSON.parse(mcpLines[2].result.content[0].text).ready === true, "bad MCP relay_status");
	assert(mcpLines[3].result.content[0].text === '"title-of-42"', "bad MCP eval_js");
	assert(mcpLines[4].result.content[0].type === "image" && mcpLines[4].result.content[0].mimeType === "image/png", "bad MCP inline screenshot");

	// Also verify `t3-relay doctor --json` reports sanitized diagnostics with zero token leakage.
	const docRaw = await runBin(["doctor", "-p", String(PORT), "--token", TOKEN, "--json"]);
	assert(!docRaw.includes(TOKEN), "doctor output MUST NEVER include token");
	const docJson = JSON.parse(docRaw);
	assert(docJson.relayStatus === "connected" && docJson.tokenConfigured === true && docJson.eligibleTabs === 2, `bad doctor json: ${docRaw}`);
	console.log("  [ok] native stdio MCP server (14 tools + instructions) & sanitized `doctor`");

	// 11. Abrupt raw TCP disconnect (SIGPIPE immunity)
	await new Promise(resolve => {
		const rawSock = net.connect(PORT, "127.0.0.1", () => {
			rawSock.write("GET /json/version HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
			rawSock.destroy();
			resolve();
		});
		rawSock.on("error", () => resolve());
	});
	assert((await httpGet(PORT, "/health")).status === 200, "relay must survive abrupt client TCP RST");
	console.log("  [ok] SIGPIPE / abrupt disconnect resilience");

	// 12. Duplicate bind / start adopts live relay cleanly
	const adoptOut = execFileSync(BIN, ["-p", String(PORT)], { env, encoding: "utf8" });
	assert(adoptOut.includes("already running"), `expected adoption message, got: ${adoptOut}`);
	console.log("  [ok] EADDRINUSE adoption");

	// 13. `t3-relay stop` gracefully stops the detached daemon & removes PID file
	supWs.close();
	wrkWs.close();
	extWs.close();
	extWs3.close();
	const stopOut = execFileSync(BIN, ["stop", "-p", String(PORT)], { env, encoding: "utf8" });
	assert(stopOut.includes("Stopped t3-relay"), `unexpected stop output: ${stopOut}`);
	startedDaemon = false;
	assert(!fs.existsSync(pidFile), "PID file should be removed on clean stop");
	console.log("  [ok] graceful stop + PID cleanup");

	// 14. Cold auto-start via `config set` + zero-flag `t3-relay mcp` (agent never runs serve/start!)
	const cfgOut = execFileSync(BIN, ["config", "set", "-p", String(PORT), "--token", TOKEN], { env, encoding: "utf8" });
	assert(cfgOut.includes("Saved defaults") && !cfgOut.includes(TOKEN), "config set must save without printing token");
	const coldMcpInput =
		JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
		"\n" +
		JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "relay_status", arguments: {} } }) +
		"\n";
	const coldMcpOut = await runBin(["mcp"], { input: coldMcpInput });
	startedDaemon = true;
	const coldLines = coldMcpOut.trim().split("\n").map(l => JSON.parse(l));
	const coldStatus = JSON.parse(coldLines[1].result.content[0].text);
	assert(coldStatus.running === true && coldStatus.port === PORT, `expected cold MCP to auto-start relay on ${PORT}, got: ${JSON.stringify(coldStatus)}`);
	// Verify token from config.json is actively enforced on the auto-started daemon!
	assert((await httpGet(PORT, "/ext?token=wrong", wsHeaders)).status === 401, "auto-started daemon must enforce saved config.json token");
	execFileSync(BIN, ["stop"], { env, encoding: "utf8" });
	startedDaemon = false;
	console.log("  [ok] cold agent auto-start via config.json + zero-flag `t3-relay mcp`");

	// 15. Secret hygiene check (log file + CLI stdout must NEVER contain the token)
	const logText = fs.readFileSync(logFile, "utf8");
	assert(!logText.includes(TOKEN) && !startOut.includes(TOKEN), "SECRET TOKEN LEAKED IN LOGS OR OUTPUT!");
	console.log("  [ok] zero secret leakage");

	// 16. Worker-level injected page function checks (evalInPage CSP probe, no double execution, password redaction)
	const bgSrc = fs.readFileSync(path.resolve("extension/background.js"), "utf8");
	const extractFn = name => {
		const start = bgSrc.indexOf(`function ${name}(`);
		assert(start !== -1, `missing function ${name} in extension/background.js`);
		let depth = 0;
		let end = -1;
		for (let i = bgSrc.indexOf("{", start); i < bgSrc.length; i++) {
			if (bgSrc[i] === "{") depth++;
			else if (bgSrc[i] === "}") {
				depth--;
				if (depth === 0) {
					end = i + 1;
					break;
				}
			}
		}
		assert(end !== -1, `unbalanced braces in ${name}`);
		return bgSrc.slice(start, end);
	};
	const vm = await import("node:vm");
	const evalInPageSrc = extractFn("evalInPage");
	// 16a. Exception mentioning "unsafe-eval" or null-prototype throw AFTER code starts MUST NOT trigger fallback (no double-exec!).
	const ctxNormal = { counter: 0 };
	vm.createContext(ctxNormal);
	const resThrow = vm.runInContext(
		`(${evalInPageSrc})('counter++; throw new Error("unsafe-eval unavailable")', false)`,
		ctxNormal,
	);
	assert(ctxNormal.counter === 1, `expected counter=1, got ${ctxNormal.counter}`);
	assert(!resThrow.fallback && resThrow.ok === false && resThrow.error.includes("unsafe-eval"), `unexpected throw res: ${JSON.stringify(resThrow)}`);
	const resNullProto = vm.runInContext(
		`(${evalInPageSrc})('counter++; throw Object.create(null)', false)`,
		ctxNormal,
	);
	assert(ctxNormal.counter === 2, `expected counter=2, got ${ctxNormal.counter}`);
	assert(!resNullProto.fallback && resNullProto.ok === false, `null-proto throw must not fallback: ${JSON.stringify(resNullProto)}`);
	// 16b. Side-effect-free CSP probe blocks BEFORE running expression when eval is disallowed.
	const ctxCsp = { counter: 0 };
	vm.createContext(ctxCsp, { codeGeneration: { strings: false, wasm: false } });
	const resCsp = vm.runInContext(`(${evalInPageSrc})('counter++', false)`, ctxCsp);
	assert(ctxCsp.counter === 0, `CSP probe must prevent user code execution, got counter=${ctxCsp.counter}`);
	assert(resCsp.fallback === true, `CSP block must request fallback, got ${JSON.stringify(resCsp)}`);
	// 16c. Rejected promise returns ok:false without fallback; unprintable resolved value does NOT throw or fallback!
	const resRej = await vm.runInContext(`(${evalInPageSrc})('Promise.reject(new TypeError("Failed to fetch"))', true)`, ctxNormal);
	assert(!resRej.fallback && resRej.ok === false && resRej.error.includes("Failed to fetch"), `unexpected reject res: ${JSON.stringify(resRej)}`);
	const resUnprintable = await vm.runInContext(
		`(${evalInPageSrc})('counter++; Promise.resolve(Object.create(null))', true)`,
		ctxNormal,
	);
	assert(ctxNormal.counter === 3, `expected counter=3, got ${ctxNormal.counter}`);
	assert(!resUnprintable.fallback && resUnprintable.ok === true, `unprintable awaited value must not fallback: ${JSON.stringify(resUnprintable)}`);
	const resBadToStr = await vm.runInContext(
		`(${evalInPageSrc})('counter++; Promise.resolve({ toJSON() { throw new Error("boom"); }, toString() { throw new Error("boom2"); } })', true)`,
		ctxNormal,
	);
	assert(ctxNormal.counter === 4, `expected counter=4, got ${ctxNormal.counter}`);
	assert(!resBadToStr.fallback && resBadToStr.ok === true && resBadToStr.valueJson === "[unprintable value]", `throwing serializer must not fallback: ${JSON.stringify(resBadToStr)}`);
	assert(
		bgSrc.includes("runDisconnectCleanup") && bgSrc.includes("await disconnectCleanup;"),
		"reconnect paths must serialize behind disconnect cleanup (group restore + owned tab detach)",
	);
	// 16d. Password input value is never leaked by snapshotInPage or clickInPage.
	const fakePw = {
		tagName: "INPUT",
		type: "password",
		value: "SuperSecretPass123!",
		innerText: "",
		textContent: "",
		id: "pw",
		getAttribute: () => null,
		getBoundingClientRect: () => ({ width: 120, height: 30 }),
		click: () => {},
		focus: () => {},
		scrollIntoView: () => {},
		nodeType: 1,
		previousElementSibling: null,
		parentElement: null,
	};
	const fakeDoc = {
		title: "Login",
		body: { innerText: "Sign in" },
		querySelectorAll: () => [fakePw],
		querySelector: () => fakePw,
	};
	const ctxDom = {
		document: fakeDoc,
		location: { href: "https://login.example/" },
		window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
	};
	vm.createContext(ctxDom);
	const snapRes = vm.runInContext(`(${extractFn("snapshotInPage")})()`, ctxDom);
	assert(!JSON.stringify(snapRes).includes("SuperSecretPass123!"), "snapshotInPage leaked password value!");
	const clickRes = vm.runInContext(`(${extractFn("clickInPage")})('#pw', false, false)`, ctxDom);
	assert(!JSON.stringify(clickRes).includes("SuperSecretPass123!"), "clickInPage leaked password value!");
	console.log("  [ok] worker-level injected page helpers (CSP probe, no double-exec, password redaction)");

	console.log("\nALL 18 E2E SMOKE CHECKS PASSED!");
} finally {
	if (startedDaemon) {
		try {
			execFileSync(BIN, ["stop", "-p", String(PORT)], { env, stdio: "ignore" });
		} catch {}
	}
	fs.rmSync(tmpHome, { recursive: true, force: true });
}
