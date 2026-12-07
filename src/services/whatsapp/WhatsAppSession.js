const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage, getContentType, generateWAMessageFromContent, proto } = require('@whiskeysockets/baileys');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode');
const { randomBytes } = require('crypto');

const BaileysStore = require('./BaileysStore');
const MessageFormatter = require('./MessageFormatter');
const wsManager = require('../websocket/WebSocketManager');

/**
 * Redact a webhook URL for the unauthenticated webhook.delivery WebSocket event:
 * keep origin + pathname only (drops userinfo, query string and hash).
 */
function redactWebhookUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        return u.origin + u.pathname;
    } catch {
        return '[invalid url]';
    }
}

/**
 * Read at most `maxChars` characters of a response body, giving up after
 * `timeoutMs`. Always cancels the stream afterwards. Never throws.
 */
async function readCappedBody(response, maxChars = 300, timeoutMs = 5000) {
    let reader;
    try {
        if (!response.body) return '';
        reader = response.body.getReader();
    } catch {
        return '';
    }

    const decoder = new TextDecoder();
    let text = '';
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });

    try {
        while (text.length < maxChars) {
            const readPromise = reader.read();
            readPromise.catch(() => {});
            const result = await Promise.race([readPromise, timeout]);
            if (!result || result.done) break;
            text += decoder.decode(result.value, { stream: true });
        }
    } catch {
        // ignore stream errors; return what we have
    } finally {
        clearTimeout(timer);
        try { reader.cancel().catch(() => {}); } catch { /* ignore */ }
    }

    return text.slice(0, maxChars);
}

/**
 * WhatsApp Web version, fetched once per process and shared by all sessions.
 * fetchLatestBaileysVersion() never throws: on failure it resolves to the
 * version bundled with Baileys. Self-heals: a failed fetch is used for that
 * connect only and retried on the next one, and invalidateWaVersion() forces a
 * refetch (called when WhatsApp rejects the client version).
 */
let waVersionPromise = null;
function getWaVersion() {
    if (!waVersionPromise) {
        waVersionPromise = fetchLatestBaileysVersion().then((result) => {
            console.log(`ℹ️ WhatsApp Web version ${result.version.join('.')} (latest=${result.isLatest}${result.error ? ', fetch failed, using bundled' : ''})`);
            if (result.error) waVersionPromise = null;
            return result;
        });
    }
    return waVersionPromise;
}
function invalidateWaVersion() {
    waVersionPromise = null;
}

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;
// A connection must stay open this long before the backoff resets
const STABLE_CONNECTION_MS = 60_000;
// WhatsApp rejected the client version ("Method Not Allowed")
const STATUS_VERSION_REJECTED = 405;

/** Exponential backoff with ±20% jitter, capped at RETRY_MAX_MS. */
function retryDelayMs(attempt) {
    const base = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
    return Math.min(Math.round(base * (0.8 + Math.random() * 0.4)), RETRY_MAX_MS);
}

/**
 * WhatsApp Session Class
 * Mengelola satu sesi WhatsApp
 */
class WhatsAppSession {
    constructor(sessionId, options = {}) {
        this.sessionId = sessionId;
        this.socket = null;
        this.qrCode = null;
        this.connectionStatus = 'disconnected';
        this.authFolder = path.join(process.cwd(), 'sessions', sessionId);
        this.storeFile = path.join(this.authFolder, 'store.json');
        this.configFile = path.join(this.authFolder, 'config.json');
        this.mediaFolder = path.join(process.cwd(), 'public', 'media', sessionId);
        this.phoneNumber = null;
        this.name = null;
        this.store = null;
        this.storeInterval = null;
        
        // Custom metadata and webhook
        this.metadata = options.metadata || {};
        this.webhooks = options.webhooks || []; // Array of { url, events? }
        
        // Tracks ack status of relayed button messages (diagnostics)
        this._buttonAcks = new Map();

        // Reconnect state
        this._connecting = false;     // a connect() is in flight
        this._retryTimer = null;      // pending backoff retry
        this._retryAttempt = 0;       // consecutive failures since the last stable connection
        this._nextRetryAt = null;     // epoch ms of the pending retry
        this._stableTimer = null;     // resets the backoff once a connection has held
        this._authState = null;       // Baileys auth state of the current socket
        this._lastDisconnect = null;  // { statusCode, message, reason, location, at }
        this._webhookStatus = null;   // last connection status sent to webhooks
        this._stopped = false;        // logged out / deleted: never auto-reconnect
        this.lastConnectedAt = null;  // ISO string, persisted in config.json

        // Load config if exists
        this._loadConfig();
    }
    
    /**
     * Load session config from file
     */
    _loadConfig() {
        try {
            if (fs.existsSync(this.configFile)) {
                const config = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
                this.metadata = config.metadata || this.metadata;
                this.webhooks = config.webhooks || this.webhooks;
                this.lastConnectedAt = config.lastConnectedAt || null;
            }
        } catch (e) {
            console.log(`⚠️ [${this.sessionId}] Could not load config:`, e.message);
        }
    }
    
    /**
     * Save session config to file
     */
    _saveConfig() {
        try {
            if (!fs.existsSync(this.authFolder)) {
                fs.mkdirSync(this.authFolder, { recursive: true });
            }
            fs.writeFileSync(this.configFile, JSON.stringify({
                metadata: this.metadata,
                webhooks: this.webhooks,
                lastConnectedAt: this.lastConnectedAt
            }, null, 2));
        } catch (e) {
            console.log(`⚠️ [${this.sessionId}] Could not save config:`, e.message);
        }
    }
    
    /**
     * Update session config
     */
    updateConfig(options = {}) {
        if (options.metadata !== undefined) {
            this.metadata = { ...this.metadata, ...options.metadata };
        }
        if (options.webhooks !== undefined) {
            this.webhooks = options.webhooks;
        }
        this._saveConfig();
        return this.getInfo();
    }
    
    /**
     * Add a webhook URL
     */
    addWebhook(url, events = ['all']) {
        // Check if already exists
        const exists = this.webhooks.find(w => w.url === url);
        if (exists) {
            exists.events = events;
        } else {
            this.webhooks.push({ url, events });
        }
        this._saveConfig();
        return this.getInfo();
    }
    
    /**
     * Remove a webhook URL
     */
    removeWebhook(url) {
        this.webhooks = this.webhooks.filter(w => w.url !== url);
        this._saveConfig();
        return this.getInfo();
    }
    
