const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { Client, LocalAuth, MessageMedia } = require('./index');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

const PORT = process.env.PORT || 3000;

// Config file paths
const MENU_FILE = path.join(__dirname, 'menu.json');
const LEADS_FILE = path.join(__dirname, 'leads.json');
const TRIGGERS_FILE = path.join(__dirname, 'triggers.json');

app.use(express.static(path.join(__dirname, 'public')));

let client;
let currentQrCode = null;
let currentStatus = 'disconnected'; // disconnected, connecting, qr, authenticated, ready
let loggedInUser = null;
let currentActivity = 'Offline';
let activeBulkJob = null; // Tracks running bulk message sending job

// Stateful chat memory for lead collection
const chatStates = {};

// Load Menu Options
let menu = [];
let contactId = '9';

function updateContactId() {
    let maxId = 0;
    menu.forEach((item) => {
        const numId = parseInt(item.id);
        if (!isNaN(numId) && numId > maxId) {
            maxId = numId;
        }
    });
    contactId = (maxId + 1).toString();
}

try {
    if (fs.existsSync(MENU_FILE)) {
        menu = JSON.parse(fs.readFileSync(MENU_FILE, 'utf-8'));
        console.log('✓ Custom menu loaded from menu.json');
        updateContactId();
    } else {
        console.log('Menu file not found, creating template.');
        menu = []; // Will be populated or default template created
        contactId = '9';
    }
} catch (err) {
    console.error(
        'Failed to parse menu.json, loading empty template:',
        err.message,
    );
    menu = [];
    contactId = '9';
}

// Load Menu Triggers
let menuTriggers = [
    'menu',
    '0',
    'hi',
    'hello',
    'salam',
    'hey',
    'start',
    'help',
    'info',
    'tax',
];
try {
    if (fs.existsSync(TRIGGERS_FILE)) {
        menuTriggers = JSON.parse(fs.readFileSync(TRIGGERS_FILE, 'utf-8'));
        console.log('✓ Custom menu triggers loaded from triggers.json');
    } else {
        fs.writeFileSync(TRIGGERS_FILE, JSON.stringify(menuTriggers, null, 2));
        console.log('✓ Created default triggers.json');
    }
} catch (err) {
    console.error(
        'Failed to parse triggers.json, loading default triggers:',
        err.message,
    );
}

// Load Leads List
let leads = [];
try {
    if (fs.existsSync(LEADS_FILE)) {
        leads = JSON.parse(fs.readFileSync(LEADS_FILE, 'utf-8'));
        console.log(`✓ Loaded ${leads.length} leads from leads.json`);
    }
} catch (err) {
    console.error('Failed to parse leads.json:', err.message);
    leads = [];
}

// Helper to update and broadcast activity
function updateActivity(activity) {
    currentActivity = activity;
    console.log(`[ACTIVITY] ${activity}`);
    io.emit('activity_update', { activity: currentActivity });
}

// Clean up function to delete session folder recursively
function deleteSessionFolder() {
    const sessionPath = path.join(__dirname, '.wwebjs_auth');
    if (fs.existsSync(sessionPath)) {
        try {
            fs.rmSync(sessionPath, { recursive: true, force: true });
            console.log('✓ Session authentication folder cleared.');
        } catch (err) {
            console.error('Failed to clear session folder:', err.message);
        }
    }
}

