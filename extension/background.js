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
const KEEPALIVE_ALARM = "t3-relay-keepalive";
const GROUP_TITLE_KEY = "t3GroupTitle";

let ws = null;
let reconnectDelay = RECONNECT_MIN_MS;
let pingTimer = null;
let reconnectTimer = null;
let connectionState = "disconnected"; // "disconnected" | "connecting" | "connected"
let activePort = DEFAULT_PORT;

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
async function wakeTabIfDiscarded(tabId, timeoutMs = 10_000) {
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
			if (
				!updatedTab.discarded &&
				(changeInfo.discarded === false || updatedTab.status === "loading" || updatedTab.status === "complete")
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
		} else {
			groupId = await chrome.tabs.group({ tabIds: ids });
		}
		await chrome.tabGroups.update(groupId, { title, color });
		for (const id of ids) grouped[String(id)] = groupId;
	}
	return { grouped };
}

/** Dissolve every relay-titled group when the relay disconnects. */
async function restoreGroups() {
	if (!chrome.tabGroups || typeof chrome.tabs.ungroup !== "function") return;
	if (!relayGroupTitle) {
		const stored = await chrome.storage.session.get({ [GROUP_TITLE_KEY]: "" }).catch(() => ({ [GROUP_TITLE_KEY]: "" }));
		const raw = stored[GROUP_TITLE_KEY];
		relayGroupTitle = typeof raw === "string" && raw ? raw : null;
	}
	if (!relayGroupTitle) return;
	const groups = await chrome.tabGroups.query({ title: relayGroupTitle }).catch(() => []);
	for (const group of groups) {
		const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
		const ids = tabs.map(tab => tab.id).filter(id => id !== undefined);
		if (ids.length > 0) await chrome.tabs.ungroup(ids).catch(() => {});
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
	const [tabs, targets] = await Promise.all([chrome.tabs.query({}), chrome.debugger.getTargets()]);
	const snapshots = [];
	for (const tab of tabs) {
		const snap = snapshot(tab);
		if (snap) snapshots.push(snap);
	}
	const attachedTabIds = [];
	for (const target of targets) {
		if (target.attached && target.tabId !== undefined) attachedTabIds.push(target.tabId);
	}
	const versionMatch = /Chrome\/[\d.]+/.exec(navigator.userAgent);
	return {
		t: "hello",
		userAgent: navigator.userAgent,
		browserVersion: versionMatch ? versionMatch[0] : "Chrome/unknown",
		tabs: snapshots,
		attachedTabIds,
	};
}

async function runRpc(msg) {
	switch (msg.op) {
		case "attach": {
			const tab = await chrome.tabs.get(msg.tabId);
			if (tab.discarded) {
				if (!msg.wake) {
					throw new Error("tab is discarded");
				}
				await wakeTabIfDiscarded(msg.tabId);
			}
			await chrome.debugger.attach({ tabId: msg.tabId }, "1.3");
			return {};
		}
		case "detach":
			await chrome.debugger.detach({ tabId: msg.tabId });
			return {};
		case "send":
			return await chrome.debugger.sendCommand(
				msg.sessionId ? { tabId: msg.tabId, sessionId: msg.sessionId } : { tabId: msg.tabId },
				msg.method,
				msg.params,
			);
		case "createTab": {
			const tab = await chrome.tabs.create({ url: msg.url });
			const snap = snapshot(tab);
			if (!snap) throw new Error("created tab has no id");
			return { tab: snap };
		}
		case "removeTab":
			await chrome.tabs.remove(msg.tabId);
			return {};
		case "activateTab": {
			const tab = await chrome.tabs.get(msg.tabId);
			await chrome.windows.update(tab.windowId, { focused: true });
			await chrome.tabs.update(msg.tabId, { active: true });
			return {};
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

function handleRelayMessage(raw) {
	let msg;
	try {
		msg = JSON.parse(raw);
	} catch {
		return;
	}
	if (!msg || msg.t === "pong") return;
	if (msg.t !== "rpc") return;
	void runRpc(msg)
		.then(result => post({ t: "rpcResult", id: msg.id, ok: true, result: result ?? {} }))
		.catch(err => {
			post({
				t: "rpcResult",
				id: msg.id,
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			});
		});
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
	if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
	const settings = await loadSettings();
	activePort = settings.port;
	connectionState = "connecting";
	const tokenQuery = settings.token ? `?token=${encodeURIComponent(settings.token)}` : "";
	const url = `ws://127.0.0.1:${settings.port}/ext${tokenQuery}`;
	const socket = new WebSocket(url);
	ws = socket;

	socket.onopen = () => {
		connectionState = "connected";
		reconnectDelay = RECONNECT_MIN_MS;
		void setBadge(true);
		void buildHello().then(hello => post(hello));
		if (pingTimer !== null) clearInterval(pingTimer);
		pingTimer = setInterval(() => post({ t: "ping" }), PING_INTERVAL_MS);
	};

	socket.onmessage = event => {
		if (typeof event.data === "string") handleRelayMessage(event.data);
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
		void restoreGroups();
		scheduleReconnect();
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

chrome.tabs.onRemoved.addListener(tabId => {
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