    /**
     * Send webhook notification to all configured webhook URLs
     */
    async _sendWebhook(event, data) {
        if (!this.webhooks || this.webhooks.length === 0) return;
        
        const payload = {
            event,
            sessionId: this.sessionId,
            metadata: this.metadata,
            data,
            timestamp: new Date().toISOString()
        };
        
        // Send to all webhooks in parallel
        const promises = this.webhooks.map(async (webhook) => {
            // Check if event should be sent to this webhook
            const events = webhook.events || ['all'];
            if (!events.includes('all') && !events.includes(event)) {
                return;
            }
            
            const attemptedAt = new Date().toISOString();
            const startedAt = Date.now();
            const safeUrl = redactWebhookUrl(webhook.url);
            try {
                const response = await fetch(webhook.url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Webhook-Source': 'chatery-whatsapp-api',
                        'X-Session-Id': this.sessionId,
                        'X-Webhook-Event': event
                    },
                    body: JSON.stringify(payload)
                });
                
                // Measured until headers arrived, before touching the body
                const durationMs = Date.now() - startedAt;

                let errorText = null;
                if (response.ok) {
                    // Release the connection without reading the body
                    response.body?.cancel().catch(() => {});
                } else {
                    console.log(`⚠️ [${this.sessionId}] Webhook to ${webhook.url} failed: ${response.status}`);
                    // Keep a short snippet for diagnostics (max 300 chars, 5s cap)
                    const snippet = await readCappedBody(response, 300, 5000);
                    errorText = snippet || response.statusText || null;
                }

                wsManager.emitWebhookDelivery(this.sessionId, {
                    url: safeUrl,
                    event,
                    ok: response.ok,
                    status: response.status,
                    durationMs,
                    error: errorText,
                    attemptedAt
                });
            } catch (error) {
                console.log(`⚠️ [${this.sessionId}] Webhook to ${webhook.url} error:`, error.message);

                wsManager.emitWebhookDelivery(this.sessionId, {
                    url: safeUrl,
                    event,
                    ok: false,
                    status: null,
                    durationMs: Date.now() - startedAt,
                    error: error.cause?.code ? `${error.message}: ${error.cause.code}` : error.message,
                    attemptedAt
                });
            }
        });
        
        // Wait for all webhooks to complete (non-blocking)
        Promise.all(promises).catch(() => {});
    }

    // ==================== CONNECTION ====================

    /**
     * Close the current socket after detaching every listener (ours and the
     * store's), so a replaced socket can never fire events or schedule another
     * reconnect. Not used from the socket's own 'close' handler: there the
     * listeners stay so events Baileys flushes after the close still land.
     */
    _teardownSocket() {
        this._clearStableTimer();
        const sock = this.socket;
        this.socket = null;
        if (sock) {
            try { sock.ev.removeAllListeners(); } catch (e) { /* ignore */ }
            try { sock.end(undefined); } catch (e) { /* ignore */ }
        }
    }

    /**
     * Create the in-memory store once per session (loaded from disk) and start
     * its periodic save. Reused across reconnects: each new socket re-binds it.
     */
    _ensureStore() {
        if (!this.store) {
            this.store = new BaileysStore(this.sessionId);
            if (fs.existsSync(this.storeFile)) {
                try {
                    this.store.readFromFile(this.storeFile);
                    console.log(`📂 [${this.sessionId}] Store data loaded from file`);
                } catch (e) {
                    console.log(`⚠️ [${this.sessionId}] Could not load store file:`, e.message);
                }
            }
        }

        if (!this.storeInterval) {
            // Save store periodically (every 30 seconds) and cleanup old media
            this.storeInterval = setInterval(() => {
                try {
                    // Cleanup old media files before saving (keep only last 100 per chat)
                    this.store.cleanupOldMedia(100);
                    this.store.writeToFile(this.storeFile);
                } catch (e) {
                    // Silent fail
                }
            }, 30_000);
        }
    }

    /** Stop the periodic save and drop the in-memory store (logout). */
    _disposeStore({ clear = false } = {}) {
        if (this.storeInterval) {
            clearInterval(this.storeInterval);
            this.storeInterval = null;
        }
        if (this.store && clear) {
            this.store.clear();
        }
        this.store = null;
    }

    _clearStableTimer() {
        if (this._stableTimer) {
            clearTimeout(this._stableTimer);
            this._stableTimer = null;
        }
    }

    _clearRetryTimer() {
        if (this._retryTimer) {
            clearTimeout(this._retryTimer);
            this._retryTimer = null;
        }
        this._nextRetryAt = null;
    }

    /**
     * Schedule the next connect() with backoff. Returns the delay in ms,
     * or null when no retry is scheduled (session stopped).
     */
    _scheduleReconnect({ countAsFailure = true } = {}) {
        this._clearRetryTimer();
        if (this._stopped) return null;

        let delay;
        if (countAsFailure) {
            this._retryAttempt++;
            delay = retryDelayMs(this._retryAttempt);
        } else {
            // e.g. restartRequired right after pairing: reconnect promptly
            delay = 1_000;
        }

        this._nextRetryAt = Date.now() + delay;
        this._retryTimer = setTimeout(() => {
            this._retryTimer = null;
            this._nextRetryAt = null;
            this.connect();
        }, delay);
        return delay;
    }

    /**
     * Connect (or reconnect) this session.
     * @param {Object} [opts]
     * @param {boolean} [opts.manual] user-triggered: cancel any pending retry,
     *   reset the backoff and connect immediately.
     */
    async connect({ manual = false } = {}) {
        if (manual) {
            this._clearRetryTimer();
            this._retryAttempt = 0;
            this._stopped = false;
        }

        if (this._connecting) {
            return { success: true, message: 'Already connecting' };
        }
        this._connecting = true;

        try {
            // Never keep more than one socket per session
            this._teardownSocket();

            // Pastikan folder auth ada
            if (!fs.existsSync(this.authFolder)) {
                fs.mkdirSync(this.authFolder, { recursive: true });
            }

            const { state, saveCreds } = await useMultiFileAuthState(this.authFolder);
            const { version } = await getWaVersion();

            // logout()/delete may have landed while we were waiting
            if (this._stopped) {
                return { success: false, message: 'Session stopped' };
            }

            // One in-memory store per session, reused across reconnects
            this._ensureStore();
            this._authState = state;

            this.socket = makeWASocket({
                version,
                auth: state,
                logger: pino({ level: 'silent' }),
                browser: ['Chatery API', 'Chrome', '1.0.0'],
                syncFullHistory: true
            });

            // Bind store to socket events
            this.store.bind(this.socket.ev);

            // Setup event listeners
            this._setupEventListeners(saveCreds);

            return { success: true, message: 'Initializing connection...' };
        } catch (error) {
            console.error(`[${this.sessionId}] Error connecting:`, error);
            this._teardownSocket();
            if (this._stopped) {
                return { success: false, message: error.message };
            }
            this.connectionStatus = 'error';
            const delay = this._scheduleReconnect();
            if (delay !== null) {
                console.log(`🔄 [${this.sessionId}] Retrying in ${Math.round(delay / 1000)}s (attempt ${this._retryAttempt})`);
            }
            return { success: false, message: error.message };
        } finally {
            this._connecting = false;
        }
    }

    _setupEventListeners(saveCreds) {
        const sock = this.socket;

        // Connection update
        sock.ev.on('connection.update', async (update) => {
            // Ignore late events from a socket that has been replaced
            if (sock !== this.socket) return;

            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                this.qrCode = await qrcode.toDataURL(qr);
                this.connectionStatus = 'qr_ready';
                console.log(`📱 [${this.sessionId}] QR Code generated! Scan dengan WhatsApp Anda.`);
                
                // Emit QR code to WebSocket
                wsManager.emitQRCode(this.sessionId, this.qrCode);
            }

            if (connection === 'close') {
                const error = lastDisconnect?.error;
                const statusCode = error?.output?.statusCode ?? null;
                const data = (error?.data && typeof error.data === 'object') ? error.data : {};
                const message = error?.message || 'Unknown';
                const loggedOut = statusCode === DisconnectReason.loggedOut;
                const restartRequired = statusCode === DisconnectReason.restartRequired;
                // QR codes expired on a session that was never paired: wait for
                // a manual Reconnect instead of generating QR codes forever.
                const qrExpired = statusCode === DisconnectReason.timedOut && !this._authState?.creds?.me;

                this._lastDisconnect = {
                    statusCode,
                    message,
                    reason: data.reason ?? null,
                    location: data.location ?? null,
                    at: new Date().toISOString()
                };
                this.connectionStatus = qrExpired ? 'qr_expired' : 'disconnected';
                this.qrCode = null;

                // Drop the reference so late connection.update events from this
                // socket are ignored. Its other listeners stay attached: Baileys
                // can still flush buffered messages after the close, and those
                // must reach the store and webhooks. Baileys is already ending
                // the socket, so no end() here.
                this.socket = null;
                this._clearStableTimer();

                if (statusCode === STATUS_VERSION_REJECTED) {
                    invalidateWaVersion();
                }

                let delay = null;
                if (loggedOut || qrExpired) {
                    this._stopped = true;
                    this._clearRetryTimer();
                } else {
                    delay = this._scheduleReconnect({ countAsFailure: !restartRequired });
                }

                console.log(
                    `❌ [${this.sessionId}] Connection closed: ${message} ` +
                    `(code=${statusCode}, reason=${data.reason ?? '-'}, location=${data.location ?? '-'})` +
                    (delay !== null ? ` — attempt ${this._retryAttempt}, retrying in ${Math.round(delay / 1000)}s` : '') +
                    (qrExpired ? ' — QR expired, waiting for manual reconnect' : '')
                );

                // Every attempt goes to the dashboard over WebSocket
                wsManager.emitConnectionStatus(this.sessionId, this.connectionStatus, {
                    reason: message,
                    statusCode,
                    shouldReconnect: delay !== null,
                    ...this._reconnectInfo()
                });

                if (loggedOut) {
                    console.log(`🚪 [${this.sessionId}] Logged out.`);
                    this._webhookStatus = 'logged_out';
                    // Same shape as before (status 'disconnected', shouldReconnect
                    // false) so existing webhook consumers keep working
                    this._sendWebhook('connection.update', {
                        status: 'disconnected',
                        reason: message,
                        statusCode,
                        shouldReconnect: false
                    });
                    wsManager.emitLoggedOut(this.sessionId);
                    // Stop the periodic save first: it would recreate the folder
                    this._disposeStore({ clear: true });
                    this.phoneNumber = null;
                    this.name = null;
                    this.deleteAuthFolder();
                } else if (this._webhookStatus !== 'disconnected') {
                    // Webhooks only on a status change, not on every failed retry
                    this._webhookStatus = 'disconnected';
                    this._sendWebhook('connection.update', {
                        status: 'disconnected',
                        reason: message,
                        statusCode,
                        shouldReconnect: delay !== null
                    });
                }
            } else if (connection === 'open') {
                console.log(`✅ [${this.sessionId}] WhatsApp Connected Successfully!`);
                this.connectionStatus = 'connected';
                this.qrCode = null;
                this._clearRetryTimer();
                // Reset the backoff only once the connection has held, so a
                // connection that opens and drops right away still backs off
                this._clearStableTimer();
                this._stableTimer = setTimeout(() => {
                    this._stableTimer = null;
                    this._retryAttempt = 0;
                }, STABLE_CONNECTION_MS);
                this.lastConnectedAt = new Date().toISOString();
                this._saveConfig();

                if (sock.user) {
                    this.phoneNumber = sock.user.id.split(':')[0];
                    this.name = sock.user.name || 'Unknown';
                    console.log(`👤 [${this.sessionId}] Connected as: ${this.name} (${this.phoneNumber})`);
                }

                // Emit connection status to WebSocket
                wsManager.emitConnectionStatus(this.sessionId, 'connected', {
                    phoneNumber: this.phoneNumber,
                    name: this.name,
                    ...this._reconnectInfo()
                });

                // Send webhook only when the status actually changed
                if (this._webhookStatus !== 'connected') {
                    this._webhookStatus = 'connected';
                    this._sendWebhook('connection.update', {
                        status: 'connected',
                        phoneNumber: this.phoneNumber,
                        name: this.name
                    });
                }
            } else if (connection === 'connecting') {
                console.log(`🔄 [${this.sessionId}] Connecting to WhatsApp...`);
                this.connectionStatus = 'connecting';
                
                // Emit connection status to WebSocket
                wsManager.emitConnectionStatus(this.sessionId, 'connecting', this._reconnectInfo());
            }
        });

        // Save credentials
        sock.ev.on('creds.update', saveCreds);

        // Messages upsert (new messages)
        sock.ev.on('messages.upsert', async (m) => {
            const message = m.messages[0];
            if (!message.key.fromMe && m.type === 'notify') {
                console.log(`📩 [${this.sessionId}] New message from:`, message.key.remoteJidAlt);
                // console.log(JSON.stringify(message, null, 2));
                
                // Auto-save media if present
                await this._autoSaveMedia(message);
                
                // Emit message to WebSocket
                const formattedMessage = MessageFormatter.formatMessage(message);
                wsManager.emitMessage(this.sessionId, formattedMessage);
                
                // Send webhook
                this._sendWebhook('message', formattedMessage);
            } else if (message.key.fromMe && m.type === 'notify') {
                // Message sent confirmation
                const formattedMessage = MessageFormatter.formatMessage(message);
                wsManager.emitMessageSent(this.sessionId, formattedMessage);
                
                // Send webhook
                this._sendWebhook('message.sent', formattedMessage);
            }
        });

        // Messages update (status: read, delivered, etc)
        sock.ev.on('messages.update', (updates) => {
            for (const u of updates) {
                const tracked = this._buttonAcks.get(u.key?.id);
                if (tracked) {
                    tracked.status = u.update?.status ?? tracked.status;
                    console.log(`[BTNACK] ${this.sessionId} id=${u.key.id} mode=${tracked.mode} status=${JSON.stringify(u.update)}`);
                }
            }
            wsManager.emitMessageStatus(this.sessionId, updates);
        });

        // Message reaction
        sock.ev.on('messages.reaction', (reactions) => {
            wsManager.emitToSession(this.sessionId, 'message.reaction', { reactions });
        });

        // Chats upsert
        sock.ev.on('chats.upsert', (chats) => {
            console.log(`💬 [${this.sessionId}] Chats updated: ${chats.length} chats`);
            wsManager.emitChatsUpsert(this.sessionId, chats);
        });

        // Chats update
        sock.ev.on('chats.update', (chats) => {
            wsManager.emitChatUpdate(this.sessionId, chats);
        });

        // Chats delete
        sock.ev.on('chats.delete', (chatIds) => {
            wsManager.emitChatDelete(this.sessionId, chatIds);
        });

        // Contacts upsert
        sock.ev.on('contacts.upsert', (contacts) => {
            console.log(`👥 [${this.sessionId}] Contacts updated: ${contacts.length} contacts`);
            wsManager.emitContactUpdate(this.sessionId, contacts);
        });

        // Contacts update
        sock.ev.on('contacts.update', (contacts) => {
            wsManager.emitContactUpdate(this.sessionId, contacts);
        });

        // Presence update (typing, online, etc)
        sock.ev.on('presence.update', (presence) => {
            wsManager.emitPresence(this.sessionId, presence);
        });

        // Group participants update
        sock.ev.on('group-participants.update', (update) => {
            wsManager.emitGroupParticipants(this.sessionId, update);
        });

        // Groups update
        sock.ev.on('groups.update', (updates) => {
            wsManager.emitGroupUpdate(this.sessionId, updates);
        });

        // Call events
        sock.ev.on('call', (calls) => {
            wsManager.emitCall(this.sessionId, calls);
        });

        // Labels (for business accounts)
        sock.ev.on('labels.edit', (label) => {
            wsManager.emitLabels(this.sessionId, { type: 'edit', label });
        });

        sock.ev.on('labels.association', (association) => {
            wsManager.emitLabels(this.sessionId, { type: 'association', association });
        });
    }

    getInfo() {
        return {
            sessionId: this.sessionId,
            status: this.connectionStatus,
            isConnected: this.connectionStatus === 'connected',
            phoneNumber: this.phoneNumber,
            name: this.name,
            qrCode: this.qrCode,
            storeStats: this.store ? this.store.getStats() : null,
            metadata: this.metadata,
            webhooks: this.webhooks,
            lastConnectedAt: this.lastConnectedAt,
            reconnect: this._reconnectInfo()
        };
    }

    /**
     * Retry state for the dashboard / WebSocket. nextRetryInMs is computed at
     * call time so clients don't depend on the server's clock.
     */
    _reconnectInfo() {
        return {
            attempt: this._retryAttempt,
            nextRetryAt: this._nextRetryAt ? new Date(this._nextRetryAt).toISOString() : null,
            nextRetryInMs: this._nextRetryAt ? Math.max(0, this._nextRetryAt - Date.now()) : null,
            lastDisconnect: this._lastDisconnect,
            lastConnectedAt: this.lastConnectedAt
        };
    }

    async logout() {
        try {
            // No more automatic reconnects for this session
            this._stopped = true;
            this._clearRetryTimer();

            // Stop the periodic save and clear the store (nothing is flushed:
            // the auth folder holding store.json is deleted below)
            this._disposeStore({ clear: true });

            // Delete media folder for this session
            this.deleteMediaFolder();

            if (this.socket) {
                try {
                    await this.socket.logout();
                } catch (e) {
                    // Socket not open (e.g. mid-reconnect): still clean up locally
                    console.log(`⚠️ [${this.sessionId}] Logout request failed: ${e.message}`);
                }
            }
            this._teardownSocket();
            this.deleteAuthFolder();
            this.connectionStatus = 'disconnected';
            this.qrCode = null;
            this.phoneNumber = null;
            this.name = null;
            return { success: true, message: 'Logged out successfully' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    deleteAuthFolder() {
        try {
            if (fs.existsSync(this.authFolder)) {
                fs.rmSync(this.authFolder, { recursive: true, force: true });
                console.log(`🗑️ [${this.sessionId}] Auth folder deleted`);
            }
        } catch (error) {
            console.error(`[${this.sessionId}] Error deleting auth folder:`, error);
        }
    }

    deleteMediaFolder() {
        try {
            if (fs.existsSync(this.mediaFolder)) {
                fs.rmSync(this.mediaFolder, { recursive: true, force: true });
                console.log(`🗑️ [${this.sessionId}] Media folder deleted`);
            }
        } catch (error) {
            console.error(`[${this.sessionId}] Error deleting media folder:`, error);
        }
    }

    getSocket() {
        return this.socket;
    }

    // ==================== HELPERS ====================

    formatPhoneNumber(phone) {
        let formatted = phone.replace(/\D/g, '');
        if (formatted.startsWith('0')) {
            formatted = '62' + formatted.slice(1);
        }
        if (!formatted.includes('@')) {
            formatted = formatted + '@s.whatsapp.net';
        }
        return formatted;
    }

    formatJid(id, isGroup = false) {
        if (id.includes('@')) return id;
        
        let formatted = id.replace(/\D/g, '');
        if (formatted.startsWith('0')) {
            formatted = '62' + formatted.slice(1);
        }
        
        return isGroup ? `${formatted}@g.us` : `${formatted}@s.whatsapp.net`;
    }

    formatChatId(chatId) {
        if (chatId.includes('@')) return chatId;
        
        let formatted = chatId.replace(/\D/g, '');
        if (formatted.startsWith('0')) {
            formatted = '62' + formatted.slice(1);
        }
        return `${formatted}@s.whatsapp.net`;
    }

    isGroupId(chatId) {
        return chatId.includes('@g.us');
    }

    // ==================== SEND MESSAGES ====================

    /**
     * Send presence update (typing indicator)
     * @param {string} chatId - Chat ID
     * @param {string} presence - 'composing' | 'recording' | 'paused'
     */
    async sendPresenceUpdate(chatId, presence = 'composing') {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            await this.socket.sendPresenceUpdate(presence, jid);
            
            return { success: true, message: `Presence '${presence}' sent` };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Helper: Send typing indicator and wait
     * @param {string} jid - Formatted JID
     * @param {number} typingTime - Time in milliseconds to show typing
     */
    async _simulateTyping(jid, typingTime = 0) {
        if (typingTime > 0) {
            await this.socket.sendPresenceUpdate('composing', jid);
            await new Promise(resolve => setTimeout(resolve, typingTime));
            await this.socket.sendPresenceUpdate('paused', jid);
        }
    }

    async sendTextMessage(chatId, message, typingTime = 0) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            
            // Simulate typing if typingTime > 0
            await this._simulateTyping(jid, typingTime);
            
            const result = await this.socket.sendMessage(jid, { text: message });
            
            return { 
                success: true, 
                message: 'Message sent successfully',
                data: {
                    messageId: result.key.id,
                    chatId: jid,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async sendImage(chatId, imageUrl, caption = '', typingTime = 0) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            
            // Simulate typing if typingTime > 0
            await this._simulateTyping(jid, typingTime);
            
            const result = await this.socket.sendMessage(jid, {
                image: { url: imageUrl },
                caption: caption
            });

            return {
                success: true,
                message: 'Image sent successfully',
                data: {
                    messageId: result.key.id,
                    chatId: jid,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async sendDocument(chatId, documentUrl, filename, mimetype = 'application/pdf', typingTime = 0) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            
            // Simulate typing if typingTime > 0
            await this._simulateTyping(jid, typingTime);
            
            const result = await this.socket.sendMessage(jid, {
                document: { url: documentUrl },
                fileName: filename,
                mimetype: mimetype
            });

            return {
                success: true,
                message: 'Document sent successfully',
                data: {
                    messageId: result.key.id,
                    chatId: jid,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async sendLocation(chatId, latitude, longitude, name = '', typingTime = 0) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            
            // Simulate typing if typingTime > 0
            await this._simulateTyping(jid, typingTime);
            
            const result = await this.socket.sendMessage(jid, {
                location: {
                    degreesLatitude: latitude,
                    degreesLongitude: longitude,
                    name: name
                }
            });

            return {
                success: true,
                message: 'Location sent successfully',
                data: {
                    messageId: result.key.id,
                    chatId: jid,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async sendContact(chatId, contactName, contactPhone, typingTime = 0) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            
            // Simulate typing if typingTime > 0
            await this._simulateTyping(jid, typingTime);
            
            const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${contactName}\nTEL;type=CELL;type=VOICE;waid=${contactPhone}:+${contactPhone}\nEND:VCARD`;
            
            const result = await this.socket.sendMessage(jid, {
                contacts: {
                    displayName: contactName,
                    contacts: [{ vcard }]
                }
            });

            return {
                success: true,
                message: 'Contact sent successfully',
                data: {
                    messageId: result.key.id,
                    chatId: jid,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Build the raw message content for a button message.
     *
     * NOTE: verified 2026-09-19 against a WhatsApp Business account (platform smba)
     * on a linked-device (Baileys) session — NONE of these render. Results:
     *
     *   interactive / interactive_plain / cta_url / single_select
     *                     -> delivered (ack 3), recipient shows
     *                        "This message couldn't load"
     *   buttons, template -> no ack, silently dropped by the server
     *   list, biz         -> rejected by the server with stub code 405
     *
     * Adding messageVersion, messageParamsJson, a header title, messageSecret, or
     * building via proto fromObject changed nothing; the proto itself round-trips
     * cleanly through encode/decode, so this is a server-side entitlement gate, not
     * a malformed payload. Sending interactive buttons requires the official
     * WhatsApp Cloud API. The modes are kept so they can be retried if WhatsApp
     * changes behaviour.
     *
     * For a tappable choice UI that DOES work today, use sendPoll().
     *
     * @param {string} mode - 'interactive' (default) | 'interactive_plain' | 'cta_url'
     *                        | 'single_select' | 'buttons' | 'template' | 'list' | 'biz'
     * @param {string} text - Body text
     * @param {string} footer - Footer text
     * @param {Array<{id: string, displayText: string}>} buttons - Normalized buttons
     */
    _buildButtonContent(mode, text, footer, buttons) {
        if (mode === 'buttons') {
            // Legacy ButtonsMessage proto, built by hand (Baileys 7.x dropped the
            // `buttons` shortcut on sendMessage).
            return {
                buttonsMessage: proto.Message.ButtonsMessage.create({
                    contentText: text,
                    footerText: footer || '',
                    headerType: proto.Message.ButtonsMessage.HeaderType.EMPTY,
                    buttons: buttons.map(btn => ({
                        buttonId: btn.id,
                        buttonText: { displayText: btn.displayText },
                        type: proto.Message.ButtonsMessage.Button.Type.RESPONSE
                    }))
                })
            };
        }

        if (mode === 'template') {
            return {
                templateMessage: proto.Message.TemplateMessage.create({
                    hydratedTemplate: proto.Message.TemplateMessage.HydratedFourRowTemplate.create({
                        hydratedContentText: text,
                        hydratedFooterText: footer || '',
                        hydratedButtons: buttons.map((btn, idx) => ({
                            index: idx,
                            quickReplyButton: {
                                displayText: btn.displayText,
                                id: btn.id
                            }
                        }))
                    })
                })
            };
        }

        if (mode === 'list') {
            return {
                listMessage: proto.Message.ListMessage.create({
                    title: 'Pilih salah satu',
                    description: text,
                    footerText: footer || '',
                    buttonText: 'Lihat Pilihan',
                    listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
                    sections: [{
                        title: 'Opsi',
                        rows: buttons.map(btn => ({
                            title: btn.displayText,
                            rowId: btn.id
                        }))
                    }]
                })
            };
        }

        let nativeButtons;
        if (mode === 'cta_url') {
            nativeButtons = buttons.map(btn => ({
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: btn.displayText,
                    url: 'https://firovolution.com/?a=' + encodeURIComponent(btn.id),
                    merchant_url: 'https://firovolution.com'
                })
            }));
        } else if (mode === 'single_select') {
            nativeButtons = [{
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                    title: 'Lihat Pilihan',
                    sections: [{
                        title: 'Opsi',
                        rows: buttons.map(btn => ({
                            header: '',
                            title: btn.displayText,
                            description: '',
                            id: btn.id
                        }))
                    }]
                })
            }];
        } else {
            nativeButtons = buttons.map(btn => ({
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({
                    display_text: btn.displayText,
                    id: btn.id
                })
            }));
        }

        const interactiveMessage = proto.Message.InteractiveMessage.create({
            body: proto.Message.InteractiveMessage.Body.create({ text: text }),
            footer: proto.Message.InteractiveMessage.Footer.create({ text: footer || '' }),
            header: proto.Message.InteractiveMessage.Header.create({ hasMediaAttachment: false }),
            nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                buttons: nativeButtons
            })
        });

        if (mode === 'interactive_plain' || mode === 'cta_url' || mode === 'single_select') {
            return { interactiveMessage };
        }

        // messageContextInfo.messageSecret (the same mechanism polls use to encrypt
        // responses) is included here for parity with official clients. In testing it
        // did not change rendering: see the docstring above.
        if (mode === 'biz') {
            // Adds the <biz> native_flow stanza in sendButton(); server replies 405.
            return {
                messageContextInfo: {
                    messageSecret: randomBytes(32),
                    deviceListMetadata: {},
                    deviceListMetadataVersion: 2
                },
                interactiveMessage
            };
        }

        // Default: wrapped in viewOnce, which clients historically required for nativeFlow.
        return {
            viewOnceMessage: {
                message: {
                    messageContextInfo: {
                        deviceListMetadata: {},
                        deviceListMetadataVersion: 2
                    },
                    interactiveMessage
                }
            }
        };
    }

    /**
     * Send quick reply button message
     * Sent as a raw proto message via relayMessage; Baileys 7.x has no helper for
     * buttons and silently drops the legacy `buttons` key on sendMessage.
     * @param {string} chatId - Chat ID
     * @param {string} text - Body text
     * @param {string} footer - Footer text
     * @param {Array<string|Object>} buttons - ['Label'] or [{ id, displayText }] (max 3)
     * @param {number} typingTime - Typing duration in ms
     * @param {string} mode - Wire format, see _buildButtonContent(). WhatsApp currently
     *                        renders none of them from a linked-device session; use
     *                        sendPoll() for a choice UI that works.
     */
    async sendButton(chatId, text, footer, buttons, typingTime = 0, mode = 'interactive') {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const normalizedButtons = (buttons || []).slice(0, 3).map((btn, idx) => {
                if (typeof btn === 'string') {
                    return { id: `btn_${idx}`, displayText: btn };
                }
                const legacyText = typeof btn.buttonText === 'string'
                    ? btn.buttonText
                    : btn.buttonText?.displayText;
                return {
                    id: btn.id || btn.buttonId || `btn_${idx}`,
                    displayText: btn.displayText || btn.text || btn.label || legacyText || `Option ${idx + 1}`
                };
            });

            if (normalizedButtons.length === 0) {
                return { success: false, message: 'At least one button is required' };
            }

            const jid = this.formatChatId(chatId);

            // Simulate typing if typingTime > 0
            await this._simulateTyping(jid, typingTime);

            const content = this._buildButtonContent(mode, text, footer, normalizedButtons);
            const waMessage = generateWAMessageFromContent(jid, content, {
                userJid: this.socket.user.id
            });

            this._buttonAcks.set(waMessage.key.id, { mode, status: 'relayed', at: Date.now() });
            if (this._buttonAcks.size > 50) {
                this._buttonAcks.delete(this._buttonAcks.keys().next().value);
            }

            // Official interactive senders attach a <biz> stanza marking the message
            // as a native_flow; without it clients refuse to render the buttons.
            const relayOptions = { messageId: waMessage.key.id };
            if (mode === 'biz') {
                relayOptions.additionalNodes = [{
                    tag: 'biz',
                    attrs: {},
                    content: [{
                        tag: 'interactive',
                        attrs: { type: 'native_flow', v: '1' },
                        content: [{
                            tag: 'native_flow',
                            attrs: { name: 'quick_reply' }
                        }]
                    }]
                }];
            }

            await this.socket.relayMessage(jid, waMessage.message, relayOptions);
            console.log(`[BTNSEND] ${this.sessionId} id=${waMessage.key.id} mode=${mode} keys=${Object.keys(waMessage.message).join(',')}`);

            return {
                success: true,
                message: 'Button message sent successfully',
                data: {
                    messageId: waMessage.key.id,
                    chatId: jid,
                    mode: mode,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async sendPoll(chatId, question, options, multipleAnswers = false, typingTime = 0) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return {
                    success: false,
                    message: 'Session not connected. Please scan QR code first.'
                };
            }

            const jid = this.formatChatId(chatId);
            
            // Simulate typing if requested
            await this._simulateTyping(jid, typingTime);
            
            const result = await this.socket.sendMessage(jid, {
                poll: {
                    name: question,
                    values: options,
                    selectableCount: multipleAnswers ? options.length : 1
                }
            });

            return {
                success: true,
                message: 'Poll sent successfully',
                data: {
                    messageId: result.key.id,
                    chatId: jid,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            return {
                success: false,
                message: error.message
            };
        }
    }

    // ==================== CONTACT & PROFILE ====================

    async isRegistered(phone) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatPhoneNumber(phone);
            const [result] = await this.socket.onWhatsApp(jid.replace('@s.whatsapp.net', ''));
            
            return {
                success: true,
                data: {
                    phone: phone,
                    isRegistered: !!result?.exists,
                    jid: result?.jid || null
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async getProfilePicture(phone) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatPhoneNumber(phone);
            const ppUrl = await this.socket.profilePictureUrl(jid, 'image');
            
            return {
                success: true,
                data: {
                    phone: phone,
                    profilePicture: ppUrl
                }
            };
        } catch (error) {
            return { 
                success: true, 
                data: { 
                    phone: phone, 
                    profilePicture: null 
                } 
            };
        }
    }

    async getContactInfo(phone) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatPhoneNumber(phone);
            
            let profilePicture = null;
            try {
                profilePicture = await this.socket.profilePictureUrl(jid, 'image');
            } catch (e) {}

            let status = null;
            try {
                const statusResult = await this.socket.fetchStatus(jid);
                status = statusResult?.status || null;
            } catch (e) {}

            let isRegistered = false;
            try {
                const [result] = await this.socket.onWhatsApp(jid.replace('@s.whatsapp.net', ''));
                isRegistered = !!result?.exists;
            } catch (e) {}

            return {
                success: true,
                data: {
                    phone: phone,
                    jid: jid,
                    isRegistered: isRegistered,
                    profilePicture: profilePicture,
                    status: status
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    // ==================== GROUPS ====================

    async getChats() {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const chats = await this.socket.groupFetchAllParticipating();
            const groups = Object.values(chats).map(group => ({
                id: group.id,
                name: group.subject,
                isGroup: true,
                owner: group.owner,
                creation: group.creation,
                participantsCount: group.participants?.length || 0,
                desc: group.desc || null
            }));

            return {
                success: true,
                data: {
                    groups: groups,
                    totalGroups: groups.length
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async getGroupMetadata(groupId) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatJid(groupId, true);
            const metadata = await this.socket.groupMetadata(jid);

            return {
                success: true,
                data: {
                    id: metadata.id,
                    name: metadata.subject,
                    owner: metadata.owner,
                    creation: metadata.creation,
                    desc: metadata.desc || null,
                    descId: metadata.descId || null,
                    participants: metadata.participants.map(p => ({
                        id: p.id,
                        admin: p.admin || null,
                        phone: p.id.split('@')[0]
                    })),
                    participantsCount: metadata.participants.length
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    // ==================== CHAT HISTORY ====================

    /**
     * Get chats overview - OPTIMIZED VERSION using pre-computed cache
     */
    async getChatsOverview(limit = 50, offset = 0, type = 'all') {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!this.store) {
                return { success: false, message: 'Store not initialized' };
            }

            // Use fast method from BaileysStore
            const result = this.store.getChatsOverviewFast({ limit: 1000, offset: 0 });
            let chats = result.data;

            // Filter by type if needed
            if (type === 'group') {
                chats = chats.filter(c => c.isGroup);
            } else if (type === 'personal') {
                chats = chats.filter(c => !c.isGroup);
            }

            // Fetch missing profile pictures in parallel (batch)
            const chatsNeedingPics = chats.filter(c => !c.profilePicture).slice(0, 20);
            if (chatsNeedingPics.length > 0) {
                const picPromises = chatsNeedingPics.map(async (chat) => {
                    try {
                        const url = await this.socket.profilePictureUrl(chat.id, 'image');
                        this.store.setProfilePicture(chat.id, url);
                        chat.profilePicture = url;
                    } catch (e) {
                        // No profile picture available
                    }
                });
                await Promise.all(picPromises);
            }

            // Apply pagination
            const total = chats.length;
            const paginatedChats = chats.slice(offset, offset + limit);

            // Transform to expected format
            const formattedChats = paginatedChats.map(chat => ({
                id: chat.id,
                name: chat.name,
                phone: chat.isGroup ? null : chat.id.split('@')[0],
                isGroup: chat.isGroup,
                profilePicture: chat.profilePicture,
                participantsCount: null,
                lastMessage: chat.lastMessage?.preview || null,
                lastMessageTimestamp: chat.lastMessage?.timestamp || chat.conversationTimestamp || 0,
                unreadCount: chat.unreadCount || 0
            }));

            return {
                success: true,
                data: {
                    total: total,
                    limit: limit,
                    offset: offset,
                    hasMore: offset + limit < total,
                    chats: formattedChats
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Get contacts list - OPTIMIZED VERSION using cache
     */
    async getContacts(limit = 100, offset = 0, search = '') {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!this.store) {
                return { success: false, message: 'Store not initialized' };
            }

            // Use fast method from BaileysStore
            const result = this.store.getContactsFast({ limit: 1000, offset: 0, search });
            let contacts = result.data;

            // Apply pagination
            const total = contacts.length;
            const paginatedContacts = contacts.slice(offset, offset + limit);

            // Fetch missing profile pictures in parallel (batch of 20 max)
            const contactsNeedingPics = paginatedContacts.filter(c => !c.profilePicture).slice(0, 20);
            if (contactsNeedingPics.length > 0) {
                const picPromises = contactsNeedingPics.map(async (contact) => {
                    try {
                        const url = await this.socket.profilePictureUrl(contact.id, 'image');
                        this.store.setProfilePicture(contact.id, url);
                        contact.profilePicture = url;
                    } catch (e) {
                        // No profile picture available
                    }
                });
                await Promise.all(picPromises);
            }

            // Transform to expected format
            const formattedContacts = paginatedContacts.map(c => ({
                id: c.id,
                phone: c.id.split('@')[0],
                name: c.name,
                shortName: c.notify || null,
                pushName: c.notify || null,
                profilePicture: c.profilePicture
            }));

            return {
                success: true,
                data: {
                    total: total,
                    limit: limit,
                    offset: offset,
                    hasMore: offset + limit < total,
                    contacts: formattedContacts
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async getChatMessages(chatId, limit = 50, cursor = null) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            const isGroup = this.isGroupId(jid);
            
            let messages = [];
            
            // Try to fetch from server first (if fetchMessageHistory is available)
            if (typeof this.socket.fetchMessageHistory === 'function') {
                try {
                    const cursorMsg = cursor ? { 
                        before: { 
                            id: cursor, 
                            fromMe: false,
                            remoteJid: jid 
                        } 
                    } : undefined;

                    const result = await this.socket.fetchMessageHistory(limit, cursorMsg, jid);
                    if (Array.isArray(result)) {
                        messages = result;
                    }
                } catch (fetchError) {
                    // Silent fail, will use store as fallback
                }
            }

            // Fallback: Try to get messages from store
            if (messages.length === 0 && this.store) {
                try {
                    const storeMessages = this.store.getMessages(jid, { limit, before: cursor });
                    if (storeMessages && storeMessages.length > 0) {
                        messages = storeMessages;
                    }
                } catch (storeError) {
                    console.log(`[${this.sessionId}] Store messages error:`, storeError.message);
                }
            }

            const formattedMessages = messages
                .filter(msg => msg && msg.key) // Filter invalid messages
                .map(msg => MessageFormatter.formatMessage(msg))
                .filter(msg => msg !== null);

            return {
                success: true,
                data: {
                    chatId: jid,
                    isGroup: isGroup,
                    total: formattedMessages.length,
                    limit: limit,
                    cursor: formattedMessages.length > 0 
                        ? formattedMessages[formattedMessages.length - 1].id 
                        : null,
                    hasMore: formattedMessages.length === limit,
                    messages: formattedMessages
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    async getChatInfo(chatId) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);
            const isGroup = this.isGroupId(jid);
            
            let profilePicture = null;
            try {
                profilePicture = await this.socket.profilePictureUrl(jid, 'image');
            } catch (e) {}

            if (isGroup) {
                try {
                    const metadata = await this.socket.groupMetadata(jid);
                    return {
                        success: true,
                        data: {
                            id: jid,
                            name: metadata.subject,
                            isGroup: true,
                            profilePicture: profilePicture,
                            owner: metadata.owner,
                            ownerPhone: metadata.owner?.split('@')[0],
                            creation: metadata.creation,
                            description: metadata.desc || null,
                            participants: metadata.participants.map(p => ({
                                id: p.id,
                                phone: p.id.split('@')[0],
                                isAdmin: p.admin === 'admin' || p.admin === 'superadmin',
                                isSuperAdmin: p.admin === 'superadmin'
                            })),
                            participantsCount: metadata.participants.length
                        }
                    };
                } catch (e) {
                    return { success: false, message: 'Failed to get group info' };
                }
            } else {
                const phone = jid.split('@')[0];
                
                let status = null;
                try {
                    const statusResult = await this.socket.fetchStatus(jid);
                    status = statusResult?.status || null;
                } catch (e) {}

                let isRegistered = false;
                try {
                    const [result] = await this.socket.onWhatsApp(phone);
                    isRegistered = !!result?.exists;
                } catch (e) {}

                return {
                    success: true,
                    data: {
                        id: jid,
                        phone: phone,
                        isGroup: false,
                        profilePicture: profilePicture,
                        status: status,
                        isRegistered: isRegistered
                    }
                };
            }
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    // ==================== CHAT READ STATUS ====================

    /**
     * Mark a chat as read
     * @param {string} chatId - Chat ID (phone number or group ID)
     * @param {string|null} messageId - Optional specific message ID to mark as read
     */
    async markChatRead(chatId, messageId = null) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const jid = this.formatChatId(chatId);

            // If specific message ID provided, use it
            if (messageId) {
                await this.socket.readMessages([{
                    remoteJid: jid,
                    id: messageId,
                    participant: this.isGroupId(jid) ? undefined : undefined
                }]);
            } else {
                // Mark all messages in chat as read using chatModify
                await this.socket.chatModify(
                    { markRead: true, lastMessages: [] },
                    jid
                );
            }

            console.log(`✅ [${this.sessionId}] Chat marked as read: ${jid}`);

            return {
                success: true,
                message: 'Chat marked as read',
                data: {
                    chatId: jid,
                    messageId: messageId || null
                }
            };
        } catch (error) {
            console.error(`[${this.sessionId}] Mark read error:`, error.message);
            return { success: false, message: error.message };
        }
    }

    // ==================== MEDIA DOWNLOAD ====================

    /**
     * Auto-save media when message received
     */
    async _autoSaveMedia(message) {
        try {
            if (!message.message) return null;

            const contentType = getContentType(message.message);
            const mediaTypes = ['imageMessage', 'audioMessage', 'documentMessage', 'stickerMessage']; // 'videoMessage' can be added if needed
            
            if (!contentType || !mediaTypes.includes(contentType)) return null;

            const mediaContent = message.message[contentType];
            if (!mediaContent) return null;

            // Download media
            const buffer = await downloadMediaMessage(
                message,
                'buffer',
                {},
                { logger: console, reuploadRequest: this.socket?.updateMediaMessage }
            );

            // Create media folder structure: public/media/{sessionId}/{chatId}/
            const chatId = message.key.remoteJid.replace('@s.whatsapp.net', '').replace('@g.us', '');
            const mediaDir = path.join(this.mediaFolder, chatId);
            
            if (!fs.existsSync(mediaDir)) {
                fs.mkdirSync(mediaDir, { recursive: true });
            }

            // Generate filename
            const mimetype = mediaContent.mimetype || this._getMimetype(contentType);
            const ext = this._getExtFromMimetype(mimetype);
            const filename = mediaContent.fileName || `${message.key.id}.${ext}`;
            const filePath = path.join(mediaDir, filename);

            // Save file
            fs.writeFileSync(filePath, buffer);

            // Register media file in store for cleanup tracking
            if (this.store) {
                this.store.registerMediaFile(message.key.id, filePath);
            }

            // Store media path in message for later reference
            const relativePath = `/media/${this.sessionId}/${chatId}/${filename}`;
            
            console.log(`💾 [${this.sessionId}] Media saved: ${relativePath}`);

            // Update message in store with media path
            if (this.store) {
                const chatMessages = this.store.messages.get(message.key.remoteJid);
                if (chatMessages && chatMessages.has(message.key.id)) {
                    const msg = chatMessages.get(message.key.id);
                    if (msg) {
                        msg._mediaPath = relativePath;
                        msg._mediaLocalPath = filePath;
                    }
                }
            }

            return relativePath;
        } catch (error) {
            console.error(`[${this.sessionId}] Auto-save media error:`, error.message);
            return null;
        }
    }

    _getExtFromMimetype(mimetype) {
        const map = {
            'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
            'video/mp4': 'mp4', 'video/3gpp': '3gp',
            'audio/ogg': 'ogg', 'audio/ogg; codecs=opus': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
            'application/pdf': 'pdf'
        };
        return map[mimetype] || mimetype.split('/')[1]?.split(';')[0] || 'bin';
    }

    // Legacy methods for backward compatibility
    async getMessages(chatId, isGroup = false, limit = 50) {
        return this.getChatMessages(chatId, limit, null);
    }

    async fetchMessages(chatId, isGroup = false, limit = 50, cursor = null) {
        return this.getChatMessages(chatId, limit, cursor);
    }

    // ==================== GROUP MANAGEMENT ====================

    /**
     * Create a new group
     * @param {string} name - Group name/subject
     * @param {Array<string>} participants - Array of phone numbers to add
     * @returns {Object}
     */
    async createGroup(name, participants) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!name || !participants || !Array.isArray(participants) || participants.length === 0) {
                return { success: false, message: 'Group name and at least one participant are required' };
            }

            // Format participant JIDs
            const participantJids = participants.map(p => this.formatPhoneNumber(p));

            const group = await this.socket.groupCreate(name, participantJids);

            return {
                success: true,
                message: 'Group created successfully',
                data: {
                    groupId: group.id,
                    groupJid: group.id,
                    subject: name,
                    participants: participantJids,
                    createdAt: new Date().toISOString()
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Add participants to a group
     * @param {string} groupId - Group JID
     * @param {Array<string>} participants - Array of phone numbers to add
     * @returns {Object}
     */
    async groupAddParticipants(groupId, participants) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId || !participants || !Array.isArray(participants) || participants.length === 0) {
                return { success: false, message: 'Group ID and participants are required' };
            }

            const gid = this.formatJid(groupId, true);
            const participantJids = participants.map(p => this.formatPhoneNumber(p));

            const result = await this.socket.groupParticipantsUpdate(gid, participantJids, 'add');

            return {
                success: true,
                message: 'Participants added successfully',
                data: {
                    groupId: gid,
                    participants: result
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Remove participants from a group
     * @param {string} groupId - Group JID
     * @param {Array<string>} participants - Array of phone numbers to remove
     * @returns {Object}
     */
    async groupRemoveParticipants(groupId, participants) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId || !participants || !Array.isArray(participants) || participants.length === 0) {
                return { success: false, message: 'Group ID and participants are required' };
            }

            const gid = this.formatJid(groupId, true);
            const participantJids = participants.map(p => this.formatPhoneNumber(p));

            const result = await this.socket.groupParticipantsUpdate(gid, participantJids, 'remove');

            return {
                success: true,
                message: 'Participants removed successfully',
                data: {
                    groupId: gid,
                    participants: result
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Promote participants to admin
     * @param {string} groupId - Group JID
     * @param {Array<string>} participants - Array of phone numbers to promote
     * @returns {Object}
     */
    async groupPromoteParticipants(groupId, participants) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId || !participants || !Array.isArray(participants) || participants.length === 0) {
                return { success: false, message: 'Group ID and participants are required' };
            }

            const gid = this.formatJid(groupId, true);
            const participantJids = participants.map(p => this.formatPhoneNumber(p));

            const result = await this.socket.groupParticipantsUpdate(gid, participantJids, 'promote');

            return {
                success: true,
                message: 'Participants promoted to admin successfully',
                data: {
                    groupId: gid,
                    participants: result
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Demote participants from admin
     * @param {string} groupId - Group JID
     * @param {Array<string>} participants - Array of phone numbers to demote
     * @returns {Object}
     */
    async groupDemoteParticipants(groupId, participants) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId || !participants || !Array.isArray(participants) || participants.length === 0) {
                return { success: false, message: 'Group ID and participants are required' };
            }

            const gid = this.formatJid(groupId, true);
            const participantJids = participants.map(p => this.formatPhoneNumber(p));

            const result = await this.socket.groupParticipantsUpdate(gid, participantJids, 'demote');

            return {
                success: true,
                message: 'Participants demoted from admin successfully',
                data: {
                    groupId: gid,
                    participants: result
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Update group subject (name)
     * @param {string} groupId - Group JID
     * @param {string} subject - New group name
     * @returns {Object}
     */
    async groupUpdateSubject(groupId, subject) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId || !subject) {
                return { success: false, message: 'Group ID and subject are required' };
            }

            const gid = this.formatJid(groupId, true);
            await this.socket.groupUpdateSubject(gid, subject);

            return {
                success: true,
                message: 'Group subject updated successfully',
                data: {
                    groupId: gid,
                    subject: subject
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Update group description
     * @param {string} groupId - Group JID
     * @param {string} description - New group description
     * @returns {Object}
     */
    async groupUpdateDescription(groupId, description) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId) {
                return { success: false, message: 'Group ID is required' };
            }

            const gid = this.formatJid(groupId, true);
            await this.socket.groupUpdateDescription(gid, description || '');

            return {
                success: true,
                message: 'Group description updated successfully',
                data: {
                    groupId: gid,
                    description: description || ''
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Leave a group
     * @param {string} groupId - Group JID
     * @returns {Object}
     */
    async groupLeave(groupId) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId) {
                return { success: false, message: 'Group ID is required' };
            }

            const gid = this.formatJid(groupId, true);
            await this.socket.groupLeave(gid);

            return {
                success: true,
                message: 'Left group successfully',
                data: {
                    groupId: gid
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Join a group using invitation code
     * @param {string} inviteCode - Group invitation code (from invite link)
     * @returns {Object}
     */
    async groupJoinByInvite(inviteCode) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!inviteCode) {
                return { success: false, message: 'Invitation code is required' };
            }

            // Remove URL prefix if present (https://chat.whatsapp.com/...)
            const code = inviteCode.replace(/^https?:\/\/chat\.whatsapp\.com\//, '');

            const groupId = await this.socket.groupAcceptInvite(code);

            return {
                success: true,
                message: 'Joined group successfully',
                data: {
                    groupId: groupId,
                    inviteCode: code
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Get group invitation code
     * @param {string} groupId - Group JID
     * @returns {Object}
     */
    async groupGetInviteCode(groupId) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId) {
                return { success: false, message: 'Group ID is required' };
            }

            const gid = this.formatJid(groupId, true);
            const code = await this.socket.groupInviteCode(gid);

            return {
                success: true,
                message: 'Invite code retrieved successfully',
                data: {
                    groupId: gid,
                    inviteCode: code,
                    inviteLink: `https://chat.whatsapp.com/${code}`
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Revoke group invitation code
     * @param {string} groupId - Group JID
     * @returns {Object}
     */
    async groupRevokeInvite(groupId) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId) {
                return { success: false, message: 'Group ID is required' };
            }

            const gid = this.formatJid(groupId, true);
            const newCode = await this.socket.groupRevokeInvite(gid);

            return {
                success: true,
                message: 'Invite code revoked successfully',
                data: {
                    groupId: gid,
                    newInviteCode: newCode,
                    newInviteLink: `https://chat.whatsapp.com/${newCode}`
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Get group metadata
     * @param {string} groupId - Group JID
     * @returns {Object}
     */
    async groupGetMetadata(groupId) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId) {
                return { success: false, message: 'Group ID is required' };
            }

            const gid = this.formatJid(groupId, true);
            const metadata = await this.socket.groupMetadata(gid);

            return {
                success: true,
                message: 'Group metadata retrieved successfully',
                data: {
                    id: metadata.id,
                    subject: metadata.subject,
                    subjectOwner: metadata.subjectOwner,
                    subjectTime: metadata.subjectTime,
                    description: metadata.desc,
                    descriptionId: metadata.descId,
                    restrict: metadata.restrict,
                    announce: metadata.announce,
                    size: metadata.size,
                    participants: metadata.participants?.map(p => ({
                        id: p.id,
                        admin: p.admin || null,
                        isSuperAdmin: p.admin === 'superadmin'
                    })),
                    creation: metadata.creation,
                    owner: metadata.owner
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Get all participating groups metadata
     * @returns {Object}
     */
    async getAllGroups() {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            const groups = await this.socket.groupFetchAllParticipating();
            
            const groupList = Object.values(groups).map(g => ({
                id: g.id,
                subject: g.subject,
                subjectOwner: g.subjectOwner,
                subjectTime: g.subjectTime,
                description: g.desc,
                restrict: g.restrict,
                announce: g.announce,
                size: g.size,
                participantsCount: g.participants?.length || 0,
                creation: g.creation,
                owner: g.owner
            }));

            return {
                success: true,
                message: 'Groups retrieved successfully',
                data: {
                    count: groupList.length,
                    groups: groupList
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Update group settings (who can send messages, who can edit group info)
     * @param {string} groupId - Group JID
     * @param {string} setting - 'announcement' (only admins send) or 'not_announcement' (all can send)
     *                          or 'locked' (only admins edit) or 'unlocked' (all can edit)
     * @returns {Object}
     */
    async groupUpdateSettings(groupId, setting) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId || !setting) {
                return { success: false, message: 'Group ID and setting are required' };
            }

            const validSettings = ['announcement', 'not_announcement', 'locked', 'unlocked'];
            if (!validSettings.includes(setting)) {
                return { 
                    success: false, 
                    message: `Invalid setting. Use: ${validSettings.join(', ')}` 
                };
            }

            const gid = this.formatJid(groupId, true);
            await this.socket.groupSettingUpdate(gid, setting);

            return {
                success: true,
                message: 'Group settings updated successfully',
                data: {
                    groupId: gid,
                    setting: setting
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }

    /**
     * Update group profile picture
     * @param {string} groupId - Group JID
     * @param {string} imageUrl - Image URL
     * @returns {Object}
     */
    async groupUpdateProfilePicture(groupId, imageUrl) {
        try {
            if (!this.socket || this.connectionStatus !== 'connected') {
                return { success: false, message: 'Session not connected' };
            }

            if (!groupId || !imageUrl) {
                return { success: false, message: 'Group ID and image URL are required' };
            }

            const gid = this.formatJid(groupId, true);
            await this.socket.updateProfilePicture(gid, { url: imageUrl });

            return {
                success: true,
                message: 'Group profile picture updated successfully',
                data: {
                    groupId: gid
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }
}

module.exports = WhatsAppSession;
