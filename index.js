'use strict';

/**
 * BoneBot — headless BananaSMP bot.
 *
 *   connect -> /register or /login -> /server lifesteal -> optional shop loop
 *
 * No Minecraft client needed. Runs on Windows and on Android (Termux).
 *
 * Two server quirks are handled here:
 *   1. The network pushes a resource pack during configuration and waits for an
 *      answer. Without one the connection just hangs.
 *   2. The lifesteal anti-cheat sends position corrections with random negative
 *      teleport ids. Confirming one twice (or confirming an id the server no
 *      longer waits for) makes Paper disconnect with
 *      "Invalid move player packet received". Confirms are deduped and the
 *      anti-cheat corrections are ignored.
 */

const fs = require('fs');
const path = require('path');
const mineflayer = require('mineflayer');

// Optional navigation plugin. Without it the bot still farms; movement
// commands just report that navigation is unavailable.
let navLib = null;
try { navLib = require('mineflayer-pathfinder'); } catch { /* navigation disabled */ }

const ROOT = path.resolve(__dirname, '..');
// The mobile app bundle is read-only; writable state lives in BONEBOT_DATA_DIR.
const DATA_DIR = process.env.BONEBOT_DATA_DIR || ROOT;
const config = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const ONCE = process.argv.includes('--once');

