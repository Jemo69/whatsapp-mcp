import QRCode from 'qrcode';
import { makeWASocket, useMultiFileAuthState } from '@whiskeysockets/baileys';
import type {
  AuthenticationState,
  Chat,
  Contact,
  WAMessage,
  WASocket,
} from '@whiskeysockets/baileys';

const DEFAULT_AUTH_FOLDER = './auth';
const DEFAULT_LIMIT = 25;

type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>;

export interface ChatSummary {
  jid: string;
  name?: string;
  lastMessage?: string;
  lastMessageTimestamp: number;
  unreadCount: number;
}

export interface StoredMessage {
  messageId?: string;
  fromMe: boolean;
  from: string;
  text: string;
  timestamp: number;
}

export interface BridgeStatus {
  connected: boolean;
  user: { id: string | undefined; name: string | undefined } | null;
  qrAvailable: boolean;
  qr?: string;
}

export type SendResult =
  | { ok: true; messageId: string | null }
  | { ok: false; error: string; to?: string; connected?: string; message?: string };

function digitsOf(jid: unknown): string {
  return String(jid ?? '').split('@')[0]?.replace(/\D/g, '') ?? '';
}

function displayNameOf(contact: Contact | undefined): string | undefined {
  if (!contact) return undefined;
  return contact.name ?? contact.notify ?? contact.id;
}

function messageText(message: WAMessage): string {
  const content = message.message;
  if (!content) return '';
  const text =
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption;
  return typeof text === 'string' ? text : '';
}

function chatEntry(chat: Chat): ChatSummary {
  return {
    jid: chat.id ?? '',
    name: chat.name ?? undefined,
    lastMessage: undefined,
    lastMessageTimestamp: Number(chat.lastMsgTimestamp ?? chat.lastMessageRecvTimestamp ?? 0),
    unreadCount: chat.unreadCount ?? 0,
  };
}

function makeQuietLogger(): BaileysLogger {
  const logger: BaileysLogger = {
    level: 'error',
    child: () => logger,
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: (obj: unknown) => {
      console.error('[baileys:warn]', obj);
    },
    error: (obj: unknown) => {
      console.error('[baileys:error]', obj);
    },
  };
  return logger;
}

export class WhatsAppBridge {
  readonly authFolder: string;
  private readonly state: AuthenticationState;
  private readonly saveCreds: () => Promise<void>;
  private sock: WASocket | null = null;
  private connection = 'closed';
  private qr: string | undefined;
  private qrPng: string | undefined;
  private user: Contact | undefined;
  private readonly chats = new Map<string, ChatSummary>();
  private readonly contacts = new Map<string, Contact>();
  private readonly messagesByChat = new Map<string, StoredMessage[]>();

  constructor(authFolder: string, state: AuthenticationState, saveCreds: () => Promise<void>) {
    this.authFolder = authFolder;
    this.state = state;
    this.saveCreds = saveCreds;
  }

