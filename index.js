const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, delay, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const xlsx = require('xlsx');

// Configuration
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretwhatsappsuite';
const DATA_DIR = process.env.DATA_DIR || __dirname;

// Directories
const USERS_FILE = path.join(DATA_DIR, 'data', 'users.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const CAMPAIGNS_DIR = path.join(DATA_DIR, 'campaigns');
const HISTORY_DIR = path.join(DATA_DIR, 'history');

// Ensure directories and files exist
[path.join(DATA_DIR, 'data'), SESSIONS_DIR, CAMPAIGNS_DIR, HISTORY_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, JSON.stringify([]));

// Express App
const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
const upload = multer({ storage: multer.memoryStorage() });

// Global State
const activeSockets = {}; // username -> WASocket
const userSockets = {}; // username -> Socket.io client
const lastQRs = {}; // username -> last QR string

// Helpers
const readUsers = () => JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
const writeUsers = (users) => fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));

// Auth Middleware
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

// --- ROUTES ---

// 1. Auth Routes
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
    
    const token = jwt.sign({ username: user.username }, JWT_SECRET);
    res.json({ token, username: user.username });
});

app.get('/api/me', authenticateToken, (req, res) => {
    const users = readUsers();
    const user = users.find(u => u.username === req.user.username);
    res.json({ username: user.username, autoReply: user.autoReply, connected: !!activeSockets[req.user.username] });
});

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

// 2. WhatsApp Session Logic
const startWhatsApp = async (username) => {
    const sessionDir = path.join(SESSIONS_DIR, username);
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`[${username}] Initializing WhatsApp socket (v${version.join('.')}, latest: ${isLatest})...`);
    
    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'info' }),
        browser: ["macOS", "Chrome", "121.0.6167.160"],
        syncFullHistory: false,
        qrTimeout: 60000,
        connectTimeoutMs: 60000
    });
    console.log(`[${username}] WhatsApp socket initialized`);

    activeSockets[username] = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (qr) {
            console.log(`[${username}] QR generated, size: ${qr.length}`);
            lastQRs[username] = qr;
            if (userSockets[username]) {
                console.log(`[${username}] Emitting QR to active socket`);
                userSockets[username].emit('qr', qr);
            } else {
                console.log(`[${username}] No active socket to receive QR yet`);
            }
        }
        
        if (connection === 'open') {
            delete lastQRs[username];
            if (userSockets[username]) userSockets[username].emit('connected');
            console.log(`[${username}] WhatsApp connected`);
        } else if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                startWhatsApp(username);
            } else {
                delete activeSockets[username];
                delete lastQRs[username];
                if (fs.existsSync(sessionDir)) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                }
                if (userSockets[username]) userSockets[username].emit('disconnected');
            }
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        if (m.type !== 'notify') return;
        const msg = m.messages[0];
        if (!msg.message || msg.key.fromMe) return;

        // Auto-reply logic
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
                await sock.sendMessage(msg.key.remoteJid, { text: replyText });
            }
        }
    });
};

app.post('/api/whatsapp/start', authenticateToken, (req, res) => {
    const username = req.user.username;
    if (!activeSockets[username]) {
        startWhatsApp(username);
    }
    res.json({ success: true });
});

app.post('/api/whatsapp/logout', authenticateToken, (req, res) => {
    const username = req.user.username;
    if (activeSockets[username]) {
        activeSockets[username].logout();
        delete activeSockets[username];
    }
    res.json({ success: true });
});

// 3. Campaign (Bulk Messaging)
const spinText = (text) => {
    return text.replace(/\{([^{}]*)\}/g, (match, p1) => {
        const opts = p1.split('|');
        return opts[Math.floor(Math.random() * opts.length)];
    });
};