// Override config from the command line or environment, e.g.
//   node src/index.js --username Steve --password Secret123
//   BONEBOT_USERNAME=Steve BONEBOT_PASSWORD=Secret123 node src/index.js
for (const arg of process.argv.slice(2)) {
	const match = arg.match(/^--(username|password|host|port|version|server)=(.+)$/);
	if (!match) continue;
	config[match[1]] = match[1] === 'port' ? Number(match[2]) : match[2];
}
if (process.env.BONEBOT_USERNAME) config.username = process.env.BONEBOT_USERNAME;
if (process.env.BONEBOT_PASSWORD) config.password = process.env.BONEBOT_PASSWORD;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every line goes to stdout and to console.log, which the live viewer serves.
const LOG_FILE = path.join(DATA_DIR, 'console.log');
let logLines = 0;
const log = (...args) => {
	const line = `[${new Date().toTimeString().slice(0, 8)}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
	console.log(line);
	try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch { /* viewer may be reading it */ }
	// Keep the log file small on phones that run for days.
	if (++logLines % 500 === 0) {
		try {
			if (fs.statSync(LOG_FILE).size > 4 * 1024 * 1024) {
				const kept = fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-2000).join('\n');
				fs.writeFileSync(LOG_FILE, kept);
			}
		} catch { /* ignore */ }
	}
};

let bot = null;
let authDone = false;
let arrived = false;
let switching = false;
let shopRunning = false;
let stopping = false;
let paused = false;
let connecting = false;
let reconnectTimer = null;
let lastRegisterAt = 0;
let lastLoginAt = 0;
let authPromptSeen = false;
let switchStartedAt = 0;
let switchAttempts = 0;
let rtpStarted = false;
const tpaAccepted = new Map();
let pendingTpaName = '';
let pendingTpaAt = 0;
let pendingTpa = null;
let lastPurchase = { at: 0, count: 0 };
let lastRtpAt = 0;
let rtpInProgress = false;
let lastTeleportedAt = 0;

// Session stats for the mobile dashboard.
const sessionStartedAt = Date.now();
const stats = {
	cycles: 0,
	bonesBought: 0,
	stacksDropped: 0,
	balance: null,
	startBalance: null,
	lastBalanceAt: 0,
	lastPurchaseAt: 0,
	lastCycleAt: 0,
	lastError: '',
	reconnects: 0,
};
let lastKickReason = '';
let lastProgressAt = Date.now();
let lastStallRecoveryAt = 0;
let stallRecoveries = 0;
let reconnectAttempts = 0;
let lastBalanceRequestAt = 0;
let lastEatAt = 0;
let cycleActive = false;
let deathAt = 0;
let resumeShopAfterEat = false;

// Navigation state (mineflayer-pathfinder).
const nav = {
	active: false,
	label: '',
	kind: '',
	startedAt: 0,
	follow: '',
};

const FOOD_NAMES = new Set([
	'bread', 'cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton',
	'cooked_rabbit', 'cooked_cod', 'cooked_salmon', 'baked_potato', 'golden_carrot',
	'apple', 'carrot', 'melon_slice', 'sweet_berries', 'glow_berries', 'cookie',
]);

// ---------------------------------------------------------------------------
// text helpers
// ---------------------------------------------------------------------------

function textOf(value) {
	if (value == null) return '';
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
			try {
				return textOf(JSON.parse(trimmed));
			} catch {
				// not JSON
			}
		}
		return value;
	}
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (Array.isArray(value)) return value.map(textOf).join('');
	if (typeof value === 'object') {
		// Raw NBT from the server (GUI titles): { type: 'compound', value: { text: { type: 'string', value: '...' } } }
		if (value.type === 'string' && typeof value.value === 'string') return value.value;
		if (value.type === 'compound' && value.value) return textOf(value.value);
		if (value.type === 'list' && Array.isArray(value.value)) return textOf(value.value);
		if (typeof value.text === 'string') return value.text + textOf(value.extra);
		if (value.text) return textOf(value.text) + textOf(value.extra);
		if (value.extra) return textOf(value.extra);
		if (value.value !== undefined) return textOf(value.value);
		if (typeof value.toString === 'function') {
			try {
				const rendered = value.toString();
				if (rendered && rendered !== '[object Object]') return rendered;
			} catch {
				// ignore
			}
		}
	}
	return '';
}

const windowTitle = (window) => (window ? textOf(window.title).toLowerCase() : '');

// Collect run_command values from clickable chat components ([Accept] [Deny]).
function collectCommands(value, out = []) {
	if (value == null) return out;
	if (Array.isArray(value)) {
		for (const entry of value) collectCommands(entry, out);
		return out;
	}
	if (typeof value === 'object') {
		if (value.clickEvent && typeof value.clickEvent.value === 'string') out.push(value.clickEvent.value);
		if (value.click_event) collectCommands(value.click_event, out);
		if (value.extra) collectCommands(value.extra, out);
		if (value.with) collectCommands(value.with, out);
		if (value.value && typeof value.value === 'object') collectCommands(value.value, out);
		if (value.type && value.value && typeof value.value === 'object') collectCommands(value.value, out);
	}
	return out;
}

// ---------------------------------------------------------------------------
// connection + protocol fixes
// ---------------------------------------------------------------------------

function installTeleportGuard(client) {
	const confirmed = new Set();
	const originalWrite = client.write.bind(client);
	let suppressMovesUntil = 0;

	client.write = (name, params) => {
		if (name === 'teleport_confirm') {
			const id = params && params.teleportId;
			// Negative ids are anti-cheat corrections; confirming them races with
			// the proxy's reconfiguration and gets the bot kicked.
			if (typeof id !== 'number' || id < 0) {
				suppressMovesUntil = Date.now() + 400;
				return;
			}
			// The proxy sometimes repeats the same teleport id. Answering twice
			// makes the server reject the extra movement packet and kick us.
			if (confirmed.has(id)) {
				suppressMovesUntil = Date.now() + 400;
				return;
			}
			confirmed.add(id);
			if (confirmed.size > 5000) confirmed.clear();
		}
		if (Date.now() < suppressMovesUntil && (name === 'position' || name === 'look' || name === 'position_look')) {
			return;
		}
		return originalWrite(name, params);
	};
}

function installResourcePackHandler(client) {
	client.on('add_resource_pack', (data) => {
		if (!data || !data.uuid) return;
		log(`Resource pack ${String(data.uuid).slice(0, 8)}… accepting.`);
		try {
			client.write('resource_pack_receive', { uuid: data.uuid, result: 3 }); // accepted
			setTimeout(() => {
				try {
					client.write('resource_pack_receive', { uuid: data.uuid, result: 0 }); // loaded
				} catch {
					// connection may have moved on
				}
			}, 200);
		} catch (error) {
			log('Resource pack reply failed:', error.message);
		}
	});
}

function connect() {
	reconnectTimer = null;
	if (paused) { log('Connect skipped (paused). Use !connect first.'); return; }
	connecting = true;
	authDone = false;
	arrived = false;
	switching = false;
	shopRunning = false;
	authPromptSeen = false;
	switchStartedAt = 0;
	switchAttempts = 0;
	deathAt = 0;
	lastProgressAt = Date.now();
	lastStallRecoveryAt = 0;
	stallRecoveries = 0;

	// The live viewer shows which account is running.
	try { fs.writeFileSync(path.join(DATA_DIR, 'botname.txt'), String(config.username || '')); } catch { /* ignore */ }

	log(`Connecting to ${config.host}:${config.port} as ${config.username} (${config.version})…`);

	// Always close the previous socket before opening a new one. Two live
	// sessions on one account is what makes the server kick with "not logged
	// into your Minecraft account".
	if (bot) {
		const previous = bot;
		bot = null;
		try { previous.removeAllListeners(); } catch { /* ignore */ }
		try { previous.end(); } catch { /* ignore */ }
	}

	bot = mineflayer.createBot({
		host: config.host,
		port: Number(config.port) || 25565,
		username: config.username,
		auth: config.auth || 'offline',
		version: config.version || '1.21.11',
		hideErrors: true,
		checkTimeoutInterval: 60000,
	});

	// The bot never walks; simulating physics after a server switch only
	// produces movement packets that the anti-cheat rejects.
	bot.physicsEnabled = false;

	if (navLib) {
		try { bot.loadPlugin(navLib.pathfinder); } catch (error) { log('Navigation plugin failed:', error.message); }
	}

	installTeleportGuard(bot._client);
	installResourcePackHandler(bot._client);

	bot.on('message', onMessage);
	bot.on('spawn', onSpawn);
	bot.on('spawn', () => { connecting = false; reconnectAttempts = 0; lastKickReason = ''; });
	bot.on('goal_reached', () => {
		if (!nav.active) return;
		if (nav.kind === 'follow') {
			// Keep the follow goal active; the watchdog re-issues it when the
			// player walks away again.
			log(`Caught up with ${nav.follow}.`);
			return;
		}
		log('Reached', nav.label + '.');
		stopNavigation();
	});
	bot.on('path_update', (result) => {
		if (!nav.active || !result) return;
		if (result.status === 'noPath') {
			log('No path found to', nav.label + '.');
			stopNavigation();
		} else if (result.status === 'timeout') {
			log('Navigation timed out before reaching', nav.label + '.');
			stopNavigation();
		}
	});
	bot.on('kicked', (reason) => {
		const text = textOf(reason) || '';
		stats.lastError = 'Kicked';
		lastKickReason = text;
		log('Kicked:', text);
		if (/not logged into your minecraft|invalid session|failed to (verify|authenticate)|try restarting/i.test(text)) {
			authDone = false;
			log('Server rejected the account session; a clean reconnect will follow.');
		}
	});
	bot.on('error', (error) => log('Error:', error.message));
	bot.on('death', () => {
		deathAt = Date.now();
		stats.lastError = 'Died';
		if (nav.active) stopNavigation('died');
		log('Bot died; waiting for respawn.');
	});
	bot.on('end', (reason) => {
		log('Disconnected:', reason || 'unknown');
		connecting = false;
		shopRunning = false;
		switching = false;
		nav.active = false;
		nav.follow = '';
		scheduleReconnect();
	});

	// Once in play, start the arrival watchdog.
	const watchdog = setInterval(() => {
		if (!bot || !bot._client || bot._client.state !== 'play') return;
		// Keep following a moving player: re-target when the path goes idle.
		if (nav.active && nav.kind === 'follow' && navLib && bot.pathfinder) {
			const player = bot.players ? bot.players[nav.follow] : null;
			const entity = player && player.entity;
			if (!entity) {
				log('Lost sight of', nav.follow + '; stopping follow.');
				stopNavigation();
			} else {
				let moving = false;
				try { moving = bot.pathfinder.isMoving(); } catch { /* ignore */ }
				const distance = bot.entity && bot.entity.position
					? bot.entity.position.distanceTo(entity.position)
					: 0;
				if (!moving && distance > 4) {
					try { bot.pathfinder.setGoal(new navLib.goals.GoalFollow(entity, 3)); } catch { /* ignore */ }
				}
			}
		}
		onPlayTick();
	}, 1000);
	bot.once('end', () => clearInterval(watchdog));

	// Periodic status so the console shows where the bot is and what it holds.
	const heartbeat = setInterval(() => {
		if (!bot || !bot._client || bot._client.state !== 'play') return;
		const pos = bot.entity ? bot.entity.position : null;
		log(
			`Status: pos=${pos ? `${pos.x.toFixed(0)},${pos.y.toFixed(0)},${pos.z.toFixed(0)}` : '?'}`,
			`xp=${bot.experience ? bot.experience.level : '?'}`,
			`bones=${countBones()}`,
			`window=${bot.currentWindow ? windowTitle(bot.currentWindow) || 'open' : 'none'}`,
		);
	}, 20000);
	bot.once('end', () => clearInterval(heartbeat));
}

function scheduleReconnect() {
	if (stopping || paused || reconnectTimer) return;
	reconnectAttempts += 1;
	stats.reconnects += 1;
	const base = Number(config.reconnectDelayMs) || 8000;
	// Back off up to one minute so a downed server is not hammered.
	let delay = Math.min(base * Math.pow(2, Math.max(0, reconnectAttempts - 1)), 60000);
	// A session-rejected kick needs a pause: reconnecting instantly lands in
	// the same closing session and gets the same kick.
	if (/not logged into your minecraft|invalid session|failed to (verify|authenticate)|try restarting/i.test(lastKickReason)) {
		delay = Math.max(delay, 15000);
	}
	log(`Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})…`);
	reconnectTimer = setTimeout(connect, delay);
}

// ---------------------------------------------------------------------------
// chat / auth
// ---------------------------------------------------------------------------

function chat(text) {
	if (!bot || !bot._client || bot._client.state !== 'play') {
		log('Not in play state, cannot send:', text);
		return false;
	}
	try {
		bot.chat(text);
		return true;
	} catch (error) {
		log('Chat failed:', error.message);
		return false;
	}
}

function register() {
	if (Date.now() - lastRegisterAt < 5000) return;
	lastRegisterAt = Date.now();
	log('Registering account…');
	chat(`/register ${config.password} ${config.password}`);
}

function login() {
	if (Date.now() - lastLoginAt < 5000) return;
	lastLoginAt = Date.now();
	log('Logging in…');
	chat(`/login ${config.password}`);
}

function requestApproval(name, command) {
	const allowList = Array.isArray(config.tpaAcceptFrom) ? config.tpaAcceptFrom : [];
	if (name && name !== 'someone' && allowList.length > 0 &&
		!allowList.some((n) => String(n).toLowerCase() === String(name).toLowerCase())) {
		log(`TPA from ${name} ignored (not in tpaAcceptFrom).`);
		pendingTpaName = '';
		return;
	}
	pendingTpa = { name: name || 'someone', command: command || config.tpaAcceptCommand, at: Date.now() };
	pendingTpaName = '';
	log(`TPA REQUEST from ${pendingTpa.name} — type !accept in the console (or click "Accept TPA").`);
}

function onMessage(jsonMessage) {
	const message = textOf(jsonMessage);
	if (config.logChat) log('[chat]', message);
	const m = message.toLowerCase();

	// Dashboard balance: "Your Balance: $5,986,126.08."
	const balanceMatch = message.match(/your balance:\s*\$([\d,]+(?:\.\d+)?)/i);
	if (balanceMatch) {
		const value = Number(balanceMatch[1].replace(/,/g, ''));
		if (!Number.isNaN(value)) {
			stats.balance = value;
			if (stats.startBalance == null) stats.startBalance = value;
			stats.lastBalanceAt = Date.now();
		}
	}

	if (/you have been teleported to/i.test(message)) lastTeleportedAt = Date.now();

	// Teleport requests: never auto-accept. Log it and wait for your approval.
	const commands = collectCommands(jsonMessage);
	const acceptCommand = commands.find((c) => /^\/tpa?accept\b/i.test(c));

	// BananaSMP splits the request over several chat lines.
	const wants = message.match(/The player ([A-Za-z0-9_]{3,16}) wants/i);
	if (wants) {
		pendingTpaName = wants[1];
		pendingTpaAt = Date.now();
		return;
	}
	if (/you to teleport to them/i.test(message) && pendingTpaName && Date.now() - pendingTpaAt < 8000) {
		requestApproval(pendingTpaName, acceptCommand || config.tpaAcceptCommand);
		return;
	}
	if (acceptCommand) {
		const fresh = pendingTpaName && Date.now() - pendingTpaAt < 15000 ? pendingTpaName : 'someone';
		requestApproval(fresh, acceptCommand);
		return;
	}

	// Other request phrasings.
	const tpa = message.match(/([A-Za-z0-9_]{3,16})\s+(?:has sent you a teleport request|requests? (?:to teleport|a teleport)|wants to teleport)/i);
	if (tpa) {
		requestApproval(tpa[1], config.tpaAcceptCommand);
		return;
	}

	if (m.includes('already logged in')) {
		authenticated('already logged in');
		return;
	}
	if (m.includes('already registered')) {
		login();
		return;
	}
	if (/(successfully logged in|logged in successfully|you are now logged in|login successful|you have been logged in)/.test(m)) {
		authenticated('login');
		return;
	}
	if (/(successfully registered|registered successfully|registration successful|you have been registered)/.test(m)) {
		log('Registered.');
		authPromptSeen = true;
		// Auth plugins usually log the player in right after registering.
		setTimeout(() => authenticated('register'), 1500);
		return;
	}
	if (m.includes('/register') || m.includes('please register') || m.includes('not registered')) {
		authPromptSeen = true;
		register();
		return;
	}
	if (m.includes('/login') || m.includes('please login') || m.includes('please log in') || m.includes('not logged in')) {
		authPromptSeen = true;
		login();
		return;
	}
	if (/kicked from lifesteal|invalid move player packet/.test(m)) {		log('Kicked from lifesteal; returning to lobby and retrying.');
		arrived = false;
		switching = false;
		shopRunning = false;
		switchAttempts = 0;
		setTimeout(() => switchToLifesteal(true), Number(config.reconnectDelayMs) || 8000);
		return;
	}
	if (/(not enough (money|coins|funds)|insufficient funds|can't afford|cannot afford|you need \$|you only have \$)/.test(m) && !/inventory space/.test(m)) {
		log('Out of money.');
		stats.lastError = 'Out of money';
		if (config.stopOnOutOfMoney !== false) stopShop('out of money');
		return;
	}
	if (/not enough inventory space|inventory is full/.test(m)) {
		log('Inventory full; clearing it before the next buy.');
		return;
	}
	const boughtMatch = message.match(/You bought\s+([\d.,]+)x\s+Bone/i);
	if (boughtMatch) {
		lastPurchase = { at: Date.now(), count: Number(boughtMatch[1].replace(/[.,]/g, '')) || 0 };
		stats.lastPurchaseAt = lastPurchase.at;
		stats.lastError = '';
		lastProgressAt = lastPurchase.at;
		return;
	}
	if (/(shop|buy).*(disabled|not available)/.test(m)) {
		log('Shop is not available here.');
	}
}

function authenticated(source) {
	if (authDone) return;
	authDone = true;
	log(`Authenticated (${source}).`);
	setTimeout(async () => {
		await waitForPlay(15000);
		switchToLifesteal(false);
	}, Number(config.serverDelayMs) || 1500);
}

function waitForPlay(timeoutMs) {
	return new Promise((resolve) => {
		const startedAt = Date.now();
		const check = () => {
			if (bot && bot._client && bot._client.state === 'play') return resolve(true);
			if (Date.now() - startedAt >= timeoutMs) return resolve(false);
			setTimeout(check, 100);
		};
		check();
	});
}

function onSpawn() {
	log('Spawned.', bot.game ? `mode=${bot.game.gameMode}` : '');

	// After a death the bot respawns at the world spawn; move it back out.
	if (deathAt && Date.now() - deathAt < 60000) {
		deathAt = 0;
		if (arrived && config.autoRtpOnDeath !== false) {
			log('Recovering after death; running /rtp.');
			setTimeout(() => doRtp().catch((error) => log('rtp failed:', error.message)), 2500);
		}
	}

	if (bot.game && bot.game.gameMode === 'survival') {
		if (switchStartedAt || arrived) onArrived();
		return;
	}

	if (authDone) {
		// Already authenticated: close the lobby selector and go to lifesteal.
		if (bot.currentWindow) {
			try { bot.closeWindow(bot.currentWindow); } catch { /* ignore */ }
		}
		// A switch attempted during reconfiguration can leave this stuck on.
		switching = false;
		setTimeout(() => switchToLifesteal(false), Number(config.serverDelayMs) || 1500);
		return;
	}

	// Some servers don't repeat the auth prompt; try /login after a grace period.
	setTimeout(() => {
		if (authDone || !bot || !bot._client || bot._client.state !== 'play') return;
		if (!authPromptSeen) {
			log('No auth prompt seen; trying /login.');
			login();
		}
		// The account may already have a session (the server then ignores the
		// unprompted /login). Assume auth and let the server correct us.
		setTimeout(() => {
			if (!authDone) authenticated('assumed (no prompt)');
		}, 4000);
	}, Number(config.loginDelayMs) || 2500);
}

// ---------------------------------------------------------------------------
// server switch
// ---------------------------------------------------------------------------

function switchToLifesteal(retry) {
	if (!bot || stopping) return;
	if (!config.server) {
		onArrived();
		return;
	}
	if (switching) return;

	// Always start from a clean screen (lobby selector or a shop window).
	if (bot.currentWindow) {
		try { bot.closeWindow(bot.currentWindow); } catch { /* ignore */ }
	}

	if (retry) {
		// Kicked back to the lobby: nothing else to clean up.
	}

	switching = true;
	switchStartedAt = Date.now();
	switchAttempts += 1;
	arrived = false;
	log(`Switching with /server ${config.server} (attempt ${switchAttempts})…`);
	const sent = chat(`/server ${config.server}`);
	if (!sent) {
		// Still in configuration; the connection will call back on spawn.
		switching = false;
		switchStartedAt = 0;
		switchAttempts = Math.max(0, switchAttempts - 1);
		log('Switch deferred until the connection is in play.');
		setTimeout(() => switchToLifesteal(retry), 4000);
		return;
	}

	setTimeout(() => {
		if (!arrived && !stopping && switchAttempts < (Number(config.maxSwitchAttempts) || 4)) {
			log('Still not on lifesteal; retrying switch.');
			switching = false;
			switchToLifesteal(true);
		} else if (!arrived && !stopping) {
			log('Could not reach lifesteal; reconnecting.');
			try { bot.quit(); } catch { /* ignore */ }
		}
	}, Number(config.switchTimeoutMs) || 25000);
}

async function onArrived() {
	if (arrived) return;
	arrived = true;
	switching = false;
	lastProgressAt = Date.now();
	lastBalanceRequestAt = Date.now();
	stats.lastError = '';
	log('On lifesteal.');

	if (config.rtpOnArrival && !rtpStarted) {
		rtpStarted = true;
		await sleep(Number(config.rtpDelayMs) || 2000);
		try { await doRtp(); } catch (error) { log('rtp failed:', error.message); }
	}

	// Show the current balance in the console once we are on lifesteal.
	setTimeout(() => chat('/bal'), 1200);

	if (config.shopEnabled) {
		setTimeout(startShop, Number(config.shopStartDelayMs) || 3000);
	} else {
		log('Shop loop disabled (set "shopEnabled": true in config.json).');
	}
	if (ONCE && !config.shopEnabled) {
		log('--once: connected and authenticated; exiting.');
		setTimeout(() => shutdown(0), 1000);
	}
}

function waitForAnyWindow(timeoutMs) {
	return new Promise((resolve) => {
		const startedAt = Date.now();
		const check = () => {
			if (bot && bot.currentWindow) return resolve(bot.currentWindow);
			if (Date.now() - startedAt >= timeoutMs) return resolve(null);
			setTimeout(check, 50);
		};
		check();
	});
}

async function doRtp() {
	if (rtpInProgress) return;
	rtpInProgress = true;
	try {
		log('Running /rtp (overworld)…');
		lastRtpAt = Date.now();
		const sentAt = Date.now();
		chat('/rtp');

		// The server sometimes teleports immediately (no menu), sometimes it
		// shows the overworld/nether/end menu.
		let window = null;
		const menuDeadline = Date.now() + 6000;
		while (Date.now() < menuDeadline) {
			if (bot.currentWindow) { window = bot.currentWindow; break; }
			if (lastTeleportedAt > sentAt) break;
			await sleep(100);
		}
		if (!window) {
			if (lastTeleportedAt > sentAt) {
				log('Server teleported directly (no menu).');
				await sleep(1200);
			} else {
				log('No /rtp menu appeared.');
			}
			return;
		}
	// The server sends the empty container first and fills the slots a moment later.
	const waitStart = Date.now();
	while (Date.now() - waitStart < 2500) {
		const filled = window.slots.some((item) => item && item.name !== 'gray_stained_glass_pane');
		if (filled) break;
		await sleep(100);
		window = (bot && bot.currentWindow) || window;
	}
	const items = window.slots
		.map((item, slot) => (item ? `${slot}:${item.name}x${item.count}` : null))
		.filter(Boolean);
	log(`/rtp menu "${windowTitle(window)}": ${items.join(' ')}`);

	const preferred = ['grass_block', 'map', 'oak_sapling', 'green_wool', 'lime_wool', 'grass'];
	let slot = -1;
	for (const name of preferred) {
		const found = window.slots.findIndex((item) => item && item.name === name);
		if (found >= 0) { slot = found; break; }
	}
	if (slot < 0) {
		slot = window.slots.findIndex((item) => {
			if (!item) return false;
			const name = textOf(item.customName || item.displayName || '');
			return /overworld/i.test(name);
		});
	}
	if (slot < 0) {
		log('Could not find an overworld option.');
		return;
	}

	log(`Selecting overworld (slot ${slot})…`);
	const clickedAt = Date.now();
	clickSlot(slot);
	// Wait for "You have been teleported to X Y Z" (takes ~5s).
	const teleportDeadline = Date.now() + 12000;
	while (Date.now() < teleportDeadline && lastTeleportedAt <= clickedAt) await sleep(150);
	await sleep(1200);
	log('After rtp:', bot.entity ? JSON.stringify(bot.entity.position) : 'no entity', 'mode=' + (bot.game && bot.game.gameMode));
	} finally {
		rtpInProgress = false;
	}
}

function onPlayTick() {
	// Arrival is detected by gamemode: the lobby is adventure, lifesteal survival.
	if (switching && bot.game && bot.game.gameMode === 'survival') {
		onArrived();
		return;
	}
	// After a reconfiguration the switch flag can be cleared before survival is seen.
	if (!arrived && switchStartedAt && bot.game && bot.game.gameMode === 'survival') {
		onArrived();
		return;
	}
	// After a death the bot respawns at the spawn point, where ground drops are
	// blocked. Send it back out to the world.
	if (arrived && !rtpInProgress && !nav.active && bot.game && bot.game.gameMode === 'survival' && bot.entity &&
		Date.now() - lastRtpAt > 60000) {
		const pos = bot.entity.position;
		if (Math.abs(pos.x) < 16 && Math.abs(pos.z) < 16) {
			log('Back at spawn; running /rtp again.');
			doRtp().catch((error) => log('rtp failed:', error.message));
		}
	}

	// Keep the app dashboard balance fresh (only when no shop window is open).
	if (arrived && !cycleActive && !bot.currentWindow &&
		Date.now() - lastBalanceRequestAt > (Number(config.balanceIntervalMs) || 60000)) {
		lastBalanceRequestAt = Date.now();
		chat('/bal');
	}

	// Watchdog: the shop loop has not bought anything for a long time.
	if (shopRunning && !paused && !nav.active && stats.lastError !== 'Out of money') {
		const stallMs = Number(config.stallTimeoutMs) || 300000;
		const idle = Date.now() - lastProgressAt;
		if (idle > stallMs && Date.now() - lastStallRecoveryAt > stallMs) {
			lastStallRecoveryAt = Date.now();
			stallRecoveries += 1;
			stats.lastError = 'Farm stalled';
			log(`Watchdog: no purchase for ${Math.round(idle / 1000)}s.`);
			if (config.autoRtpOnStall === false) {
				stopShop('stalled');
			} else {
				doRtp().catch((error) => log('Watchdog rtp failed:', error.message));
				if (stallRecoveries >= 3) {
					log('Watchdog: still stalled; reconnecting.');
					try { if (bot) bot.quit(); } catch { /* ignore */ }
				}
			}
		}
	}

	// Auto-eat. If food gets critical, pause the shop loop so eating is safe.
	if (config.autoEat !== false && !nav.active && bot && bot.food != null) {
		if (bot.food <= 8 && shopRunning && !cycleActive) {
			stopShop('low food');
			resumeShopAfterEat = true;
		}
		if (bot.food <= 14 && !cycleActive && !bot.currentWindow && Date.now() - lastEatAt > 8000) {
			const food = bot.inventory.items().find((item) => FOOD_NAMES.has(item.name));
			if (food) {
				lastEatAt = Date.now();
				autoEat(food);
			}
		}
	}
}

async function autoEat(item) {
	try {
		await bot.equip(item, 'hand');
		await bot.consume();
		log('Ate', item.name, `(food ${bot.food})`);
	} catch (error) {
		log('Eat failed:', error.message);
	} finally {
		if (resumeShopAfterEat && !shopRunning && arrived) {
			resumeShopAfterEat = false;
			log('Food restored; resuming shop loop.');
			setTimeout(startShop, 2000);
		}
	}
}

// ---------------------------------------------------------------------------
// shop loop
// ---------------------------------------------------------------------------

function speedDelays() {
	const speed = Math.max(1, Math.min(10, Number(config.shopSpeed) || 8));
	return {
		clickDelay: Math.floor((10 - speed) / 3) * 50,
		retry: (4 + (10 - speed) * 3) * 50,
		stepTimeout: (40 + (10 - speed) * 4) * 50,
		purchaseTimeout: (30 + (10 - speed) * 4) * 50,
		loopDelay: Math.floor((10 - speed) / 4) * 50,
	};
}

async function startShop() {
	if (shopRunning) return;
	if (nav.active) stopNavigation('shop started');
	shopRunning = true;
	lastProgressAt = Date.now();
	lastStallRecoveryAt = 0;
	stallRecoveries = 0;
	log('Shop loop started.');

	let cycles = 0;
	const maxCycles = Number(config.maxCycles) || 0;
	const maxEmpty = Number(config.maxEmptyPurchases) || 0;
	const dropFailLimit = Number(config.dropFailLimit) || 3;
	let emptyPurchases = 0;
	let dropFailures = 0;

	while (shopRunning && !stopping) {
		try {
			cycleActive = true;
			const result = await shopCycle();
			cycleActive = false;
			cycles += 1;
			if (result.bought > 0) emptyPurchases = 0;
			else emptyPurchases += 1;

			// Bones that can only be trashed are wasted money. If this keeps
			// happening the bot is standing where drops are blocked.
			if (result.bought > 0) {
				if (result.dropped > 0) {
					dropFailures = 0;
				} else {
					dropFailures += 1;
					if (dropFailures >= dropFailLimit) {
						stats.lastError = 'Drops blocked';
						if (config.autoRtpOnDropFail === true) {
							log(`Drops failed ${dropFailures} cycles in a row; running /rtp to a droppable spot.`);
							await doRtp();
							dropFailures = 0;
						} else {
							stopShop(`drops blocked here ${dropFailures} cycles in a row (move the bot or set autoRtpOnDropFail)`);
							break;
						}
					}
				}
			}

			if (maxEmpty > 0 && emptyPurchases >= maxEmpty) {
				stopShop('no bones received (out of money?)');
				break;
			}
			if (result.bought <= 0 && maxEmpty === 0) {
				// Keep polling the shop while waiting for the player to add funds.
				log('No bones bought yet; waiting 10s for funds.');
				await sleep(10000);
			}
			if (maxCycles > 0 && cycles >= maxCycles) {
				log(`Reached maxCycles (${maxCycles}).`);
				stopShop('max cycles');
				break;
			}
		} catch (error) {
			cycleActive = false;
			log('Shop cycle failed:', error.message);
			await sleep(1500);
		}
	}

	shopRunning = false;
	log('Shop loop stopped.');
	if (ONCE) shutdown(0);
}

function stopShop(reason) {
	if (!shopRunning) return;
	log('Stopping shop:', reason);
	shopRunning = false;
}

async function shopCycle() {
	const delays = speedDelays();

	// Start from a clean slate: the 36-stack offer needs all 36 inventory slots free.
	if (bot.currentWindow) await closeWindow();
	await sleep(delays.clickDelay);
	const cleared = await clearInventory();
	if (cleared > 0) log(`Cleared ${cleared} inventory stacks before buying.`);
	await sleep(400);

	chat('/shop');
	let window = await waitForTitle((title) => title.includes('menu'), 8000);
	if (!window) throw new Error('shop menu did not open');

	await sleep(delays.clickDelay);
	window = await clickAndWait(20, (title) => title.includes('mob drop'), delays);
	if (!window) throw new Error('mob drops did not open');

	await sleep(delays.clickDelay);
	window = await clickAndWait(10, (title) => title.includes('buying bone'), delays);
	if (!window) throw new Error('bone screen did not open');

	await sleep(delays.clickDelay);
	window = await clickAndWait(25, (title) => title.includes('stacks'), delays);
	if (!window) throw new Error('buy stacks screen did not open');

	await sleep(delays.clickDelay);
	const before = countBones();
	lastPurchase = { at: 0, count: 0 };
	clickSlot(26);
	// If the click is dropped by the server, retry until the purchase is confirmed.
	let clickedAt = Date.now();
	const purchaseDeadline = Date.now() + Math.max(delays.purchaseTimeout + 3000, 7000);
	while (Date.now() < purchaseDeadline && !lastPurchase.at) {
		await sleep(100);
		if (!lastPurchase.at && Date.now() - clickedAt >= 3000) {
			clickSlot(26);
			clickedAt = Date.now();
		}
	}
	const after = await waitForBones(before + 36 * 64, 2000);
	const bought = lastPurchase.count || Math.max(0, after - before);

	if (lastPurchase.at) log(`Purchase confirmed: ${lastPurchase.count} bones.`);
	else log('Purchase not confirmed (out of money or click dropped).');
	if (bought > 0 && bought < 36 * 64) log(`Partial purchase: ${bought} bones.`);

	await closeWindow();
	await sleep(150);
	let dropped = await dropAllBones();
	// Spawn protection (and some regions) silently reject ground drops: fall back to /trash.
	const remaining = countBones();
	if (remaining > 0 && config.trashBonesOnFail !== false) {
		log(`${remaining} bones could not be dropped here; trashing them.`);
		await trashInventory();
		dropped = 0;
	} else if (remaining > 0) {
		log(`${remaining} bones still in inventory; drop was refused.`);
	}
	log(`Cycle done: ${bought} bones bought, ${dropped} stacks dropped.`);
	stats.cycles += 1;
	stats.bonesBought += Math.max(0, bought);
	stats.stacksDropped += Math.max(0, dropped);
	stats.lastCycleAt = Date.now();
	if (bought > 0) lastProgressAt = Date.now();
	await sleep(delays.loopDelay + 100);

	return { bought, dropped };
}

function waitForTitle(predicate, timeoutMs) {
	return new Promise((resolve) => {
		const startedAt = Date.now();
		const check = () => {
			const window = bot && bot.currentWindow;
			if (window && predicate(windowTitle(window))) return resolve(window);
			if (Date.now() - startedAt >= timeoutMs) return resolve(null);
			setTimeout(check, 50);
		};
		check();
	});
}

async function clickAndWait(slot, predicate, delays) {
	const startedAt = Date.now();
	let lastClickAt = 0;

	while (Date.now() - startedAt < delays.stepTimeout) {
		const window = bot && bot.currentWindow;
		if (window && predicate(windowTitle(window))) return window;

		if (window && Date.now() - lastClickAt >= delays.retry) {
			clickSlot(slot);
			lastClickAt = Date.now();
		}
		await sleep(50);
	}

	const window = bot && bot.currentWindow;
	return window && predicate(windowTitle(window)) ? window : null;
}

function clickSlot(slot, button = 0, mode = 0) {
	if (!bot || !bot.currentWindow) {
		log('clickSlot: no window open');
		return;
	}
	try {
		bot.clickWindow(slot, button, mode);
	} catch (error) {
		log('clickWindow failed:', error.message);
	}
}

async function closeWindow() {
	if (!bot || !bot.currentWindow) return;
	try {
		bot.closeWindow(bot.currentWindow);
	} catch (error) {
		log('closeWindow failed:', error.message);
	}
	// Wait for the client to drop the window reference.
	const startedAt = Date.now();
	while (bot.currentWindow && Date.now() - startedAt < 2000) await sleep(50);
}

function countBones() {
	if (!bot) return 0;
	return bot.inventory
		.items()
		.filter((item) => item.name === 'bone')
		.reduce((sum, item) => sum + item.count, 0);
}

async function waitForBones(target, timeoutMs) {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (countBones() >= target) return countBones();
		await sleep(50);
	}
	return countBones();
}

function countInventorySlots() {
	if (!bot) return 0;
	return bot.inventory.items().filter((item) => item.slot >= 9 && item.slot <= 44).length;
}

async function trashInventory() {
	if (!bot) return 0;
	if (bot.currentWindow) await closeWindow();
	const before = countInventorySlots();
	if (!before) return 0;

	chat('/trash');
	const window = await waitForTitle((title) => title.includes('disposal') || title.includes('trash'), 6000);
	if (!window) {
		log('Trash menu did not open.');
		return 0;
	}

	// In the Disposal GUI the player's inventory is window slots 36..71.
	const targets = [];
	window.slots.forEach((item, slot) => { if (slot >= 36 && item) targets.push(slot); });
	for (const slot of targets) {
		try { bot.clickWindow(slot, 0, 1); } catch (error) { log('Trash click failed:', error.message); }
		await sleep(80);
	}
	await sleep(500);
	await closeWindow();
	await sleep(300);
	return Math.max(0, before - countInventorySlots());
}

// Drop leftover bones (the product), then delete everything else through /trash.
async function clearInventory() {
	if (!bot) return 0;
	if (bot.currentWindow) await closeWindow();
	const items = bot.inventory.items().filter((item) => item.slot >= 9 && item.slot <= 44);
	if (!items.length) return 0;

	const hadBones = items.some((item) => item.name === 'bone');
	if (hadBones && !config.trashBones) {
		await dropAllBones();
		await sleep(300);
	}
	const left = countInventorySlots();
	if (left > 0) await trashInventory();
	return Math.max(0, items.length - countInventorySlots());
}

async function dropAllBones() {
	if (!bot) return 0;
	if (bot.currentWindow) await closeWindow();

	let dropped = 0;

	// Each click must be awaited: mineflayer waits for the server to acknowledge
	// the slot update. Firing all 36 clicks at once makes the server reject the
	// ones that still reference stale slots (and made the bot trash the bones).
	for (let pass = 0; pass < 3; pass++) {
		const bones = bot.inventory.items().filter((item) => item.name === 'bone');
		if (!bones.length) break;

		for (const item of bones) {
			const current = bot.inventory.items().find((i) => i.slot === item.slot);
			if (!current || current.name !== 'bone') continue;
			try {
				// mode 4 + button 1 = throw the whole stack (window 0 = inventory).
				await bot.clickWindow(item.slot, 1, 4);
				dropped += 1;
				await sleep(35);
			} catch (error) {
				log('Drop failed:', error.message);
			}
		}
		// Give the server a moment to apply the last update before recounting.
		await sleep(250);
	}

	const left = countBones();
	if (left > 0) log(`Drop check: ${left} bones still in inventory.`);
	return dropped;
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// console control (commands typed in the live viewer)
// ---------------------------------------------------------------------------

const COMMAND_FILE = process.env.BONEBOT_COMMAND_FILE === 'off'
	? ''
	: path.join(DATA_DIR, 'commands.txt');
const COMMAND_TMP = path.join(DATA_DIR, 'commands.processing');

// /tpaccept opens a "confirm request" GUI on BananaSMP; click its Accept button.
let tpaConfirming = false;
async function confirmTpaWindow() {
	if (tpaConfirming) return false;
	tpaConfirming = true;
	try {
		const window = await waitForTitle((title) => /confirm|request/i.test(title), 6000);
		if (!window) return false;
		const items = window.slots
			.map((item, slot) => (item ? `${slot}:${item.name}x${item.count}` : null))
			.filter(Boolean);
		log(`TPA confirm menu: ${items.join(' ')}`);

		const preferred = ['lime_wool', 'green_wool', 'emerald_block', 'emerald', 'lime_dye', 'green_dye', 'slime_ball'];
		let slot = window.slots.findIndex((item) => item && preferred.includes(item.name));
		if (slot < 0) {
			slot = window.slots.findIndex((item) => {
				if (!item) return false;
				const name = textOf(item.customName || item.displayName || item.name || '');
				return /accept|confirm|^yes$|allow/i.test(name);
			});
		}
		if (slot < 0) {
			log('No Accept button found in the TPA confirm menu; telling you the slot list above.');
			return false;
		}
		clickSlot(slot);
		await sleep(1000);
		if (bot && bot.currentWindow) await closeWindow();
		log('TPA confirmed.');
		return true;
	} catch (error) {
		log('TPA confirm failed:', error.message);
		return false;
	} finally {
		tpaConfirming = false;
	}
}

// ---------------------------------------------------------------------------
// navigation (mineflayer-pathfinder)
// ---------------------------------------------------------------------------

function currentPosition() {
	if (!bot || !bot.entity || !bot.entity.position) return null;
	const pos = bot.entity.position;
	return { x: pos.x, y: pos.y, z: pos.z };
}

function describePosition() {
	const pos = currentPosition();
	if (!pos) return 'position unknown';
	const dimension = (bot && bot.game && bot.game.dimension) || '?';
	return `${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}, ${pos.z.toFixed(1)} (${dimension})`;
}

function configureMovements() {
	if (!navLib || !bot || !bot.pathfinder) return null;
	const movements = new navLib.Movements(bot);
	movements.canDig = config.navCanDig === true;
	movements.allowParkour = config.navAllowParkour === true;
	movements.allow1by1towers = false;
	movements.canOpenDoors = true;
	// Placing blocks is opt-in; keep the world untouched by default.
	movements.scafoldingBlocks = [];
	try {
		bot.pathfinder.setMovements(movements);
	} catch (error) {
		log('Pathfinder setup failed:', error.message);
		return null;
	}
	return movements;
}

function cancelShopForNavigation() {
	if (shopRunning) {
		stopShop('navigation');
		log('Shop paused so the bot can move.');
	}
}

function startNavigation(label, goal, kind, followName) {
	if (!navLib || !bot || !bot.pathfinder) {
		log('Navigation is not available (mineflayer-pathfinder is missing).');
		return;
	}
	if (!arrived) {
		log('Not on lifesteal yet; wait until the bot arrives before moving.');
		return;
	}
	if (!currentPosition()) {
		log('Position unknown; cannot navigate yet.');
		return;
	}

	cancelShopForNavigation();
	try {
		configureMovements();
	} catch { /* ignore */ }

	bot.physicsEnabled = true;
	nav.active = true;
	nav.label = label;
	nav.kind = kind || 'point';
	nav.startedAt = Date.now();
	nav.follow = followName || '';
	lastProgressAt = Date.now();

	try {
		bot.pathfinder.setGoal(goal);
		log(`Navigating to ${label} from ${describePosition()}.`);
	} catch (error) {
		nav.active = false;
		nav.follow = '';
		bot.physicsEnabled = false;
		log('Navigation failed:', error.message);
	}
}

function stopNavigation(reason) {
	const wasActive = nav.active;
	nav.active = false;
	nav.follow = '';
	if (bot) {
		try { if (bot.pathfinder) bot.pathfinder.setGoal(null); } catch { /* ignore */ }
		try { bot.clearControlStates(); } catch { /* ignore */ }
		try { bot.physicsEnabled = false; } catch { /* ignore */ }
	}
	if (wasActive && reason) log('Navigation stopped:', reason);
}

function parseCoordinate(token, base) {
	const text = String(token == null ? '' : token).trim();
	if (text.startsWith('~')) {
		const offset = text === '~' ? 0 : Number(text.slice(1));
		return Number.isFinite(offset) ? base + offset : NaN;
	}
	const value = Number(text);
	return Number.isFinite(value) ? value : NaN;
}

function handleNavigationCommand(raw) {
	const trimmed = String(raw || '').trim();
	if (!trimmed) return false;
	const parts = trimmed.split(/\s+/);
	const command = parts[0].toLowerCase();

	if (command === '!pos' || command === '!where' || command === '!location') {
		log('Position:', describePosition(), nav.active ? `(moving to ${nav.label})` : '');
		return true;
	}

	if (command === '!stopmove' || command === '!stopwalk' || command === '!navstop' || command === '!cancelnav') {
		if (nav.active) stopNavigation('requested');
		else log('Not moving.');
		return true;
	}

	if (command === '!follow') {
		const name = trimmed.slice(parts[0].length).trim();
		if (!name || /^(stop|off|none)$/i.test(name)) {
			stopNavigation('follow stopped');
			if (!nav.active && name) log('No longer following anyone.');
			return true;
		}
		if (!navLib) { log('Navigation is not available.'); return true; }
		const player = bot && bot.players ? bot.players[name] : null;
		const entity = player && player.entity;
		if (!entity) { log(`I can't see ${name} nearby.`); return true; }
		startNavigation(`player ${name}`, new navLib.goals.GoalFollow(entity, 3), 'follow', name);
		return true;
	}

	if (command === '!goto' || command === '!go' || command === '!walkto') {
		const args = parts.slice(1);
		const pos = currentPosition();
		if (!pos) { log('Position unknown; cannot navigate yet.'); return true; }

		if (args.length === 2) {
			const x = parseCoordinate(args[0], pos.x);
			const z = parseCoordinate(args[1], pos.z);
			if (!Number.isFinite(x) || !Number.isFinite(z)) {
				log('Usage: !goto <x> <z> or !goto <x> <y> <z> (use ~ for relative).');
				return true;
			}
			startNavigation(`${Math.round(x)}, ${Math.round(z)}`, new navLib.goals.GoalXZ(Math.floor(x), Math.floor(z)), 'goto');
			return true;
		}

		if (args.length >= 3) {
			const x = parseCoordinate(args[0], pos.x);
			const y = parseCoordinate(args[1], pos.y);
			const z = parseCoordinate(args[2], pos.z);
			if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
				log('Usage: !goto <x> <z> or !goto <x> <y> <z> (use ~ for relative).');
				return true;
			}
			startNavigation(
				`${Math.round(x)}, ${Math.round(y)}, ${Math.round(z)}`,
				new navLib.goals.GoalBlock(Math.floor(x), Math.floor(y), Math.floor(z)),
				'goto',
			);
			return true;
		}

		log('Usage: !goto <x> <z> or !goto <x> <y> <z> (use ~ for relative, e.g. !goto ~20 ~ ~-10).');
		return true;
	}

	if (command === '!move' || command === '!walk') {
		const direction = String(parts[1] || '').toLowerCase();
		const requested = parts[2] == null ? 16 : Number(parts[2]);
		const amount = Number.isFinite(requested) && requested > 0 ? Math.min(Math.round(requested), 512) : 16;
		const pos = currentPosition();
		if (!pos) { log('Position unknown; cannot navigate yet.'); return true; }

		const directions = {
			north: [0, -1], n: [0, -1],
			south: [0, 1], s: [0, 1],
			east: [1, 0], e: [1, 0],
			west: [-1, 0], w: [-1, 0],
		};

		if (directions[direction]) {
			const [dx, dz] = directions[direction];
			const x = Math.round(pos.x + dx * amount);
			const z = Math.round(pos.z + dz * amount);
			startNavigation(`${direction} ${amount} → ${x}, ${z}`, new navLib.goals.GoalXZ(x, z), 'move');
			return true;
		}

		if (direction === 'up' || direction === 'down') {
			const y = Math.round(pos.y + (direction === 'up' ? amount : -amount));
			startNavigation(
				`${direction} ${amount} → y ${y}`,
				new navLib.goals.GoalBlock(Math.floor(pos.x), y, Math.floor(pos.z)),
				'move',
			);
			return true;
		}

		log('Usage: !move <north|south|east|west|up|down> [blocks]');
		return true;
	}

	return false;
}

