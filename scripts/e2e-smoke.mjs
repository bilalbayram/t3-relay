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

	// 2. Start detached background daemon via `t3-relay start`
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

	extWs.onmessage = ev => {
		const msg = JSON.parse(ev.data);
		if (msg.t !== "rpc") return;
		extRpcs.push(msg);
		if (msg.op === "attach") {
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
		} else if (msg.op === "group") {
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { grouped: { "42": 700 } } }));
		} else if (msg.op === "createTab") {
			extWs.send(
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
			extWs.send(JSON.stringify({ t: "tabRemoved", tabId: msg.tabId }));
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
		} else if (msg.op === "send" && msg.method === "Page.captureScreenshot") {
			const data = useBigShot ? bigPayload : smallPngB64;
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { data } }));
		} else if (msg.op === "send" && msg.method === "Runtime.evaluate") {
			const expr = String(msg.params?.expression ?? "");
			const value = expr.includes("elements")
				? { url: "https://example.com/", title: "Example Domain", text: "Hello world", elements: [] }
				: expr.includes("document.title")
					? `title-of-${msg.tabId}`
					: { expr, tabId: msg.tabId, sessionId: msg.sessionId ?? null };
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { result: { type: typeof value, value } } }));
		} else if (msg.op === "send") {
			extWs.send(
				JSON.stringify({
					t: "rpcResult",
					id: msg.id,
					ok: true,
					result: { method: msg.method, sessionId: msg.sessionId ?? null },
				}),
			);
		} else {
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
		}
	};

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
	await runBin(["close", "99", "-p", String(PORT)]);
	console.log("  [ok] native CLI verbs (eval, explicit wake, screenshot PNG decode, snapshot, open, close)");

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
	assert(mcpLines[1].result.tools.length === 12, `expected 12 MCP tools, got ${mcpLines[1].result.tools.length}`);
	assert(JSON.parse(mcpLines[2].result.content[0].text).ready === true, "bad MCP relay_status");
	assert(mcpLines[3].result.content[0].text === '"title-of-42"', "bad MCP eval_js");
	assert(mcpLines[4].result.content[0].type === "image" && mcpLines[4].result.content[0].mimeType === "image/png", "bad MCP inline screenshot");

	// Also verify `t3-relay doctor --json` reports sanitized diagnostics with zero token leakage.
	const docRaw = await runBin(["doctor", "-p", String(PORT), "--token", TOKEN, "--json"]);
	assert(!docRaw.includes(TOKEN), "doctor output MUST NEVER include token");
	const docJson = JSON.parse(docRaw);
	assert(docJson.relayStatus === "connected" && docJson.tokenConfigured === true && docJson.eligibleTabs === 2, `bad doctor json: ${docRaw}`);
	console.log("  [ok] native stdio MCP server (12 tools + instructions) & sanitized `doctor`");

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

	console.log("\nALL 15 E2E SMOKE CHECKS PASSED!");
} finally {
	if (startedDaemon) {
		try {
			execFileSync(BIN, ["stop", "-p", String(PORT)], { env, stdio: "ignore" });
		} catch {}
	}
	fs.rmSync(tmpHome, { recursive: true, force: true });
}
