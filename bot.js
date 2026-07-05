const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth } = require('./index');

// 1. Create a new WhatsApp client instance
const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        headless: true, // Runs in the background without opening a browser window
    },
});

// 2. Event: QR Code generation (needed only on first run)
client.on('qr', (qr) => {
    console.log('--- SCAN THIS QR CODE WITH WHATSAPP ---');
    qrcode.generate(qr, { small: true });
});

// 3. Event: Authentication successful
client.on('authenticated', () => {
    console.log('✓ Successfully Authenticated!');
});

// 4. Event: Client is ready to send and receive messages
client.on('ready', () => {
    console.log('🚀 Small Business Solution Bot is online!');
});

// 5. Event: When a message is received from a client
client.on('message', async (message) => {
    // Log the incoming message to the console
    console.log(`Received message from [${message.from}]: ${message.body}`);

    // Clean the input text: lowercase, remove spaces
    const msgText = message.body.toLowerCase().trim();

    // Load menu configurations dynamically
    const MENU_FILE = path.join(__dirname, 'menu.json');
    let menu = [];
    try {
        if (fs.existsSync(MENU_FILE)) {
            menu = JSON.parse(fs.readFileSync(MENU_FILE, 'utf-8'));
        }
    } catch (ignoredError) {
        // Fallback
    }

    // Determine the dynamic contactId
    let maxId = 0;
    menu.forEach((item) => {
        const numId = parseInt(item.id);
        if (!isNaN(numId) && numId > maxId) {
            maxId = numId;
        }
    });
    const contactId = (maxId + 1).toString();

    // Welcome and Menu Message
    let welcomeMenu =
        `*Small Business Solution*\n` +
        `Welcome to Small Business Solution. We help businesses in Pakistan grow, comply, and automate!\n\n` +
        `Please reply with the number or keyword to select a service:\n\n`;

    menu.forEach((item) => {
        welcomeMenu += `${item.id}. *${item.title}* - ${item.subtitle}\n`;
    });

    welcomeMenu += `${contactId}. *CONTACT* - Contact our team in Rawalpindi / Request callback\n\n`;
    welcomeMenu += `Type *menu* at any time to show these options.`;

    // Load dynamic triggers
    const TRIGGERS_FILE = path.join(__dirname, 'triggers.json');
    let triggers = [
        'menu',
        '0',
        'hi',
        'hello',
        'salam',
        'hey',
        'start',
        'help',
        'info',
    ];
    try {
        if (fs.existsSync(TRIGGERS_FILE)) {
            triggers = JSON.parse(fs.readFileSync(TRIGGERS_FILE, 'utf-8'));
        }
    } catch (ignoredError) {
        // Fallback to defaults
    }

    // 1. Initial Greeting / Menu Triggers (dynamic triggers)
    if (triggers.includes(msgText)) {
        message.reply(welcomeMenu);
    }
    // 2. Built-in Contact Option
    else if (
        msgText === contactId ||
        msgText === 'contact' ||
        msgText === 'consultant'
    ) {
        const contactInfo =
            `*Connect with Our Experts*\n\n` +
            `Have questions? Our Lead Business Consultant is ready to assist you!\n\n` +
            `*WhatsApp:* +92 321 5881663\n` +
            `*Email:* liaqatnaveed@gmail.com\n` +
            `*Location:* Rawalpindi, Pakistan\n\n` +
            `Please message us your name and business query here, and we will get back to you shortly.\n` +
            `Reply with *0* or *menu* to return to the main menu.`;
        message.reply(contactInfo);
    }
    // 3. Dynamic Custom Options
    else {
        const matchedItem = menu.find(
            (item) =>
                msgText === item.id ||
                msgText === item.keyword.toLowerCase().trim() ||
                msgText.includes(item.keyword.toLowerCase().trim()),
        );

        if (matchedItem) {
            message.reply(matchedItem.reply);
        }
    }
});

// Start the client initialization
client.initialize();