  connect(): void {
    const sock = makeWASocket({ auth: this.state, logger: makeQuietLogger() });
    this.sock = sock;

    sock.ev.on('connection.update', (update) => {
      if (update.connection) this.connection = update.connection;
      if (update.qr) {
        this.qr = update.qr;
        void this.renderQr(update.qr);
      }
      if (update.connection === 'open') this.user = sock.user;
    });
    sock.ev.on('creds.update', (creds) => {
      if (creds.me) {
        this.user = creds.me;
        void this.saveCreds().catch(() => {});
      }
    });
    sock.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
      for (const chat of chats ?? []) this.chats.set(chat.id ?? '', chatEntry(chat));
      for (const contact of contacts ?? []) this.contacts.set(contact.id, contact);
      for (const message of messages ?? []) this.ingestMessage(message);
    });
    sock.ev.on('chats.upsert', (chats) => {
      for (const chat of chats ?? []) this.chats.set(chat.id ?? '', chatEntry(chat));
    });
    sock.ev.on('chats.update', (updates) => {
      for (const chat of updates ?? []) {
        if (!chat.id) continue;
        const existing = this.chats.get(chat.id);
        if (existing) {
          this.chats.set(chat.id, {
            ...existing,
            ...chat,
            jid: chat.id,
            name: chat.name ?? existing.name,
            unreadCount: chat.unreadCount ?? existing.unreadCount,
          });
        }
      }
    });
    sock.ev.on('contacts.upsert', (contacts) => {
      for (const contact of contacts ?? []) this.contacts.set(contact.id, contact);
    });
    sock.ev.on('contacts.update', (contacts) => {
      for (const contact of contacts ?? []) {
        if (!contact.id) continue;
        const existing = this.contacts.get(contact.id);
        this.contacts.set(contact.id, { ...(existing ?? { id: contact.id }), ...contact, id: contact.id });
      }
    });
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const message of messages ?? []) this.ingestMessage(message);
    });
  }

  private async renderQr(qr: string): Promise<void> {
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

  getQrPng(): string | undefined {
    return this.qrPng;
  }

  private ingestMessage(message: WAMessage): void {
    const jid = message.key?.remoteJid;
    if (!jid) return;
    const timestamp = Number(message.messageTimestamp ?? 0);
    const text = messageText(message);
    let entry = this.chats.get(jid);
    if (!entry) {
      entry = {
        jid,
        name: undefined,
        lastMessage: undefined,
        lastMessageTimestamp: 0,
        unreadCount: 0,
      };
      this.chats.set(jid, entry);
    }
    entry.lastMessage = text;
    entry.lastMessageTimestamp = Math.max(entry.lastMessageTimestamp ?? 0, timestamp);
    const messages = this.messagesByChat.get(jid) ?? [];
    messages.push({
      messageId: message.key?.id ?? undefined,
      fromMe: message.key?.fromMe ?? false,
      from: message.key?.participant ?? (message.key?.fromMe ? (this.user?.id ?? jid) : jid),
      text,
      timestamp,
    });
    this.messagesByChat.set(jid, messages);
  }

  getStatus(): BridgeStatus {
    const connected = this.connection === 'open';
    const qrAvailable = !connected && Boolean(this.qr);
    return {
      connected,
      user: connected ? { id: this.user?.id, name: this.user?.name } : null,
      qrAvailable,
      ...(qrAvailable && this.qr ? { qr: this.qr } : {}),
    };
  }

  listChats({ limit = DEFAULT_LIMIT }: { limit?: number } = {}): {
    chats: { jid: string; name: string; lastMessage?: string; timestamp: number; unreadCount: number }[];
  } {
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

  getMessages({ jid, limit = DEFAULT_LIMIT }: { jid: string; limit?: number }): {
    messages: { messageId?: string; from: string; fromMe: boolean; text: string; timestamp: number }[];
  } {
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

  searchContacts({ q }: { q: string }): { contacts: { jid: string; name: string }[] } {
    const needle = q.trim().toLowerCase();
    const contacts = [...this.contacts.values()].filter((contact) => {
      const name = String(contact.name ?? contact.notify ?? '').toLowerCase();
      const idDigits = String(contact.id ?? '').replace(/\D/g, '');
      return name.includes(needle) || idDigits.includes(needle);
    });
    return {
      contacts: contacts.slice(0, 50).map((contact) => ({
        jid: contact.id,
        name: contact.name ?? contact.notify ?? digitsOf(contact.id),
      })),
    };
  }

  async sendMessage({ to, text }: { to: string; text: string }): Promise<SendResult> {
    const jid = await this.resolveJid(to);
    if (!jid) return { ok: false, error: 'unknown_recipient', to };
    if (this.connection !== 'open' || !this.sock) {
      return { ok: false, error: 'not_connected', connected: this.connection };
    }
    try {
      const sent = await this.sock.sendMessage(jid, { text });
      return { ok: true, messageId: sent?.key?.id ?? null };
    } catch (err) {
      return { ok: false, error: 'send_failed', message: err instanceof Error ? err.message : String(err) };
    }
  }

  async resolveJid(to: string): Promise<string | undefined> {
    const cleaned = to.trim();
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
      const idDigits = String(contact.id ?? '').replace(/\D/g, '');
      if (digits && idDigits === digits) return contact.id;
    }
    if (digits) return `${digits}@s.whatsapp.net`;
    return undefined;
  }
}

export async function createWhatsAppBridge(authFolder: string = DEFAULT_AUTH_FOLDER): Promise<WhatsAppBridge> {
  const { state, saveCreds } = await useMultiFileAuthState(authFolder);
  const bridge = new WhatsAppBridge(authFolder, state, saveCreds);
  bridge.connect();
  return bridge;
}
