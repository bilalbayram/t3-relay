/**
 * T3 Browser Relay — MV3 service worker (Chrome & Helium).
 *
 * Dumb pipe by design: all CDP orchestration lives in the native `t3-relay`
 * server. This worker:
 *   1. Maintains a WebSocket connection to `ws://127.0.0.1:<port>/ext`
 *      (with optional `?token=` auth).
 *   2. Executes numbered RPCs against `chrome.debugger` / `chrome.tabs` /
 *      `chrome.tabGroups`.
 *   3. Streams tab lifecycle and debugger events back to the relay.
 *
 * Service-worker lifetime: the open WebSocket plus a 20s ping keeps the worker
 * alive while connected (Chromium 116+); a `chrome.alarms` tick revives it and
 * re-dials after Chromium reaps it while disconnected.
 */

const DEFAULT_PORT = 9224;
const PING_INTERVAL_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;
const RESTORE_GROUPS_GRACE_MS = 10_000;
const KEEPALIVE_ALARM = "t3-relay-keepalive";
const GROUP_TITLE_KEY = "t3GroupTitle";

let ws = null;
let reconnectDelay = RECONNECT_MIN_MS;
let pingTimer = null;
let reconnectTimer = null;
let restoreGroupsTimer = null;
let connectionState = "disconnected"; // "disconnected" | "connecting" | "connected"
let activePort = DEFAULT_PORT;
let connectPending = false;
let disconnectCleanup = Promise.resolve();
/** Tab IDs with an active `chrome.debugger` session owned by this extension. */
const ownAttachedTabs = new Set();

async function loadSettings() {
	const stored = await chrome.storage.local.get({ port: DEFAULT_PORT, token: "" });
	const port = Number(stored.port);
	return {
		port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT,
		token: typeof stored.token === "string" ? stored.token : "",
	};
}

function snapshot(tab) {
	if (tab.id === undefined) return null;
	return {
		tabId: tab.id,
		url: tab.url ?? tab.pendingUrl ?? "",
		title: tab.title ?? "",
		active: Boolean(tab.active),
		windowId: tab.windowId,
		pinned: Boolean(tab.pinned),
		groupId: typeof tab.groupId === "number" ? tab.groupId : -1,
		discarded: Boolean(tab.discarded),
	};
}

/**
 * Wake a single explicitly-targeted discarded tab by reloading it and waiting
 * for Chromium to assign a renderer process (`tab.discarded === false`).
 * Never called during passive discovery or bulk auto-attach.
 */
async function wakeTabIfDiscarded(tabId, timeoutMs = 10_000, waitForComplete = false) {
	const tab = await chrome.tabs.get(tabId);
	if (!tab.discarded) return;
	await new Promise((resolve, reject) => {
		let settled = false;
		const finish = err => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			chrome.tabs.onUpdated.removeListener(onUpdated);
			chrome.tabs.onRemoved.removeListener(onRemoved);
			if (err) reject(err);
			else resolve();
		};
		const onUpdated = (updatedId, changeInfo, updatedTab) => {
			if (updatedId !== tabId) return;
			if (updatedTab.discarded) return;
			if (waitForComplete) {
				if (updatedTab.status === "complete") finish();
				return;
			}
			if (
				changeInfo.discarded === false ||
				updatedTab.status === "loading" ||
				updatedTab.status === "complete"
			) {
				finish();
			}
		};
		const onRemoved = removedId => {
			if (removedId === tabId) finish(new Error(`tab ${tabId} closed while waking`));
		};
		const timer = setTimeout(() => finish(new Error(`timed out waking discarded tab ${tabId}`)), timeoutMs);
		chrome.tabs.onUpdated.addListener(onUpdated);
		chrome.tabs.onRemoved.addListener(onRemoved);
		chrome.tabs.reload(tabId).catch(finish);
	});
}

/** Title of the active relay tab group; mirrored to session storage for SW restarts. */
let relayGroupTitle = null;

/**
 * Serialize group mutations. Chromium's query -> group -> set-title sequence is
 * not atomic: overlapping runs both miss the untitled group and mint duplicate
 * groups in the same window.
 */
let groupOps = Promise.resolve();
function enqueueGroupOp(fn) {
	const result = groupOps.then(fn, fn);
	groupOps = result.catch(() => {});
	return result;
}