// Function to initialize the WhatsApp client
function initWhatsAppClient() {
    updateActivity('Initializing WhatsApp Client...');
    currentStatus = 'connecting';
    io.emit('status_change', { status: currentStatus });

    client = new Client({
        authStrategy: new LocalAuth(),
        puppeteer: {
            headless: true, // Run headlessly in the background
            args: ['--no-sandbox', '--disable-setuid-sandbox'],
        },
    });

    client.on('qr', (qr) => {
        updateActivity('Sending QR Code to admin dashboard...');
        QRCode.toDataURL(qr, (err, url) => {
            if (err) {
                console.error('Failed to generate QR data URL:', err);
                return;
            }
            currentQrCode = url;
            currentStatus = 'qr';
            io.emit('status_change', {
                status: currentStatus,
                qr: currentQrCode,
            });
            updateActivity('Waiting for QR Scan...');
        });
    });

    client.on('authenticated', () => {
        updateActivity('Authenticated successfully!');
        currentStatus = 'authenticated';
        currentQrCode = null;
        io.emit('status_change', { status: currentStatus });
    });

    client.on('ready', () => {
        currentStatus = 'ready';
        loggedInUser = {
            name: client.info.pushname,
            number: client.info.wid.user,
            platform: client.info.platform,
        };
        io.emit('status_change', { status: currentStatus, user: loggedInUser });
        updateActivity('Idle / Listening for messages');
    });

    client.on('auth_failure', (msg) => {
        console.error('Authentication failure:', msg);
        currentStatus = 'disconnected';
        io.emit('status_change', { status: currentStatus, error: msg });
        updateActivity('Authentication failure. Re-scanning required.');
    });

    client.on('disconnected', (reason) => {
        console.log('Client disconnected:', reason);
        currentStatus = 'disconnected';
        loggedInUser = null;
        currentQrCode = null;
        io.emit('status_change', { status: currentStatus });
        updateActivity('Offline');
    });

    // Chat bot message handler
    client.on('message', async (message) => {
        const senderNumber = message.from.split('@')[0];
        const senderName = message._data.notifyName || senderNumber;

        updateActivity(
            `Processing message from ${senderName} (${senderNumber})...`,
        );
        const msgText = message.body.toLowerCase().trim();

        // 1. STATE MACHINE CHECK: Lead Collector
        if (chatStates[message.from] === 'waiting_for_phone') {
            // Cancel waiting state if they want menu
            if (msgText === 'menu' || msgText === '0' || msgText === 'back') {
                delete chatStates[message.from];
            } else {
                // Record the lead!
                const newLead = {
                    timestamp: new Date().toLocaleString(),
                    fromName: senderName,
                    fromNum: senderNumber,
                    contactNo: message.body,
                };

                leads.push(newLead);
                try {
                    fs.writeFileSync(
                        LEADS_FILE,
                        JSON.stringify(leads, null, 2),
                    );
                } catch (err) {
                    console.error('Failed to save lead:', err.message);
                }

                // Broadcast updated leads list to auto-refresh the UI
                io.emit('leads_list', leads);

                // Send success message
                await message.reply(
                    `Thank you *${senderName}*! We have received your contact number: *${message.body}*.\n\n` +
                        `Our business consultant will contact you shortly.\n\n` +
                        `Reply with "0" or "menu" to return to the main menu.`,
                );

                delete chatStates[message.from];

                // Log to activity
                io.emit('message_logged', {
                    timestamp: new Date().toLocaleTimeString(),
                    fromName: senderName,
                    fromNum: senderNumber,
                    body: `Provided contact: ${message.body}`,
                    service: 'Lead Registered',
                });

                updateActivity('Idle / Listening for messages');
                return;
            }
        }

        // Build Dynamic Welcome Menu
        let welcomeMenu =
            `*Small Business Solution*\n` +
            `Welcome to Small Business Solution. We help businesses in Pakistan grow, comply, and automate!\n\n` +
            `Please reply with the number or keyword to select a service:\n\n`;

        menu.forEach((item) => {
            welcomeMenu += `${item.id}. *${item.title}* - ${item.subtitle}\n`;
        });

        welcomeMenu += `${contactId}. *CONTACT* - Contact our team in Rawalpindi / Request callback\n\n`;
        welcomeMenu += `Type "menu" at any time to show these options.`;

        let replyText = '';
        let matchedService = '';

        // 2. CHECK MENUS (Trigger welcome menu on dynamic triggers)
        const isWelcomeTrigger = menuTriggers.includes(msgText);

        if (isWelcomeTrigger) {
            replyText = welcomeMenu;
            matchedService = 'Main Menu / Welcome';
        }
        // Built-in Contact Option (Contact lead collection)
        else if (
            msgText === contactId ||
            msgText === 'contact' ||
            msgText === 'consultant'
        ) {
            chatStates[message.from] = 'waiting_for_phone';
            replyText =
                `*Request Callback / Contact Team*\n\n` +
                `Our lead business consultant is ready to assist you!\n\n` +
                `*Please reply with your Contact Number* (and name/query if you'd like), and we will call/message you shortly.\n\n` +
                `Reply with "0" or "menu" to cancel.`;
            matchedService = 'Contact Callback Request';
        } else {
            // Find custom options matching ID or Keyword
            const matchedItem = menu.find(
                (item) =>
                    msgText === item.id ||
                    msgText === item.keyword.toLowerCase().trim() ||
                    msgText.includes(item.keyword.toLowerCase().trim()),
            );

            if (matchedItem) {
                replyText = matchedItem.reply;
                matchedService = matchedItem.title;
            } else {
                // Silent fallback: Do not send default reply when message is unhandled
            }
        }

        // Send reply and log it on the dashboard
        if (replyText) {
            await message.reply(replyText);

            io.emit('message_logged', {
                timestamp: new Date().toLocaleTimeString(),
                fromName: senderName,
                fromNum: senderNumber,
                body: message.body,
                service: matchedService,
            });
        }

        updateActivity('Idle / Listening for messages');
    });

    client.initialize();
}

