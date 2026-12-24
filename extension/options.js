// Options page for T3 Browser Relay (plain JS, shipped as-is).
const DEFAULT_PORT = 9224;
const portInput = document.getElementById("port");
const tokenInput = document.getElementById("token");
const toggleTokenBtn = document.getElementById("toggle-token");
const reconnectBtn = document.getElementById("reconnect");
const connPill = document.getElementById("conn-pill");
const connText = document.getElementById("conn-text");
const status = document.getElementById("status");

chrome.storage.local.get({ port: DEFAULT_PORT, token: "" }).then(stored => {
	portInput.value = String(stored.port);
	tokenInput.value = String(stored.token);
});

async function refreshConnectionStatus() {
	try {
		const res = await chrome.runtime.sendMessage({ type: "getStatus" });
		const state = res?.state ?? "disconnected";
		const port = res?.port ?? DEFAULT_PORT;
		connPill.className = state === "connected" ? "pill connected" : state === "connecting" ? "pill connecting" : "pill";
		connText.textContent =
			state === "connected"
				? `Connected :${port}`
				: state === "connecting"
					? `Connecting :${port}`
					: `Disconnected :${port}`;
	} catch {
		connPill.className = "pill";
		connText.textContent = "Disconnected";
	}
}

void refreshConnectionStatus();
setInterval(() => void refreshConnectionStatus(), 1500);

toggleTokenBtn.addEventListener("click", () => {
	const hidden = tokenInput.type === "password";
	tokenInput.type = hidden ? "text" : "password";
	toggleTokenBtn.textContent = hidden ? "Hide" : "Show";
});

reconnectBtn.addEventListener("click", async () => {
	await chrome.runtime.sendMessage({ type: "reconnect" }).catch(() => {});
	setTimeout(() => void refreshConnectionStatus(), 250);
});

document.getElementById("save").addEventListener("click", async () => {
	const port = Number(portInput.value);
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		status.className = "error";
		status.textContent = "invalid port";
		return;
	}
	await chrome.storage.local.set({ port, token: tokenInput.value });
	status.className = "";
	status.textContent = "saved";
	setTimeout(() => void refreshConnectionStatus(), 300);
	setTimeout(() => {
		status.textContent = "";
	}, 1500);
});
