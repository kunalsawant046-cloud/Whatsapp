const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { 
    default: makeWASocket, 
    useMultiFileAuthState, 
    DisconnectReason, 
    delay, 
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    PHONENUMBER_MCC
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const xlsx = require('xlsx');

// --- Configuration ---
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'whatsapp_marketing_suite_2024';
const DATA_DIR = process.env.DATA_DIR || __dirname;

// Directories
const USERS_FILE = path.join(DATA_DIR, 'data', 'users.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const HISTORY_DIR = path.join(DATA_DIR, 'history');

// Ensure directories and files exist
[path.join(DATA_DIR, 'data'), SESSIONS_DIR, HISTORY_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, JSON.stringify([]));

// --- Global State ---
const activeSockets = {}; // username -> WASocket
const userSockets = {}; // username -> Socket.io client
const lastQRs = {}; // username -> last QR string

// --- Helpers ---
const readUsers = () => JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
const writeUsers = (users) => fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));

const spinText = (text) => {
    return text.replace(/\{([^{}]*)\}/g, (match, p1) => {
        const opts = p1.split('|');
        return opts[Math.floor(Math.random() * opts.length)];
    });
};

// --- Express Setup ---
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
const upload = multer({ storage: multer.memoryStorage() });

// --- Middleware ---
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.sendStatus(401);
    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.sendStatus(403);
        req.user = user;
        next();
    });
};

// --- WhatsApp Logic ---
const startWhatsApp = async (username) => {
    console.log(`[${username}] Starting WhatsApp session...`);
    const sessionDir = path.join(SESSIONS_DIR, username);
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();
    
    const logger = pino({ level: 'silent' });
    
    const sock = makeWASocket({
        version,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        printQRInTerminal: false,
        logger,
        browser: ["macOS", "Chrome", "121.0.6167.160"],
        syncFullHistory: false,
        qrTimeout: 40000,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
    });

    activeSockets[username] = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (qr) {
            console.log(`[${username}] New QR Generated`);
            lastQRs[username] = qr;
            if (userSockets[username]) {
                userSockets[username].emit('qr', qr);
            }
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`[${username}] Connection closed. Reason: ${statusCode}, Reconnecting: ${shouldReconnect}`);
            
            delete activeSockets[username];
            delete lastQRs[username];

            if (shouldReconnect) {
                startWhatsApp(username);
            } else {
                console.log(`[${username}] Logged out. Cleaning up session...`);
                if (fs.existsSync(sessionDir)) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                }
                if (userSockets[username]) userSockets[username].emit('disconnected');
            }
        } else if (connection === 'open') {
            console.log(`[${username}] Connection opened successfully`);
            delete lastQRs[username];
            if (userSockets[username]) userSockets[username].emit('connected');
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        if (m.type !== 'notify') return;
        const msg = m.messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const users = readUsers();
        const user = users.find(u => u.username === username);
        if (user && user.autoReply) {
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
            let replyText = null;
            
            if (user.autoReply.type === 'global') {
                replyText = user.autoReply.text;
            } else if (user.autoReply.type === 'keyword') {
                const keywordMatch = user.autoReply.keywords.find(k => text.toLowerCase().includes(k.word.toLowerCase()));
                if (keywordMatch) replyText = keywordMatch.reply;
            }

            if (replyText) {
                try {
                    await sock.sendMessage(msg.key.remoteJid, { text: replyText });
                } catch (e) { console.error(`[${username}] Auto-reply failed:`, e.message); }
            }
        }
    });
};

// --- API Routes ---

// Auth
app.post('/api/signup', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
    const users = readUsers();
    if (users.find(u => u.username === username)) return res.status(400).json({ error: 'User already exists' });
    const hashedPassword = await bcrypt.hash(password, 10);
    users.push({ username, password: hashedPassword, autoReply: null });
    writeUsers(users);
    res.json({ success: true });
});

app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    const users = readUsers();
    const user = users.find(u => u.username === username);
    if (!user || !(await bcrypt.compare(password, user.password))) {
        return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = jwt.sign({ username: user.username }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, username: user.username });
});

app.get('/api/me', authenticateToken, (req, res) => {
    const users = readUsers();
    const user = users.find(u => u.username === req.user.username);
    res.json({ 
        username: user.username, 
        autoReply: user.autoReply, 
        connected: !!(activeSockets[req.user.username]?.user)
    });
});

// Settings
app.post('/api/settings/autoreply', authenticateToken, (req, res) => {
    const { autoReply } = req.body;
    const users = readUsers();
    const userIndex = users.findIndex(u => u.username === req.user.username);
    if (userIndex > -1) {
        users[userIndex].autoReply = autoReply;
        writeUsers(users);
        res.json({ success: true });
    } else {
        res.status(404).json({ error: 'User not found' });
    }
});

// WhatsApp Actions
app.post('/api/whatsapp/start', authenticateToken, (req, res) => {
    const username = req.user.username;
    if (!activeSockets[username]) {
        startWhatsApp(username).catch(err => console.error(`[${username}] Init failed:`, err));
    }
    res.json({ success: true });
});

app.post('/api/whatsapp/logout', authenticateToken, (req, res) => {
    const username = req.user.username;
    if (activeSockets[username]) {
        activeSockets[username].logout();
        delete activeSockets[username];
        delete lastQRs[username];
    }
    res.json({ success: true });
});