// Socket.io connection logic
io.on('connection', (socket) => {
    console.log('Dashboard client connected:', socket.id);

    // Send current status on first connect
    socket.emit('status_change', {
        status: currentStatus,
        qr: currentQrCode,
        user: loggedInUser,
    });

    socket.emit('activity_update', { activity: currentActivity });
    socket.emit('menu_config', menu);
    socket.emit('triggers_config', menuTriggers);
    socket.emit('leads_list', leads);

    // Save menu options edit
    socket.on('save_menu', (newMenu) => {
        updateActivity('Updating chatbot menu configurations...');
        menu = newMenu;
        updateContactId();
        try {
            fs.writeFileSync(MENU_FILE, JSON.stringify(menu, null, 2));
            console.log('✓ Successfully wrote updated menu.json');
            io.emit('menu_config', menu); // Broadcast updated menu configuration
            updateActivity('Chatbot menu updated successfully');
        } catch (err) {
            console.error('Failed to save menu.json:', err.message);
            updateActivity('Failed to save menu configurations');
        }
        setTimeout(() => {
            updateActivity('Idle / Listening for messages');
        }, 1500);
    });

    // Save menu triggers edit
    socket.on('save_triggers', (newTriggers) => {
        updateActivity('Updating chatbot welcome triggers...');
        menuTriggers = newTriggers;
        try {
            fs.writeFileSync(
                TRIGGERS_FILE,
                JSON.stringify(menuTriggers, null, 2),
            );
            console.log('✓ Successfully wrote updated triggers.json');
            io.emit('triggers_config', menuTriggers); // Broadcast to all connected clients
            updateActivity('Welcome triggers updated successfully');
        } catch (err) {
            console.error('Failed to save triggers.json:', err.message);
            updateActivity('Failed to save welcome triggers');
        }
        setTimeout(() => {
            updateActivity('Idle / Listening for messages');
        }, 1500);
    });

    // Clear leads
    socket.on('clear_leads', () => {
        leads = [];
        try {
            fs.writeFileSync(LEADS_FILE, JSON.stringify(leads, null, 2));
            io.emit('leads_list', leads);
            updateActivity('Leads list cleared');
        } catch (err) {
            console.error('Failed to save empty leads file:', err.message);
        }
        setTimeout(() => {
            updateActivity('Idle / Listening for messages');
        }, 1500);
    });

    // Start bulk sending
    socket.on('start_bulk_send', async (data) => {
        if (currentStatus !== 'ready' || !client) {
            socket.emit('bulk_log_message', {
                message:
                    '❌ Error: WhatsApp client is not connected. Connect the bot first!',
            });
            socket.emit('bulk_finished', {
                successCount: 0,
                failCount: 0,
                total: 0,
            });
            return;
        }

        const { numbers, message, delaySeconds, media } = data;

        // Stop any running job first
        if (activeBulkJob) {
            clearTimeout(activeBulkJob.timeout);
        }

        activeBulkJob = {
            numbers: numbers,
            message: message,
            delayMs: delaySeconds * 1000,
            currentIndex: 0,
            successCount: 0,
            failCount: 0,
            media: media,
            timeout: null,
            paused: false,
            sendNext: sendNextBulkMessage,
        };

        console.log(
            `[BULK] Starting sending to ${numbers.length} numbers with ${delaySeconds}s delay.`,
        );
        updateActivity(`Sending bulk messages (0/${numbers.length})...`);

        socket.emit('bulk_log_message', {
            message:
                '🚀 Bulk sending started for ' + numbers.length + ' numbers.',
        });

        // Start recursive sending function
        sendNextBulkMessage();

        async function sendNextBulkMessage() {
            if (!activeBulkJob || activeBulkJob.paused) return; // Stopped or paused by user

            const job = activeBulkJob;
            if (job.currentIndex >= job.numbers.length) {
                // Completed!
                console.log(
                    `[BULK] Finished sending. Success: ${job.successCount}, Fail: ${job.failCount}`,
                );
                io.emit('bulk_finished', {
                    successCount: job.successCount,
                    failCount: job.failCount,
                    total: job.numbers.length,
                });
                activeBulkJob = null;
                updateActivity('Idle / Listening for messages');
                return;
            }

            const rawNumber = job.numbers[job.currentIndex];

            // Format phone number to WhatsApp format: only digits, drop leading 0 or +, append @c.us
            let formattedNumber = rawNumber.replace(/\D/g, ''); // keep only digits
            if (formattedNumber.startsWith('00')) {
                formattedNumber = formattedNumber.slice(2);
            }
            if (formattedNumber.startsWith('0')) {
                // assume Pakistan country code if leading 0
                formattedNumber = '92' + formattedNumber.slice(1);
            }
            // Add @c.us if not present
            if (!formattedNumber.endsWith('@c.us')) {
                formattedNumber = formattedNumber + '@c.us';
            }

            console.log(
                `[BULK] (${job.currentIndex + 1}/${job.numbers.length}) Sending to ${formattedNumber}...`,
            );
            updateActivity(
                `Sending bulk messages (${job.currentIndex + 1}/${job.numbers.length})...`,
            );

            try {
                // Validate if number is registered on WhatsApp
                const isRegistered =
                    await client.isRegisteredUser(formattedNumber);
                if (isRegistered) {
                    if (job.media) {
                        const whatsappMedia = new MessageMedia(
                            job.media.mimetype,
                            job.media.data,
                            job.media.filename,
                        );
                        await client.sendMessage(
                            formattedNumber,
                            whatsappMedia,
                            {
                                caption: job.message,
                            },
                        );
                    } else {
                        await client.sendMessage(formattedNumber, job.message);
                    }
                    job.successCount++;
                    io.emit('bulk_progress', {
                        current: job.currentIndex + 1,
                        total: job.numbers.length,
                        number: rawNumber,
                        status: 'success',
                        successCount: job.successCount,
                        failCount: job.failCount,
                    });
                } else {
                    throw new Error('Number is not registered on WhatsApp');
                }
            } catch (err) {
                console.error(
                    `[BULK] Error sending to ${rawNumber}:`,
                    err.message,
                );
                job.failCount++;
                io.emit('bulk_progress', {
                    current: job.currentIndex + 1,
                    total: job.numbers.length,
                    number: rawNumber,
                    status: 'failed',
                    error: err.message,
                    successCount: job.successCount,
                    failCount: job.failCount,
                });
            }

            // Increment index
            job.currentIndex++;

            if (job.currentIndex < job.numbers.length) {
                // Schedule next sending with delay
                const delayDisplay = Math.round(job.delayMs / 1000);
                io.emit('bulk_log_message', {
                    message: `⏳ Waiting ${delayDisplay} seconds before next message...`,
                });
                io.emit('bulk_next_send_eta', { delaySeconds: delayDisplay });
                job.timeout = setTimeout(sendNextBulkMessage, job.delayMs);
            } else {
                // Send last immediately to complete in next tick
                job.timeout = setTimeout(sendNextBulkMessage, 0);
            }
        }
    });

    // Cancel bulk sending
    socket.on('cancel_bulk_send', () => {
        if (activeBulkJob) {
            clearTimeout(activeBulkJob.timeout);
            console.log(
                `[BULK] Sending cancelled by user. Sent: ${activeBulkJob.successCount}, Failed: ${activeBulkJob.failCount}`,
            );
            io.emit('bulk_log_message', {
                message: '🛑 Bulk message sending cancelled by administrator.',
            });
            io.emit('bulk_finished', {
                successCount: activeBulkJob.successCount,
                failCount: activeBulkJob.failCount,
                total: activeBulkJob.numbers.length,
            });
            activeBulkJob = null;
            updateActivity('Idle / Listening for messages');
        }
    });

    // Pause bulk sending
    socket.on('pause_bulk_send', () => {
        if (activeBulkJob && !activeBulkJob.paused) {
            clearTimeout(activeBulkJob.timeout);
            activeBulkJob.paused = true;
            console.log(
                `[BULK] Sending paused by user. Index: ${activeBulkJob.currentIndex}`,
            );
            io.emit('bulk_log_message', {
                message: '⏸️ Bulk message sending paused by administrator.',
            });
            io.emit('bulk_paused');
            updateActivity('Bulk messages paused');
        }
    });

    // Resume bulk sending
    socket.on('resume_bulk_send', () => {
        if (activeBulkJob && activeBulkJob.paused) {
            activeBulkJob.paused = false;
            console.log(
                `[BULK] Sending resumed by user. Index: ${activeBulkJob.currentIndex}`,
            );
            io.emit('bulk_log_message', {
                message: '▶️ Bulk message sending resumed.',
            });
            io.emit('bulk_resumed');
            // Re-trigger sending
            activeBulkJob.sendNext();
        }
    });

    // Handle manual logout/disconnect
    socket.on('logout', async () => {
        if (
            currentStatus === 'disconnected' ||
            currentStatus === 'connecting' ||
            currentStatus === 'qr' ||
            currentStatus === 'disconnecting'
        ) {
            console.log(
                'Ignore logout request: Bot is already disconnecting or not connected.',
            );
            return;
        }

        currentStatus = 'disconnecting';
        io.emit('status_change', { status: currentStatus });
        updateActivity('Disconnecting WhatsApp account...');
        if (client) {
            try {
                await client.logout();
                await client.destroy();
                console.log('Client logged out and destroyed.');
            } catch (err) {
                console.error(
                    'Error during client logout/destroy:',
                    err.message,
                );
            }
        }

        // Wait 3 seconds to ensure Puppeteer processes shut down cleanly and release file locks
        setTimeout(() => {
            deleteSessionFolder();
            currentStatus = 'disconnected';
            loggedInUser = null;
            currentQrCode = null;
            io.emit('status_change', { status: currentStatus });
            updateActivity('Generating new QR code...');
            initWhatsAppClient();
        }, 3000);
    });
});

// Initialize client on server startup
initWhatsAppClient();

server.listen(PORT, () => {
    console.log(`===================================================`);
    console.log(`🚀 Web Dashboard Server running on port ${PORT}`);
    console.log(`👉 Open http://localhost:${PORT} in Google Chrome`);
    console.log(`===================================================`);
});