/** Move tabs into the per-window relay group, creating or reusing it by title. */
async function groupTabs(tabIds, title, color) {
	if (!chrome.tabGroups || typeof chrome.tabs.group !== "function") {
		return { grouped: {} };
	}
	relayGroupTitle = title;
	void chrome.storage.session.set({ [GROUP_TITLE_KEY]: title }).catch(() => {});
	const byWindow = new Map();
	for (const tabId of tabIds) {
		try {
			const tab = await chrome.tabs.get(tabId);
			// Grouping silently unpins; never touch pinned tabs.
			if (tab.pinned || tab.id === undefined) continue;
			const bucket = byWindow.get(tab.windowId) ?? [];
			bucket.push(tab.id);
			byWindow.set(tab.windowId, bucket);
		} catch {
			// Tab already closed.
		}
	}
	const grouped = {};
	for (const [windowId, ids] of byWindow) {
		const existing = await chrome.tabGroups.query({ title, windowId });
		let groupId;
		if (existing[0]) {
			groupId = existing[0].id;
			// Heal duplicate same-title groups left behind by prior races.
			for (const dupe of existing.slice(1)) {
				const dupeTabs = await chrome.tabs.query({ groupId: dupe.id });
				const dupeIds = dupeTabs.map(tab => tab.id).filter(id => id !== undefined);
				if (dupeIds.length > 0) await chrome.tabs.group({ tabIds: dupeIds, groupId });
			}
			await chrome.tabs.group({ tabIds: ids, groupId });
			if (existing[0].title !== title || existing[0].color !== color) {
				await chrome.tabGroups.update(groupId, { title, color });
			}
		} else {
			groupId = await chrome.tabs.group({ tabIds: ids });
			await chrome.tabGroups.update(groupId, { title, color });
		}
		for (const id of ids) grouped[String(id)] = groupId;
	}
	return { grouped };
}

async function loadRelayGroupTitle() {
	if (!relayGroupTitle) {
		const stored = await chrome.storage.session.get({ [GROUP_TITLE_KEY]: "" }).catch(() => ({ [GROUP_TITLE_KEY]: "" }));
		const raw = stored[GROUP_TITLE_KEY];
		relayGroupTitle = typeof raw === "string" && raw ? raw : null;
	}
	return relayGroupTitle;
}

/** Dissolve every relay-titled group when the relay stays disconnected. */
async function restoreGroups() {
	if (ws && ws.readyState === WebSocket.OPEN) return;
	if (!chrome.tabGroups || typeof chrome.tabs.ungroup !== "function") return;
	const title = await loadRelayGroupTitle();
	if (!title) return;
	const groups = await chrome.tabGroups.query({ title }).catch(() => []);
	if (ws && ws.readyState === WebSocket.OPEN) return;
	for (const group of groups) {
		const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
		const ids = tabs.map(tab => tab.id).filter(id => id !== undefined);
		if (ids.length > 0) await chrome.tabs.ungroup(ids).catch(() => {});
	}
}

function scheduleRestoreGroups() {
	// Do not extend the grace timer on repeated failed reconnect attempts.
	if (restoreGroupsTimer !== null) return;
	restoreGroupsTimer = setTimeout(() => {
		restoreGroupsTimer = null;
		if (!ws || ws.readyState !== WebSocket.OPEN) {
			void enqueueGroupOp(() => restoreGroups());
		}
	}, RESTORE_GROUPS_GRACE_MS);
}

function cancelRestoreGroups() {
	if (restoreGroupsTimer !== null) {
		clearTimeout(restoreGroupsTimer);
		restoreGroupsTimer = null;
	}
}

function post(msg) {
	if (ws && ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify(msg));
	}
}

async function setBadge(connected) {
	try {
		await chrome.action.setBadgeText({ text: connected ? "on" : "off" });
		await chrome.action.setBadgeBackgroundColor({ color: connected ? "#1a7f37" : "#8b8b8b" });
	} catch {
		// Badge is cosmetic; never break the relay loop.
	}
}

