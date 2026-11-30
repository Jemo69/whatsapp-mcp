import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const LIMIT = z.number().int().min(1).max(100).default(25);

export function registerWhatsAppTools(server, bridge) {
  server.registerTool(
    'whatsapp_status',
    {
      description:
        'Get WhatsApp connection status, the paired user, and whether a QR code is available for pairing.',
    },
    async () => {
      const status = bridge.getStatus();
      const content = [{ type: 'text', text: JSON.stringify(status) }];
      const qrPng = status.qrAvailable ? bridge.getQrPng() : undefined;
      if (qrPng) content.push({ type: 'image', data: qrPng, mimeType: 'image/png' });
      return { content };
    },
  );

  server.registerTool(
    'whatsapp_list_chats',
    {
      description: 'List recent WhatsApp chats, most recent first.',
      inputSchema: { limit: LIMIT },
    },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(bridge.listChats({ limit: args.limit })) }],
    }),
  );

  server.registerTool(
    'whatsapp_read_messages',
    {
      description: 'Read messages from a WhatsApp chat given its JID.',
      inputSchema: { jid: z.string().min(1), limit: LIMIT },
    },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(bridge.getMessages({ jid: args.jid, limit: args.limit })) }],
    }),
  );

  server.registerTool(
    'whatsapp_search_contacts',
    {
      description: 'Search cached WhatsApp contacts by name or phone number.',
      inputSchema: { q: z.string().min(1) },
    },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(bridge.searchContacts({ q: args.q })) }],
    }),
  );

  server.registerTool(
    'whatsapp_send_message',
    {
      description: 'Send a WhatsApp text message. The recipient `to` may be a phone number, a JID, or a cached chat name.',
      inputSchema: { to: z.string().min(1), text: z.string().min(1) },
    },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(bridge.sendMessage({ to: args.to, text: args.text })) }],
    }),
  );
}