function handleLocalCommand(raw) {
	const cmd = raw.trim().toLowerCase();
	if (handleNavigationCommand(raw)) return;
	if (cmd === '!accept' || cmd === '!tpaccept' || cmd.startsWith('!accept ')) {
		if (!pendingTpa) { log('No pending TPA request.'); return; }
		if (Date.now() - pendingTpa.at > 120000) { log('Pending TPA expired.'); pendingTpa = null; return; }
		// BananaSMP needs the name when several requests are queued.
		let command = pendingTpa.command || config.tpaAcceptCommand || '/tpaccept';
		if (cmd.startsWith('!accept ')) command = raw.trim().slice('!accept '.length);
		if (config.tpaAcceptWithName !== false && !/\s/.test(command)) command += ` ${pendingTpa.name}`;
		log(`Accepting TPA from ${pendingTpa.name}: ${command}`);
		chat(command);
		pendingTpa = null;
		setTimeout(() => confirmTpaWindow().catch((error) => log('TPA confirm failed:', error.message)), 700);
		return;
	}
	if (cmd === '!deny') {
		log(pendingTpa ? `Denied TPA from ${pendingTpa.name}.` : 'No pending TPA request.');
		pendingTpa = null;
		return;
	}
	if (cmd === '!trash') {
		trashInventory().then((n) => log(`Trash cleared ${n} inventory stacks.`)).catch((e) => log('Trash failed:', e.message));
		return;
	}
	if (cmd === '!bal' || cmd === '!balance') { chat('/bal'); return; }
	if (cmd === '!stop') { stopShop('console'); log('Shop stopped.'); return; }
	if (cmd === '!start') {
		if (!arrived) { log('Not on lifesteal yet.'); return; }
		if (nav.active) stopNavigation('shop started');
		setTimeout(startShop, 300);
		log('Shop started.');
		return;
	}
	if (cmd === '!rtp') { doRtp().catch((e) => log('rtp failed:', e.message)); return; }
	if (cmd === '!disconnect' || cmd === '!quit') {
		paused = true;
		stopShop('disconnect');
		if (nav.active) stopNavigation('disconnect');
		log('Disconnecting. Use !connect to come back.');
		try { if (bot) bot.quit(); } catch { /* ignore */ }
		return;
	}
	if (cmd === '!connect') {
		paused = false;
		if (connecting || (bot && bot.player)) { log('Already connected or connecting.'); return; }
		log('Connecting…');
		connect();
		return;
	}
	if (cmd === '!help') {
		log('Console: !accept, !deny, !trash, !bal, !stop, !start, !rtp, !disconnect, !connect.');
		log('Move: !goto <x> <z> | !goto <x> <y> <z> | !move <north|south|east|west|up|down> [blocks] | !follow <player> | !stopmove | !pos.');
		log('Anything else is sent as chat.');
		return;
	}
	log('Unknown console command:', raw);
}