async function buildHello() {
	const tabs = await chrome.tabs.query({});
	const snapshots = [];
	const liveIds = new Set();
	for (const tab of tabs) {
		const snap = snapshot(tab);
		if (snap) {
			snapshots.push(snap);
			liveIds.add(snap.tabId);
		}
	}
	for (const tid of Array.from(ownAttachedTabs)) {
		if (!liveIds.has(tid)) ownAttachedTabs.delete(tid);
	}
	const versionMatch = /Chrome\/[\d.]+/.exec(navigator.userAgent);
	const capabilities = ["background"];
	if (chrome.scripting && typeof chrome.scripting.executeScript === "function") {
		capabilities.push("scripting");
	}
	const relayGroupIds = [];
	if (chrome.tabGroups && typeof chrome.tabGroups.query === "function") {
		const title = await loadRelayGroupTitle();
		if (title) {
			const existingGroups = await chrome.tabGroups.query({ title }).catch(() => []);
			for (const g of existingGroups) {
				if (typeof g.id === "number") relayGroupIds.push(g.id);
			}
		}
	}
	return {
		t: "hello",
		userAgent: navigator.userAgent,
		browserVersion: versionMatch ? versionMatch[0] : "Chrome/unknown",
		tabs: snapshots,
		attachedTabIds: Array.from(ownAttachedTabs),
		relayGroupIds,
		capabilities,
	};
}

// ---- Debugger-free page scripting helpers (zero Chrome debugger infobar) ----

function snapshotInPage() {
	const esc = s =>
		typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : String(s).replace(/([^\w-])/g, "\\$1");
	const clean = (s, max) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);
	const cssSelector = el => {
		const tag = el.tagName.toLowerCase();
		if (el.id) return "#" + esc(el.id);
		for (const attr of ["data-testid", "name", "aria-label"]) {
			const v = el.getAttribute(attr);
			if (v) {
				const cand = tag + "[" + attr + '="' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]';
				if (document.querySelectorAll(cand).length === 1) return cand;
			}
		}
		const parts = [];
		let cur = el;
		for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
			const t = cur.tagName.toLowerCase();
			if (cur.id) {
				parts.unshift("#" + esc(cur.id));
				break;
			}
			let idx = 1;
			let sib = cur.previousElementSibling;
			while (sib) {
				if (sib.tagName === cur.tagName) idx++;
				sib = sib.previousElementSibling;
			}
			parts.unshift(t + ":nth-of-type(" + idx + ")");
			if (t === "body") break;
			cur = cur.parentElement;
		}
		return parts.join(" > ");
	};
	const visible = el => {
		const style = window.getComputedStyle(el);
		if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0;
	};
	const nodes = document.querySelectorAll(
		"a[href], button, input, textarea, select, [role='button'], [role='link'], [role='textbox'], [role='checkbox'], [role='radio'], [role='tab'], [contenteditable='true']",
	);
	const elements = [];
	for (const el of nodes) {
		const file = el.tagName === "INPUT" && el.type === "file";
		if (elements.length >= 80) break;
		if (!file && (elements.length >= 60 || !visible(el))) continue;
		const tag = el.tagName.toLowerCase();
		const role = el.getAttribute("role") || "";
		const inputType = tag === "input" ? String(el.type || "").toLowerCase() : "";
		const safeValue = file || inputType === "password" || inputType === "hidden" ? "" : el.value || "";
		const label = clean(
			el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || safeValue || el.getAttribute("title") || "",
			120,
		);
		const entry = { tag, role, text: label, selector: cssSelector(el) };
		if (file) Object.assign(entry, { accept: el.accept, multiple: el.multiple, hidden: !visible(el) });
		if (tag === "a" && el.href) entry.href = el.href;
		if ((tag === "input" || tag === "button") && el.type) entry.type = el.type;
		elements.push(entry);
	}
	const text = clean(document.body ? document.body.innerText : "", 8000);
	return { url: location.href, title: document.title || "", text, elements };
}

