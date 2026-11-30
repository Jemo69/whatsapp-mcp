import QRCode from 'qrcode';
import { makeWASocket, useMultiFileAuthState } from '@whiskeysockets/baileys';

const DEFAULT_AUTH_FOLDER = './auth';
const DEFAULT_LIMIT = 25;

function digitsOf(jid) {
  return String(jid ?? '').split('@')[0].replace(/\D/g, '');
}

function displayNameOf(contact) {
  if (!contact) return undefined;
  return contact.name ?? contact.notify ?? contact.phoneNumber ?? contact.id ?? undefined;
}

function messageText(message) {
  const content = message?.message;
  if (!content) return '';
  const text =
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    content.audioMessage?.caption;
  return typeof text === 'string' ? text : '';
}

function chatEntry(chat) {
  return {
    jid: chat.id,
    name: chat.name ?? undefined,
    lastMessage: undefined,
    lastMessageTimestamp: Number(chat.lastMsgTimestamp ?? chat.lastMessageRecvTimestamp ?? 0),
    unreadCount: chat.unreadCount ?? 0,
  };
}

export class WhatsAppBridge {
  constructor(authFolder, state, saveCreds) {
    this.authFolder = authFolder;
    this.state = state;
    this.saveCreds = saveCreds;
    this.sock = null;
    this.connection = 'closed';
    this.qr = undefined;
    this.qrPng = undefined;
    this.user = undefined;
    this.chats = new Map();
    this.contacts = new Map();
    this.messagesByChat = new Map();
  }

