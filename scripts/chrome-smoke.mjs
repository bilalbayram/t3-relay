// Optional integration test with a disposable Chrome for Testing profile.
// CHROME=/path/to/chrome node scripts/chrome-smoke.mjs [build/t3-relay]
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const bin = path.resolve(process.argv[2] ?? "build/t3-relay");
const chrome = process.env.CHROME;
assert(chrome && fs.existsSync(chrome), "Set CHROME to the Chrome for Testing executable");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-relay-chrome-"));
const env = { ...process.env, HOME: home, T3_RELAY_TOKEN: "" };
const fixture = http.createServer((req, res) => {
	res.writeHead(200, { "Content-Type": "text/html", "Content-Security-Policy": "default-src 'none'; script-src 'nonce-test'" });
	res.end('<title>Strict form</title><select id="s"><option value="">Choose</option><option value="uk"> UK </option>' +
		'<option label="Canada" value="ca">CA</option><option value="ca">Duplicate</option></select>' +
		'<input id="single" hidden type="file"><input id="f" hidden type="file" multiple accept="image/png">' +
		'<script nonce="test">window.events=[]; for(const t of ["input","change"]) document.addEventListener(t,e=>{' +
		'events.push([e.target.id,t,e.target.selectedIndex ?? e.target.files.length]);document.title=JSON.stringify(events)})</script>');
});
const listen = async server => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
};
const reserve = http.createServer();
const port = String(await listen(reserve));
await new Promise(resolve => reserve.close(resolve));
const cli = async (...args) => (await promisify(execFile)(bin, [...args, "-p", port, "--no-auto-start"], { env, timeout: 30000 })).stdout.trim();
const waitFor = async fn => {
	for (let n = 0; n < 100; n++) {
		if (await fn()) return;
		await sleep(100);
	}
	throw Error("Timed out waiting for " + fn);
};
const children = [];
try {
	const url = "http://127.0.0.1:" + await listen(fixture) + "/";
	const ext = path.join(home, "extension");
	await cli("install", "--dir", ext);
	const worker = path.join(ext, "background.js");
	fs.writeFileSync(worker, fs.readFileSync(worker, "utf8").replace("DEFAULT_PORT = 9224", "DEFAULT_PORT = " + port));
	const relay = spawn(bin, ["serve", "--no-group", "-p", port], { env, stdio: ["ignore", "ignore", "inherit"] });
	children.push(relay);
	const health = async () => (await fetch("http://127.0.0.1:" + port + "/health")).json();
	await waitFor(() => health().catch(() => false));
	assert.equal(relay.exitCode, null);
	children.push(spawn(chrome, ["--headless=new", "--no-first-run", "--disable-background-networking",
		"--user-data-dir=" + path.join(home, "profile"), "--disable-extensions-except=" + ext,
		"--load-extension=" + ext, "about:blank"], { env, stdio: "ignore" }));
	await waitFor(async () => (await health()).scripting);
	const id = JSON.parse(await cli("open", url, "--json")).targetId;
	const action = async (cmd, ...args) => JSON.parse(await cli(cmd, id, ...args));
	await waitFor(async () => (await action("snapshot").catch(() => ({}))).title === "Strict form");
	const snap = await action("snapshot");
	const file = snap.elements.find(el => el.selector === "#f");
	assert(file.hidden && file.multiple && file.accept === "image/png");
	const small = path.join(home, "sample.png");
	const large = path.join(home, "large.bin");
	fs.writeFileSync(small, Buffer.from([0, 128, 255]));
	fs.writeFileSync(large, Buffer.alloc(5 * 1024 * 1024));
	await assert.rejects(action("upload", "#missing", small), /Element not found/);
	await assert.rejects(action("upload", "#s", small), /Expected <input/);
	await assert.rejects(action("upload", "#single", small, small), /multiple/);
	await assert.rejects(action("select", "#s", "--index", "99"), /Option not found/);
	assert.equal((await action("select", "#s", "--label", " Canada ")).index, 2);
	assert.equal((await action("select", "#s", "--value", "uk")).index, 1);
	assert.equal((await action("select", "#s", "--index", "3")).label, "Duplicate");
	assert.equal((await action("upload", "#f", small, small)).count, 2);
	const events = [["s", 2], ["s", 1], ["s", 3], ["f", 2]].flatMap(([key, n]) => [[key, "input", n], [key, "change", n]]);
	assert.deepEqual(JSON.parse((await action("snapshot")).title), events);
	console.log("  [ok] strict-CSP background selection, hidden multi-file upload, bubbling events and invalid controls");
	assert.deepEqual(await action("eval", 'Array.from(document.querySelector("#f").files,f=>[f.name,f.type,f.size])'),
		[["sample.png", "image/png", 3], ["sample.png", "image/png", 3]]);
	const shot = path.join(home, "strict.png");
	await cli("screenshot", id, "-o", shot);
	assert.equal(fs.readFileSync(shot).subarray(1, 4).toString(), "PNG");
	console.log("  [ok] strict-CSP eval and screenshot");
	await assert.rejects(action("upload", "#single", large, small), /multiple/);
	assert.equal((await action("upload", "#single", large)).count, 1);
	assert.deepEqual(JSON.parse((await action("snapshot")).title), [...events, ["single", "input", 1], ["single", "change", 1]]);
	assert.equal(await action("eval", 'document.querySelector("#single").files[0].size'), 5 * 1024 * 1024);
	assert.equal(JSON.parse(await cli("tabs", "--json")).find(tab => tab.id === id).active, false);
	console.log("  [ok] CDP file upload, native events, background tab stayed inactive");
} finally {
	for (const child of children.reverse()) {
		if (child.exitCode === null && child.signalCode === null) {
			const exit = once(child, "exit");
			child.kill();
			await exit;
		}
	}
	fixture.close();
	fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