function clickInPage(selector, scroll, focus) {
	const el = document.querySelector(selector);
	if (!el) return { ok: false, error: "Element not found: " + selector };
	if (scroll) el.scrollIntoView({ block: "center", inline: "center" });
	if (focus && typeof el.focus === "function") el.focus({ preventScroll: !scroll });
	el.click();
	const tag = el.tagName.toLowerCase();
	const inputType = tag === "input" ? String(el.type || "").toLowerCase() : "";
	const safeValue = inputType === "password" || inputType === "hidden" ? "" : el.value || "";
	const text = String(el.innerText || el.textContent || el.getAttribute("aria-label") || safeValue || "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
	return { ok: true, value: { clicked: true, tag, text } };
}

function typeInPage(selector, text, clearFirst, scroll, focus) {
	const el = document.querySelector(selector);
	if (!el) return { ok: false, error: "Element not found: " + selector };
	if (scroll) el.scrollIntoView({ block: "center", inline: "center" });
	if (focus && typeof el.focus === "function") el.focus({ preventScroll: !scroll });
	const tag = el.tagName.toLowerCase();
	if (tag === "input" || tag === "textarea") {
		const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const desc = Object.getOwnPropertyDescriptor(proto, "value");
		const next = clearFirst ? text : String(el.value || "") + text;
		if (desc && desc.set) desc.set.call(el, next);
		else el.value = next;
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
		return { ok: true, value: { typed: true, tag, length: next.length } };
	}
	if (el.isContentEditable) {
		const next = clearFirst ? text : String(el.textContent || "") + text;
		el.textContent = next;
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
		return { ok: true, value: { typed: true, tag, length: next.length } };
	}
	return { ok: false, error: "Element is not editable: " + tag };
}

function selectInPage({ selector, value, label, index }) {
	const el = document.querySelector(selector);
	if (!el) return { error: "Element not found: " + selector };
	if (!(el instanceof HTMLSelectElement)) return { error: "Expected a <select>: " + selector };
	const options = Array.from(el.options);
	const option = options.find(o => value !== undefined ? o.value === value :
		label !== undefined ? o.label.trim() === label.trim() : o.index === index);
	if (!option) {
		const available = options.slice(0, 20).map(o => [o.index, o.value, o.label.trim()]);
		return { error: "Option not found. Available [index, value, label]: " + JSON.stringify(available) };
	}
	if (el.matches(":disabled") || option.matches(":disabled")) return { error: "Select or option is disabled" };
	const result = { selected: true, value: option.value, label: option.label.trim(), index: option.index };
	if (el.multiple) {
		option.selected = true;
	} else {
		Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, option.value);
		// The value setter picks the first duplicate even for an explicit index.
		if (el.selectedIndex !== option.index) el.selectedIndex = option.index;
	}
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
	return { value: result };
}

function uploadInPage({ selector, files }) {
	const el = document.querySelector(selector);
	if (!el) return { error: "Element not found: " + selector };
	if (!(el instanceof HTMLInputElement) || el.type !== "file") return { error: 'Expected <input type="file">: ' + selector };
	if (!el.multiple && files.length > 1) return { error: "File input does not allow multiple files" };
	// Request CDP only before dispatching events. Never repeat an upload after a handler runs.
	try {
		const transfer = new DataTransfer();
		for (const { name, type, data } of files) {
			const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(data) :
				Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
			transfer.items.add(new File([bytes], name, { type }));
		}
		el.files = transfer.files;
		if (el.files.length !== files.length) return { fallback: true, reason: "FileList assignment failed" };
	} catch {
		return { fallback: true, reason: "DataTransfer unavailable" };
	}
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
	return { value: { uploaded: true, count: files.length } };
}

function evalInPage(expression, awaitPromise) {
	const safeString = val => {
		try {
			return String(val);
		} catch {
			return "[unprintable value]";
		}
	};
	const serialize = val => {
		try {
			if (val === undefined) return "undefined";
			if (typeof val === "number" && (Number.isNaN(val) || !Number.isFinite(val))) return String(val);
			if (typeof val === "bigint") return String(val) + "n";
			const encoded = JSON.stringify(val);
			return encoded === undefined ? safeString(val) : encoded;
		} catch {
			return safeString(val);
		}
	};
	const formatErr = err => {
		try {
			if (err && typeof err === "object" && "message" in err) {
				let name = "Error";
				let msg = "";
				try {
					name = err.name ? String(err.name) : "Error";
				} catch {
					name = "Error";
				}
				try {
					msg = String(err.message);
				} catch {
					msg = "[unprintable message]";
				}
				return `${name}: ${msg}`;
			}
			return String(err);
		} catch {
			return "[unprintable exception]";
		}
	};
	// Side-effect-free CSP / Trusted Types probe BEFORE executing user expression.
	// Never fall back after user code starts running, preventing double execution.
	try {
		(0, eval)("0");
	} catch (err) {
		return { fallback: true, reason: formatErr(err) };
	}
	try {
		const val = (0, eval)(expression);
		if (
			awaitPromise &&
			val !== null &&
			(typeof val === "object" || typeof val === "function") &&
			typeof val.then === "function"
		) {
			return Promise.resolve(val).then(
				resolved => {
					try {
						return { ok: true, valueJson: serialize(resolved) };
					} catch (err) {
						return { ok: false, error: formatErr(err) };
					}
				},
				err => ({ ok: false, error: formatErr(err) }),
			);
		}
		return { ok: true, valueJson: serialize(val) };
	} catch (err) {
		return { ok: false, error: formatErr(err) };
	}
}

