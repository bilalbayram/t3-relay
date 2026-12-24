#!/usr/bin/env node
/**
 * Comprehensive live E2E test suite for the compiled native `t3-relay` binary.
 *
 * Exercises:
 *   - `t3-relay install --dir ...`
 *   - Loopback HTTP endpoints (`/json/version`, `/json/list`, `/health`)
 *   - Security checks (constant-time `?token=` auth, `Origin` enforcement, no secret logging)
 *   - Multi-client CDP multiplexing (supervisor + worker double-connection + tab->page auto-attach)
 *   - 2 MiB base64 screenshot transfer over both WebSocket legs (64-bit RFC 6455 framing)
 *   - Real OOPIF child session routing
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

let srv = null;
let stdout = "";
let stderr = "";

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

	// 2. Start `t3-relay -p PORT --token TOKEN -v`
	srv = spawn(BIN, ["-p", String(PORT), "--token", TOKEN, "-v"], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	srv.stdout.on("data", d => (stdout += d.toString()));
	srv.stderr.on("data", d => (stderr += d.toString()));

	await waitFor(async () => {
		try {
			const r = await httpGet(PORT, "/health");
			return r.status === 200;
		} catch {
			return false;
		}
	}, "relay startup");

	const pidFile = path.join(tmpHome, ".t3-relay", `relay-${PORT}.pid`);
	assert(fs.existsSync(pidFile), "PID file should exist while running");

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

	// 4. Connect simulated extension with URL-encoded special-char token
	const extWs = new WebSocket(`ws://127.0.0.1:${PORT}/ext?token=${encodeURIComponent(TOKEN)}`);
	await new Promise((res, rej) => {
		extWs.onopen = res;
		extWs.onerror = rej;
	});

	const BIG_SCREENSHOT_LEN = 2 * 1024 * 1024; // 2 MiB base64 payload
	const bigPayload = "A".repeat(BIG_SCREENSHOT_LEN);
	const extRpcs = [];

	extWs.onmessage = ev => {
		const msg = JSON.parse(ev.data);
		if (msg.t !== "rpc") return;
		extRpcs.push(msg);
		if (msg.op === "attach") {
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: {} }));
		} else if (msg.op === "group") {
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { grouped: { "42": 700 } } }));
		} else if (msg.op === "send" && msg.method === "Page.captureScreenshot") {
			extWs.send(JSON.stringify({ t: "rpcResult", id: msg.id, ok: true, result: { data: bigPayload } }));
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
				{ tabId: 1, url: "chrome://extensions", title: "Extensions", active: false, windowId: 1, pinned: false, groupId: -1 },
				{ tabId: 42, url: "https://example.com/", title: "Example Domain", active: true, windowId: 1, pinned: false, groupId: -1 },
				{ tabId: 43, url: "https://t3.codes/", title: "T3 Code", active: false, windowId: 1, pinned: false, groupId: -1 },
			],
			attachedTabIds: [],
		}),
	);

	await waitFor(async () => (await httpGet(PORT, "/json/version")).status === 200, "/json/version 200");

	// 5. CLI `status --json` and `tabs [--json]`
	const statusJson = JSON.parse(execFileSync(BIN, ["status", "-p", String(PORT), "--json"], { env, encoding: "utf8" }));
	assert(statusJson.running === true && statusJson.ready === true && statusJson.tabs === 2, `bad status json: ${JSON.stringify(statusJson)}`);
	const tabsJson = JSON.parse(execFileSync(BIN, ["tabs", "-p", String(PORT), "--json"], { env, encoding: "utf8" }));
	assert(tabsJson.length === 2, `expected 2 eligible tabs, got ${tabsJson.length}`);
	const tabsText = execFileSync(BIN, ["tabs", "-p", String(PORT)], { env, encoding: "utf8" });
	assert(tabsText.includes("PAGE42") && tabsText.includes("Example Domain"), `unexpected tabs output: ${tabsText}`);
	console.log("  [ok] status & tabs CLI");

	// 6. Supervisor + Worker double-connection multiplexing (Puppeteer flow)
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
	const tabSession = tab42Attached.params.sessionId;
	assert(tabSession.startsWith("ST42."), `expected ST42.* session, got ${tabSession}`);

	supWs.send(JSON.stringify({ id: 3, sessionId: tabSession, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } }));
	const page42Attached = await waitFor(
		() => supMsgs.find(m => m.method === "Target.attachedToTarget" && m.params?.targetInfo?.targetId === "PAGE42"),
		"supervisor PAGE42 attach",
	);
	assert(page42Attached.params.sessionId.startsWith("SP42."), "expected SP42.* page session");

	// Worker attaches to already-attached PAGE42 — must NOT send a duplicate attach RPC!
	const attachCountBefore = extRpcs.filter(r => r.op === "attach").length;
	wrkWs.send(JSON.stringify({ id: 10, method: "Target.attachToTarget", params: { targetId: "PAGE42", flatten: true } }));
	const wrkAttach = await waitFor(() => wrkMsgs.find(m => m.id === 10), "worker attach reply");
	const wrkPageSession = wrkAttach.result.sessionId;
	assert(extRpcs.filter(r => r.op === "attach").length === attachCountBefore, "worker must reuse existing debugger attachment");

	// Claim tab -> group RPC
	wrkWs.send(JSON.stringify({ id: 11, sessionId: wrkPageSession, method: "T3.claimTarget" }));
	await waitFor(() => extRpcs.find(r => r.op === "group"), "group RPC");
	console.log("  [ok] supervisor + worker CDP multiplexing & tab grouping");

	// 7. 2 MiB base64 screenshot payload round-trip over both WS legs!
	wrkWs.send(JSON.stringify({ id: 12, sessionId: wrkPageSession, method: "Page.captureScreenshot" }));
	const shotReply = await waitFor(() => wrkMsgs.find(m => m.id === 12), "2 MiB screenshot reply", 5000);
	assert(shotReply.result.data.length === BIG_SCREENSHOT_LEN, `expected ${BIG_SCREENSHOT_LEN} bytes, got ${shotReply.result.data.length}`);
	console.log("  [ok] 2 MiB screenshot transfer (64-bit RFC 6455 framing)");

	// 8. Real OOPIF child session event + command routing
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
	assert(oopifReply.result.sessionId === "OOPIF_77", "OOPIF sessionId should pass through verbatim");
	console.log("  [ok] OOPIF child session routing");

	// 9. Abrupt raw TCP disconnect (SIGPIPE immunity)
	await new Promise(resolve => {
		const rawSock = net.connect(PORT, "127.0.0.1", () => {
			rawSock.write("GET /json/version HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
			rawSock.destroy(); // abrupt RST before reading response
			resolve();
		});
		rawSock.on("error", () => resolve());
	});
	assert((await httpGet(PORT, "/health")).status === 200, "relay must survive abrupt client TCP RST");
	console.log("  [ok] SIGPIPE / abrupt disconnect resilience");

	// 10. Duplicate bind adopts live relay cleanly
	const adoptOut = execFileSync(BIN, ["-p", String(PORT)], { env, encoding: "utf8" });
	assert(adoptOut.includes("already running"), `expected adoption message, got: ${adoptOut}`);
	console.log("  [ok] EADDRINUSE adoption");

	// 11. `t3-relay stop` gracefully stops the running relay
	supWs.close();
	wrkWs.close();
	extWs.close();
	const stopOut = execFileSync(BIN, ["stop", "-p", String(PORT)], { env, encoding: "utf8" });
	assert(stopOut.includes("Stopped t3-relay"), `unexpected stop output: ${stopOut}`);
	const exitCode = await new Promise(resolve => srv.on("exit", resolve));
	assert(exitCode === 0, `expected clean exit 0 on stop, got ${exitCode}`);
	assert(!fs.existsSync(pidFile), "PID file should be removed on clean stop");
	srv = null;
	console.log("  [ok] graceful stop + PID cleanup");

	// 12. Secret hygiene check
	assert(!stdout.includes(TOKEN) && !stderr.includes(TOKEN), "SECRET TOKEN LEAKED IN SERVER LOGS!");
	console.log("  [ok] zero secret leakage");

	console.log("\nALL E2E SMOKE CHECKS PASSED!");
} finally {
	if (srv) srv.kill("SIGKILL");
	fs.rmSync(tmpHome, { recursive: true, force: true });
}