// Campaign & Bulk Sender
app.post('/api/campaigns/start', authenticateToken, upload.single('file'), async (req, res) => {
    const username = req.user.username;
    const sock = activeSockets[username];
    if (!sock) return res.status(400).json({ error: 'WhatsApp not connected' });
    
    const { message, minDelay, maxDelay } = req.body;
    let numbers = [];
    
    if (req.file) {
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const data = xlsx.utils.sheet_to_json(sheet, { header: 1 });
        numbers = data.map(row => row[0]).filter(n => n).map(n => String(n).replace(/\D/g, ''));
    } else if (req.body.numbers) {
        numbers = req.body.numbers.split(',').map(n => n.trim().replace(/\D/g, '')).filter(n => n);
    }
    
    if (numbers.length === 0) return res.status(400).json({ error: 'No valid numbers provided' });
    
    res.json({ success: true, total: numbers.length });
    
    const campaignId = Date.now().toString();
    const min = parseInt(minDelay) * 1000 || 5000;
    const max = parseInt(maxDelay) * 1000 || 15000;
    let sent = 0, failed = 0;
    const history = [];
    
    console.log(`[${username}] Starting Anti-Ban Campaign for ${numbers.length} contacts`);

    for (let i = 0; i < numbers.length; i++) {
        const num = numbers[i];
        
        // Anti-Ban: Periodic long break every 10 messages
        if (i > 0 && i % 10 === 0) {
            const breakTime = 15000 + Math.random() * 15000; // 15-30 second break
            console.log(`[${username}] Taking a short break for ${Math.round(breakTime/1000)}s...`);
            await delay(breakTime);
        }

        let jid = num.length === 10 ? `91${num}@s.whatsapp.net` : `${num}@s.whatsapp.net`;
        if (num.length > 10) jid = `${num}@s.whatsapp.net`;
        
        try {
            const [result] = await sock.onWhatsApp(jid);
            if (result && result.exists) {
                // Anti-Ban: Add a tiny random typing delay
                await sock.sendPresenceUpdate('composing', result.jid);
                await delay(1000 + Math.random() * 2000);
                await sock.sendPresenceUpdate('paused', result.jid);

                const text = spinText(message);
                await sock.sendMessage(result.jid, { text });
                sent++;
                history.push({ number: num, status: 'Sent', time: new Date().toISOString() });
            } else {
                failed++;
                history.push({ number: num, status: 'Failed (Not on WA)', time: new Date().toISOString() });
            }
        } catch (error) {
            failed++;
            history.push({ number: num, status: `Error: ${error.message}`, time: new Date().toISOString() });
        }
        
        if (userSockets[username]) {
            userSockets[username].emit('campaign_progress', { total: numbers.length, sent, failed, current: num });
        }

        // Anti-Ban: Randomized delay between messages (min to max)
        const randomDelay = Math.floor(Math.random() * (max - min + 1)) + min;
        await delay(randomDelay);
    }
    
    const report = { id: campaignId, date: new Date().toISOString(), total: numbers.length, sent, failed, history };
    const historyFile = path.join(HISTORY_DIR, `${username}.json`);
    let allHistory = fs.existsSync(historyFile) ? JSON.parse(fs.readFileSync(historyFile, 'utf8')) : [];
    allHistory.push(report);
    fs.writeFileSync(historyFile, JSON.stringify(allHistory, null, 2));
    
    if (userSockets[username]) userSockets[username].emit('campaign_complete', report);
});

app.get('/api/history', authenticateToken, (req, res) => {
    const historyFile = path.join(HISTORY_DIR, `${req.user.username}.json`);
    res.json(fs.existsSync(historyFile) ? JSON.parse(fs.readFileSync(historyFile, 'utf8')) : []);
});

// Validator
app.post('/api/validator/check', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const sock = activeSockets[username];
    if (!sock) return res.status(400).json({ error: 'WhatsApp not connected' });
    
    const { numbers } = req.body;
    if (!Array.isArray(numbers)) return res.status(400).json({ error: 'Numbers must be an array' });
    
    const results = [];
    for (const num of numbers) {
        let clean = String(num).replace(/\D/g, '');
        let jid = clean.length === 10 ? `91${clean}@s.whatsapp.net` : `${clean}@s.whatsapp.net`;
        try {
            const [res] = await sock.onWhatsApp(jid);
            results.push({ number: num, valid: !!(res && res.exists), jid: res?.jid });
        } catch (e) { results.push({ number: num, valid: false, error: e.message }); }
        await delay(500);
    }
    res.json(results);
});

// --- Socket.IO Connection ---
io.on('connection', (socket) => {
    socket.on('authenticate', (token) => {
        jwt.verify(token, JWT_SECRET, (err, user) => {
            if (!err && user) {
                userSockets[user.username] = socket;
                socket.emit('authenticated');
                console.log(`[${user.username}] Socket client authenticated`);
                
                // State Sync
                const sessionDir = path.join(SESSIONS_DIR, user.username);
                if (fs.existsSync(sessionDir) && !activeSockets[user.username]) {
                    startWhatsApp(user.username);
                } else if (activeSockets[user.username]) {
                    if (lastQRs[user.username]) {
                        socket.emit('qr', lastQRs[user.username]);
                    }
                    if (activeSockets[user.username].user) {
                        socket.emit('connected');
                    }
                }
            }
        });
    });

    socket.on('disconnect', () => {
        for (const [username, s] of Object.entries(userSockets)) {
            if (s.id === socket.id) {
                delete userSockets[username];
                console.log(`[${username}] Socket client disconnected`);
                break;
            }
        }
    });
});

// --- Start Server ---
app.use((req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

server.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`SERVER RUNNING ON: http://localhost:${PORT}`);
    console.log(`VERSION: 1.2.0 (Stable)`);
    console.log(`========================================\n`);
});