async function ensureScriptingReady(tabId, wake) {
	if (!chrome.scripting || typeof chrome.scripting.executeScript !== "function") {
		return { fallback: true, reason: "chrome.scripting unavailable" };
	}
	const tab = await chrome.tabs.get(tabId);
	if (tab.discarded) {
		if (!wake) {
			throw new Error("tab is discarded");
		}
		await wakeTabIfDiscarded(tabId, 10_000, true);
	}
	return null;
}

function isPreExecutionScriptingError(message) {
	return /cannot access|cannot create|extensions gallery|must request permission|no tab with id|tab was closed|frame with id|cannot find context|showing error page|cannot be scripted/i.test(
		message,
	);
}

async function runScripting(tabId, world, func, args = []) {
	try {
		const results = await chrome.scripting.executeScript({
			target: { tabId },
			world,
			func,
			args,
		});
		if (!Array.isArray(results) || results.length === 0) {
			return { fallback: true, reason: "empty scripting result" };
		}
		return { executed: true, value: results[0].result };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (isPreExecutionScriptingError(msg)) {
			return { fallback: true, reason: msg };
		}
		throw new Error(`JS exception: ${msg}`);
	}
}

async function runRpc(msg, socket) {
	switch (msg.op) {
		case "attach": {
			const tab = await chrome.tabs.get(msg.tabId);
			if (tab.discarded) {
				if (!msg.wake) {
					throw new Error("tab is discarded");
				}
				await wakeTabIfDiscarded(msg.tabId);
			}
			const target = { tabId: msg.tabId };
			// A lost attach reply can leave our own debugger live. Probe ownership
			// without detaching any other debugger or running page code.
			if (ownAttachedTabs.has(msg.tabId)) {
				try {
					await chrome.debugger.sendCommand(target, "Page.getFrameTree");
					return {};
				} catch (err) {
					if (!/not attached/i.test(String(err))) throw err;
					ownAttachedTabs.delete(msg.tabId);
				}
			}
			try {
				await chrome.debugger.attach(target, "1.3");
			} catch (err) {
				// During a redirect Chrome may briefly have no attachable renderer.
				// Only retry a live, navigating tab, never a denial or conflict.
				const current = await chrome.tabs.get(msg.tabId);
				if (current.status !== "loading" || /denied|another debugger|restricted|permission/i.test(String(err))) throw err;
				await new Promise(resolve => setTimeout(resolve, 150));
				if (socket && ws !== socket) throw new Error("relay socket closed during attach");
				await chrome.debugger.attach(target, "1.3");
			}
			if (socket && (ws !== socket || socket.readyState !== WebSocket.OPEN)) {
				await chrome.debugger.detach({ tabId: msg.tabId }).catch(() => {});
				throw new Error("relay socket closed during attach");
			}
			ownAttachedTabs.add(msg.tabId);
			return {};
		}
		case "detach":
			try {
				await chrome.debugger.detach({ tabId: msg.tabId });
				ownAttachedTabs.delete(msg.tabId);
			} catch (err) {
				const errMsg = err instanceof Error ? err.message : String(err);
				if (/not attached|no tab with/i.test(errMsg)) {
					ownAttachedTabs.delete(msg.tabId);
				}
				throw err;
			}
			return {};
		case "send":
			try {
				return await chrome.debugger.sendCommand(
					msg.sessionId ? { tabId: msg.tabId, sessionId: msg.sessionId } : { tabId: msg.tabId },
					msg.method,
					msg.params,
				);
			} catch (err) {
				if (!msg.sessionId && /not attached/i.test(String(err)) && ownAttachedTabs.delete(msg.tabId)) {
					post({ t: "detached", tabId: msg.tabId, reason: "not_attached" });
				}
				throw err;
			}
		case "createTab": {
			const createProps = { url: msg.url, active: msg.background === false };
			if (typeof msg.windowId === "number") createProps.windowId = msg.windowId;
			let tab = await chrome.tabs.create(createProps);
			let groupId;
			if (tab.id !== undefined && msg.group && typeof msg.group.title === "string" && msg.group.title) {
				try {
					const res = await enqueueGroupOp(() => groupTabs([tab.id], msg.group.title, msg.group.color || "cyan"));
					if (res && res.grouped && typeof res.grouped[String(tab.id)] === "number") {
						groupId = res.grouped[String(tab.id)];
						tab = await chrome.tabs.get(tab.id).catch(() => tab);
					}
				} catch {
					// Best-effort inline grouping; bridge will still track/retry if needed.
				}
			}
			const snap = snapshot(tab);
			if (!snap) throw new Error("created tab has no id");
			if (groupId !== undefined) return { tab: snap, groupId };
			return { tab: snap };
		}
		case "removeTab":
			await chrome.tabs.remove(msg.tabId);
			return {};
		case "activateTab": {
			const tab = await chrome.tabs.get(msg.tabId);
			if (msg.focusWindow !== false) {
				await chrome.windows.update(tab.windowId, { focused: true });
			}
			await chrome.tabs.update(msg.tabId, { active: true });
			return {};
		}
		case "navigateTab": {
			const tab = await chrome.tabs.update(msg.tabId, { url: msg.url });
			return { url: tab?.pendingUrl ?? tab?.url ?? msg.url };
		}
		case "snapshotTab": {
			const notReady = await ensureScriptingReady(msg.tabId, msg.wake !== false);
			if (notReady) return notReady;
			const exec = await runScripting(msg.tabId, "ISOLATED", snapshotInPage);
			if (!exec.executed) return exec;
			return { result: exec.value };
		}
		case "clickSelector": {
			const notReady = await ensureScriptingReady(msg.tabId, msg.wake !== false);
			if (notReady) return notReady;
			const exec = await runScripting(msg.tabId, "ISOLATED", clickInPage, [
				msg.selector,
				Boolean(msg.scroll),
				Boolean(msg.focus),
			]);
			if (!exec.executed) return exec;
			const out = exec.value;
			if (!out || out.ok !== true) throw new Error(out?.error || "click failed");
			return { result: out.value };
		}
		case "typeSelector": {
			const notReady = await ensureScriptingReady(msg.tabId, msg.wake !== false);
			if (notReady) return notReady;
			const exec = await runScripting(msg.tabId, "ISOLATED", typeInPage, [
				msg.selector,
				msg.text,
				msg.clearFirst !== false,
				Boolean(msg.scroll),
				Boolean(msg.focus),
			]);
			if (!exec.executed) return exec;
			const out = exec.value;
			if (!out || out.ok !== true) throw new Error(out?.error || "type failed");
			return { result: out.value };
		}
		case "selectOption":
		case "uploadFile": {
			const notReady = await ensureScriptingReady(msg.tabId, msg.wake !== false);
			if (notReady) return notReady;
			const func = msg.op === "selectOption" ? selectInPage : uploadInPage;
			const exec = await runScripting(msg.tabId, "ISOLATED", func, [msg.args]);
			if (!exec.executed) return exec;
			const out = exec.value;
			if (out?.fallback) return out;
			if (!out?.value) throw new Error(out?.error || msg.op + " failed");
			return { result: out.value };
		}
		case "evalTab": {
			const notReady = await ensureScriptingReady(msg.tabId, msg.wake !== false);
			if (notReady) return notReady;
			const exec = await runScripting(msg.tabId, "MAIN", evalInPage, [
				msg.expression,
				Boolean(msg.awaitPromise),
			]);
			if (!exec.executed) return exec;
			const out = exec.value;
			if (!out) throw new Error("JS exception: empty eval result");
			if (out.fallback) return out;
			if (out.ok !== true) throw new Error(`JS exception: ${out.error || "JavaScript evaluation exception"}`);
			return { valueJson: out.valueJson };
		}
		case "group":
			return await enqueueGroupOp(() => groupTabs(msg.tabIds, msg.title, msg.color));
		case "ungroup":
			if (typeof chrome.tabs.ungroup === "function") {
				await enqueueGroupOp(() => chrome.tabs.ungroup(msg.tabIds).catch(() => {}));
			}
			return {};
		default:
			throw new Error(`unknown rpc op: ${String(msg.op)}`);
	}
}