function runConsoleCommand(raw) {
	const cmd = String(raw || '').trim();
	if (!cmd) return;
	log('Console ▶', cmd);
	if (cmd.startsWith('!')) {
		handleLocalCommand(cmd);
	} else {
		chat(cmd);
		if (/^\/tpa?accept\b/i.test(cmd)) {
			setTimeout(() => confirmTpaWindow().catch((error) => log('TPA confirm failed:', error.message)), 700);
		}
	}
}

function pollConsole() {
	if (!COMMAND_FILE) return;
	if (!fs.existsSync(COMMAND_FILE)) return;
	try { fs.renameSync(COMMAND_FILE, COMMAND_TMP); } catch { return; }
	let data = '';
	try { data = fs.readFileSync(COMMAND_TMP, 'utf8'); } catch { /* ignore */ }
	try { fs.unlinkSync(COMMAND_TMP); } catch { /* ignore */ }
	for (const line of data.split(/\r?\n/)) {
		if (!line.trim()) continue;
		runConsoleCommand(line);
	}
}

setInterval(pollConsole, 500);

// Mobile app bridge: let the Capacitor wrapper feed console commands in.
if (typeof global.__BONEBOT_REGISTER_COMMAND__ === 'function') {
	try { global.__BONEBOT_REGISTER_COMMAND__(runConsoleCommand); } catch { /* ignore */ }
}
if (typeof global.__BONEBOT_REGISTER_STATE__ === 'function') {
	try {
		global.__BONEBOT_REGISTER_STATE__(() => ({
			connected: !!(bot && bot.player),
			arrived,
			shopRunning,
			shopEnabled: !!config.shopEnabled,
			logChat: !!config.logChat,
			autoEat: config.autoEat !== false,
			autoRtpOnStall: config.autoRtpOnStall !== false,
			autoRtpOnDeath: config.autoRtpOnDeath !== false,
			navCanDig: config.navCanDig === true,
			navAllowParkour: config.navAllowParkour === true,
			paused,
			username: config.username,
			bones: (() => { try { return countBones(); } catch { return 0; } })(),
			pendingTpa: pendingTpa ? { name: pendingTpa.name, at: pendingTpa.at } : null,
			position: (() => {
				const pos = currentPosition();
				return pos ? { x: Math.round(pos.x * 10) / 10, y: Math.round(pos.y * 10) / 10, z: Math.round(pos.z * 10) / 10 } : null;
			})(),
			dimension: (bot && bot.game && bot.game.dimension) || '',
			nav: { active: nav.active, label: nav.label, kind: nav.kind, startedAt: nav.startedAt },
			stats: {
				startedAt: sessionStartedAt,
				uptimeMs: Date.now() - sessionStartedAt,
				cycles: stats.cycles,
				bonesBought: stats.bonesBought,
				stacksDropped: stats.stacksDropped,
				balance: stats.balance,
				startBalance: stats.startBalance,
				lastPurchaseAt: stats.lastPurchaseAt,
				lastCycleAt: stats.lastCycleAt,
				lastError: stats.lastError,
				reconnects: stats.reconnects,
				stallRecoveries,
				food: bot && bot.food != null ? bot.food : null,
			},
		}));
	} catch { /* ignore */ }
}