  connect() {
    const logger = {
      level: 'error',
      child: () => logger,
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: (obj) => {
        if (logger.level === 'error') console.error('[baileys:warn]', obj);
      },
      error: (obj) => {
        if (logger.level === 'error') console.error('[baileys:error]', obj);
      },
    };

    this.sock = makeWASocket({ auth: this.state, logger });

    this.sock.ev.on('connection.update', (update) => {
      if (update?.connection) this.connection = update.connection;
      if (update?.qr) {
        this.qr = update.qr;
        void this.renderQr(update.qr);
      }
      if (update?.connection === 'open') this.user = this.sock.user;
    });
    this.sock.ev.on('creds.update', (creds) => {
      if (creds?.me) {
        this.user = creds.me;
        this.saveCreds?.().catch?.(() => {});
      }
    });
    this.sock.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [] } = {}) => {
      for (const chat of chats) this.chats.set(chat.id, chatEntry(chat));
      for (const contact of contacts) this.contacts.set(contact.id, contact);
      for (const message of messages) this.ingestMessage(message);
    });
    this.sock.ev.on('chats.upsert', (chats = []) => {
      for (const chat of chats) this.chats.set(chat.id, chatEntry(chat));
    });
    this.sock.ev.on('chats.update', (updates = []) => {
      for (const chat of updates) {
        const existing = this.chats.get(chat.id);
        if (existing) this.chats.set(chat.id, { ...existing, ...chat, jid: chat.id });
      }
    });
    this.sock.ev.on('contacts.upsert', (contacts = []) => {
      for (const contact of contacts) this.contacts.set(contact.id, contact);
    });
    this.sock.ev.on('contacts.update', (contacts = []) => {
      for (const contact of contacts) {
        if (contact?.id) this.contacts.set(contact.id, contact);
      }
    });
    this.sock.ev.on('messages.upsert', ({ messages = [] } = {}) => {
      for (const message of messages) this.ingestMessage(message);
    });
  }

  async renderQr(qr) {
    try {
      const [png, terminal] = await Promise.all([
        QRCode.toBuffer(qr, { type: 'png', margin: 2, errorCorrectionLevel: 'M' }),
        QRCode.toString(qr, { type: 'terminal', small: true, margin: 1 }),
      ]);
      if (this.qr !== qr) return;
      this.qrPng = png.toString('base64');
      console.error('\n[whatsapp-mcp] Scan this QR in WhatsApp > Settings > Linked devices > Link a device:\n');
      console.error(terminal);
    } catch (err) {
      console.error('[whatsapp-mcp] failed to render QR code', err);
    }
  }

  getQrPng() {
    return this.qrPng;
  }

  ingestMessage(message) {
    const jid = message?.key?.chat;
    if (!jid) return;
    const timestamp = Number(message.messageTimestamp ?? 0);
    const text = messageText(message);
    const chatKey = jid;
    let entry = this.chats.get(chatKey);
    if (!entry) {
      entry = {
        jid: chatKey,
        name: undefined,
        lastMessage: undefined,
        lastMessageTimestamp: 0,
        unreadCount: 0,
      };
      this.chats.set(chatKey, entry);
    }
    entry.lastMessage = text;
    entry.lastMessageTimestamp = Math.max(entry.lastMessageTimestamp ?? 0, timestamp);
    const messages = this.messagesByChat.get(chatKey) ?? [];
    messages.push({
      messageId: message.key?.id,
      fromMe: !!message.key?.fromMe,
      from: message.participant ?? (message.key?.fromMe ? this.user?.id ?? chatKey : chatKey),
      text,
      timestamp,
    });
    this.messagesByChat.set(chatKey, messages);
  }

  getStatus() {
    const connected = this.connection === 'open';
    const qrAvailable = !connected && Boolean(this.qr);
    return {
      connected,
      user: connected ? { id: this.user?.id, name: this.user?.name } : null,
      qrAvailable,
      ...(qrAvailable ? { qr: this.qr } : {}),
    };
  }

  listChats({ limit = DEFAULT_LIMIT } = {}) {
    const chats = [...this.chats.values()]
      .map((chat) => {
        const contact = this.contacts.get(chat.jid);
        return {
          ...chat,
          name: chat.name ?? displayNameOf(contact) ?? digitsOf(chat.jid),
        };
      })
      .sort((a, b) => (Number(b.lastMessageTimestamp ?? 0) || 0) - (Number(a.lastMessageTimestamp ?? 0) || 0))
      .slice(0, Math.max(1, limit));
    return {
      chats: chats.map((chat) => ({
        jid: chat.jid,
        name: chat.name,
        lastMessage: chat.lastMessage,
        timestamp: chat.lastMessageTimestamp,
        unreadCount: chat.unreadCount,
      })),
    };
  }

  getMessages({ jid, limit = DEFAULT_LIMIT } = {}) {
    const messages = this.messagesByChat.get(jid) ?? [];
    const sorted = [...messages].sort((a, b) => a.timestamp - b.timestamp);
    const recent = sorted.slice(-Math.max(1, limit));
    return {
      messages: recent.map((message) => ({
        messageId: message.messageId,
        from: message.from,
        fromMe: message.fromMe,
        text: message.text,
        timestamp: message.timestamp,
      })),
    };
  }

  searchContacts({ q } = {}) {
    const needle = String(q ?? '').trim().toLowerCase();
    const contacts = [...this.contacts.values()].filter((contact) => {
      const name = String(contact?.name ?? contact?.notify ?? '').toLowerCase();
      const phone = String(contact?.phoneNumber ?? '').replace(/\D/g, '');
      const idDigits = String(contact?.id ?? '').replace(/\D/g, '');
      return name.includes(needle) || phone.includes(needle) || idDigits.includes(needle);
    });
    return {
      contacts: contacts.slice(0, 50).map((contact) => ({
        jid: contact.id,
        name: contact.name ?? contact.notify ?? digitsOf(contact.id),
      })),
    };
  }

  async sendMessage({ to, text } = {}) {
    const jid = await this.resolveJid(to);
    if (!jid) return { ok: false, error: 'unknown_recipient', to };
    if (this.connection !== 'open') return { ok: false, error: 'not_connected', connected: this.connection };
    try {
      const sent = await this.sock.sendMessage(jid, { text });
      return { ok: true, messageId: sent?.key?.id ?? null };
    } catch (err) {
      return { ok: false, error: 'send_failed', message: err instanceof Error ? err.message : String(err) };
    }
  }

  async resolveJid(to) {
    const cleaned = String(to ?? '').trim();
    if (!cleaned) return undefined;
    const withoutPlus = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
    if (withoutPlus.includes('@')) return withoutPlus;
    const digits = withoutPlus.replace(/\D/g, '');
    const needle = withoutPlus.toLowerCase();
    for (const chat of this.chats.values()) {
      const contact = this.contacts.get(chat.jid);
      const name = chat.name ?? displayNameOf(contact) ?? digitsOf(chat.jid);
      if (name.toLowerCase() === needle) return chat.jid;
    }
    for (const contact of this.contacts.values()) {
      const phone = String(contact?.phoneNumber ?? '').replace(/\D/g, '');
      const idDigits = String(contact?.id ?? '').replace(/\D/g, '');
      if (phone === digits || idDigits === digits) return contact.id;
    }
    if (digits) return `${digits}@c.us`;
    return undefined;
  }
}

export async function createWhatsAppBridge(authFolder = DEFAULT_AUTH_FOLDER) {
  const { state, saveCreds } = await useMultiFileAuthState(authFolder);
  const bridge = new WhatsAppBridge(authFolder, state, saveCreds);
  bridge.connect();
  return bridge;
}