function handleRelayMessage(raw, socket) {
	let msg;
	try {
		msg = JSON.parse(raw);
	} catch {
		return;
	}
	if (!msg || msg.t === "pong") return;
	if (msg.t !== "rpc") return;
	void runRpc(msg, socket)
		.then(result => {
			if (ws === socket) post({ t: "rpcResult", id: msg.id, ok: true, result: result ?? {} });
		})
		.catch(err => {
			if (ws === socket) {
				post({
					t: "rpcResult",
					id: msg.id,
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		});
}

async function detachAllOwnedTabs() {
	const tabIds = Array.from(ownAttachedTabs);
	for (const tabId of tabIds) {
		try {
			await chrome.debugger.detach({ tabId });
			ownAttachedTabs.delete(tabId);
		} catch (err) {
			const errMsg = err instanceof Error ? err.message : String(err);
			if (/not attached|no tab with/i.test(errMsg)) {
				ownAttachedTabs.delete(tabId);
			}
		}
	}
}

function runDisconnectCleanup() {
	const task = disconnectCleanup.then(async () => {
		await detachAllOwnedTabs();
	});
	disconnectCleanup = task.catch(() => {});
	return task;
}

function scheduleReconnect() {
	if (reconnectTimer !== null) clearTimeout(reconnectTimer);
	const delay = reconnectDelay;
	reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		void connect();
	}, delay);
}

async function connect() {
	if (connectPending || ws) return;
	connectPending = true;
	let settings;
	try {
		await disconnectCleanup;
		if (ws) return;
		settings = await loadSettings();
		if (ws) return;
	} finally {
		connectPending = false;
	}
	activePort = settings.port;
	connectionState = "connecting";
	const tokenQuery = settings.token ? `?token=${encodeURIComponent(settings.token)}` : "";
	const url = `ws://127.0.0.1:${settings.port}/ext${tokenQuery}`;
	const socket = new WebSocket(url);
	ws = socket;

	socket.onopen = () => {
		connectionState = "connected";
		reconnectDelay = RECONNECT_MIN_MS;
		cancelRestoreGroups();
		void setBadge(true);
		void buildHello().then(hello => {
			if (ws === socket) post(hello);
		});
		if (pingTimer !== null) clearInterval(pingTimer);
		pingTimer = setInterval(() => post({ t: "ping" }), PING_INTERVAL_MS);
	};

	socket.onmessage = event => {
		if (typeof event.data === "string") handleRelayMessage(event.data, socket);
	};

	socket.onclose = () => {
		if (ws !== socket) return;
		ws = null;
		connectionState = "disconnected";
		if (pingTimer !== null) {
			clearInterval(pingTimer);
			pingTimer = null;
		}
		void setBadge(false);
		scheduleRestoreGroups();
		void runDisconnectCleanup().finally(() => {
			if (!ws) scheduleReconnect();
		});
	};

	socket.onerror = () => {
		socket.close();
	};
}

// ---- event streaming ---------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
	if (source.tabId === undefined) return;
	post({ t: "cdpEvent", tabId: source.tabId, sessionId: source.sessionId, method, params });
});