app.post('/api/campaigns/start', authenticateToken, upload.single('file'), async (req, res) => {
    const username = req.user.username;
    const sock = activeSockets[username];
    
    if (!sock) return res.status(400).json({ error: 'WhatsApp not connected' });
    
    const { message, delayMs } = req.body;
    let numbers = [];
    
    if (req.file) {
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const sheetName = workbook.SheetNames[0];
        const data = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1 });
        // Assuming numbers are in the first column
        numbers = data.map(row => row[0]).filter(n => n).map(n => String(n).replace(/\D/g, ''));
    } else if (req.body.numbers) {
        numbers = req.body.numbers.split(',').map(n => n.trim().replace(/\D/g, '')).filter(n => n);
    }
    
    if (numbers.length === 0) return res.status(400).json({ error: 'No valid numbers provided' });
    
    res.json({ success: true, total: numbers.length });
    
    const campaignId = Date.now().toString();
    const delayTime = parseInt(delayMs) || 3000;
    
    let sent = 0;
    let failed = 0;
    const history = [];
    
    for (const num of numbers) {
        // Add country code if missing (naive approach, assume India +91 if length 10)
        let jid = num.length === 10 ? `91${num}@s.whatsapp.net` : `${num}@s.whatsapp.net`;
        if (num.length > 10) jid = `${num}@s.whatsapp.net`;
        
        try {
            // Check if on whatsapp
            const [result] = await sock.onWhatsApp(jid);
            if (result && result.exists) {
                const textToSend = spinText(message);
                await sock.sendMessage(result.jid, { text: textToSend });
                sent++;
                history.push({ number: num, status: 'Sent', time: new Date().toISOString() });
            } else {
                failed++;
                history.push({ number: num, status: 'Failed - Not on WA', time: new Date().toISOString() });
            }
        } catch (error) {
            failed++;
            const isBanned = error?.output?.statusCode === 403;
            history.push({ number: num, status: isBanned ? 'BANNED' : `Error: ${error.message}`, time: new Date().toISOString() });
        }
        
        if (userSockets[username]) {
            userSockets[username].emit('campaign_progress', {
                total: numbers.length,
                sent,
                failed,
                current: num
            });
        }
        
        await delay(delayTime);
    }
    
    const report = {
        id: campaignId,
        date: new Date().toISOString(),
        total: numbers.length,
        sent,
        failed,
        history
    };
    
    const userHistoryFile = path.join(HISTORY_DIR, `${username}.json`);
    let allHistory = [];
    if (fs.existsSync(userHistoryFile)) {
        allHistory = JSON.parse(fs.readFileSync(userHistoryFile, 'utf8'));
    }
    allHistory.push(report);
    fs.writeFileSync(userHistoryFile, JSON.stringify(allHistory, null, 2));
    
    if (userSockets[username]) {
        userSockets[username].emit('campaign_complete', report);
    }
});

app.get('/api/history', authenticateToken, (req, res) => {
    const userHistoryFile = path.join(HISTORY_DIR, `${req.user.username}.json`);
    if (fs.existsSync(userHistoryFile)) {
        res.json(JSON.parse(fs.readFileSync(userHistoryFile, 'utf8')));
    } else {
        res.json([]);
    }
});

// Number Validator
app.post('/api/validator/check', authenticateToken, async (req, res) => {
    const username = req.user.username;
    const sock = activeSockets[username];
    if (!sock) return res.status(400).json({ error: 'WhatsApp not connected' });
    
    const { numbers } = req.body;
    if (!Array.isArray(numbers)) return res.status(400).json({ error: 'Numbers must be an array' });
    
    const results = [];
    for (const num of numbers) {
        let cleanNum = String(num).replace(/\D/g, '');
        let jid = cleanNum.length === 10 ? `91${cleanNum}@s.whatsapp.net` : `${cleanNum}@s.whatsapp.net`;
        try {
            const [result] = await sock.onWhatsApp(jid);
            results.push({ number: num, valid: !!(result && result.exists), jid: result?.jid });
        } catch (err) {
            results.push({ number: num, valid: false, error: err.message });
        }
        await delay(500); // Small delay to avoid rate limits
    }
    
    res.json(results);
});

// Socket.IO
io.on('connection', (socket) => {
    socket.on('authenticate', (token) => {
        jwt.verify(token, JWT_SECRET, (err, user) => {
            if (!err && user) {
                userSockets[user.username] = socket;
                socket.emit('authenticated');
                
                // If they have a saved session, auto-start
                const sessionDir = path.join(SESSIONS_DIR, user.username);
                if (fs.existsSync(sessionDir) && !activeSockets[user.username]) {
                    startWhatsApp(user.username);
                } else if (activeSockets[user.username]) {
                    console.log(`[${user.username}] WA session active, checking for state...`);
                    if (lastQRs[user.username]) {
                        console.log(`[${user.username}] Sending cached QR to new socket`);
                        socket.emit('qr', lastQRs[user.username]);
                    }
                    if (activeSockets[user.username].user) {
                        socket.emit('connected');
                    }
                    console.log(`[${user.username}] Socket authenticated & session exists`);
                }
                console.log(`[${user.username}] Socket authenticated`);
            }
        });
    });

    socket.on('disconnect', () => {
        for (const [username, s] of Object.entries(userSockets)) {
            if (s.id === socket.id) {
                delete userSockets[username];
                break;
            }
        }
    });
});

// Fallback for API
app.use((req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

server.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`SERVER RUNNING ON: http://localhost:${PORT}`);
    console.log(`Please use the link above to access the app.`);
    console.log(`========================================\n`);
});