// Mobile/desktop bridge: let the host apply edited settings without a restart.
if (typeof global.__BONEBOT_REGISTER_APPLY_CONFIG__ === 'function') {
	try { global.__BONEBOT_REGISTER_APPLY_CONFIG__(applyConfig); } catch { /* ignore */ }
}

function applyConfig(next) {
	if (!next || typeof next !== 'object') return { ok: false, error: 'Invalid config' };
	const reconnectKeys = ['host', 'port', 'version', 'auth', 'username', 'password', 'server'];
	const changed = [];
	for (const key of Object.keys(next)) {
		if (next[key] === undefined) continue;
		if (JSON.stringify(next[key]) !== JSON.stringify(config[key])) changed.push(key);
		config[key] = next[key];
	}
	config.username = String(config.username ?? '').trim();
	config.password = String(config.password ?? '');
	const reconnect = reconnectKeys.some((key) => changed.includes(key));
	log('Settings updated' + (changed.length ? ': ' + changed.join(', ') : '.'));
	if (!reconnect) return { ok: true, changed, reconnect: false };
	if (paused) {
		log('Account/server will be used after !connect.');
		return { ok: true, changed, reconnect: false, deferred: true };
	}
	log('Account/server changed; reconnecting now…');
	stopShop('settings');
	if (nav.active) stopNavigation('settings');
	try { if (bot) bot.quit(); } catch { /* ignore */ }
	return { ok: true, changed, reconnect: true };
}

function shutdown(code) {
	stopping = true;
	log('Stopping.');
	try { if (bot) bot.quit(); } catch { /* ignore */ }
	setTimeout(() => process.exit(code), 500);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

config.username = String(config.username ?? '').trim();
config.password = String(config.password ?? '').trim();

if (!config.username || config.username === 'CHANGE_ME') {
	console.error('Edit config.json first: set "username".');
	process.exit(1);
}
if (!/^[A-Za-z0-9_]{3,16}$/.test(config.username)) {
	console.error(`Username "${config.username}" is invalid (${config.username.length} characters).`);
	console.error('Use 3-16 characters, only A-Z, a-z, 0-9 and _ (no spaces).');
	process.exit(1);
}
if (!config.password || config.password === 'CHANGE_ME') {
	console.error('Edit config.json first: set "password" (used for /register and /login).');
	process.exit(1);
}

connect();