chrome.debugger.onDetach.addListener((source, reason) => {
	if (source.tabId === undefined) return;
	ownAttachedTabs.delete(source.tabId);
	post({ t: "detached", tabId: source.tabId, reason });
});

chrome.tabs.onCreated.addListener(tab => {
	const snap = snapshot(tab);
	if (snap) post({ t: "tabCreated", tab: snap });
});

chrome.tabs.onUpdated.addListener((_tabId, _changeInfo, tab) => {
	const snap = snapshot(tab);
	if (snap) post({ t: "tabUpdated", tab: snap });
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
	void chrome.tabs
		.get(tabId)
		.then(tab => {
			const snap = snapshot(tab);
			if (snap) post({ t: "tabUpdated", tab: snap });
		})
		.catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
	ownAttachedTabs.delete(tabId);
	post({ t: "tabRemoved", tabId });
});

// ---- options page bridge -----------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	if (!msg || typeof msg !== "object") return false;
	if (msg.type === "getStatus") {
		sendResponse({ state: connectionState, port: activePort });
		return false;
	}
	if (msg.type === "reconnect") {
		reconnectDelay = RECONNECT_MIN_MS;
		if (ws) ws.close();
		else void connect();
		sendResponse({ ok: true });
		return false;
	}
	return false;
});

// ---- lifecycle ---------------------------------------------------------------

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => {
	if (alarm.name === KEEPALIVE_ALARM) void connect();
});

chrome.storage.onChanged.addListener((_changes, areaName) => {
	if (areaName !== "local") return;
	reconnectDelay = RECONNECT_MIN_MS;
	if (ws) ws.close();
	else void connect();
});

chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage());
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());

void connect();
