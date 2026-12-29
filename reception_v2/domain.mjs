import crypto from 'node:crypto';

export const TURN_WINDOW_MS = 800;
export const CARD_CLICK_ACK_TEXT = '看到您点击企微卡了，客服小姐姐会在企微里回复您，请留意消息～';

export const ConversationState = Object.freeze({
  CHATTING: 'chatting',
  WAITING_CONTACT: 'waiting_contact',
  CONTACT_OBTAINED: 'contact_obtained',
  NEEDS_HUMAN: 'needs_human',
  SEND_BLOCKED: 'send_blocked',
  STOPPED: 'stopped',
});

export const OutboxState = Object.freeze({
  PREPARED: 'prepared',
  SENDING: 'sending',
  SENT: 'sent',
  UNCERTAIN: 'uncertain',
  FAILED: 'failed',
});

export function normalizeText(value) {
  if (typeof value !== 'string') throw new TypeError('text_required');
  return value.normalize('NFC').replace(/\s+/g, ' ').replace(/\s*([，。！？；：、,.!?;:])\s*/g, '$1').trim();
}

export function contentHash(value) {
  return crypto.createHash('sha256').update(normalizeText(value)).digest('hex');
}

// A visible merchant answer can suppress a duplicate. It is never a receipt.
export function merchantAnswer(messages, sinceMs) {
  if (!Number.isFinite(sinceMs)) return null;
  return messages.find(m => m.direction === 'right' && !m.ai && !m.system &&
    ((m.type === 'TEXT' && m.text?.trim() && m.text.trim() !== CARD_CLICK_ACK_TEXT) ||
     ['IMAGE','VIDEO','FILE','AUDIO'].includes(m.type)) && Number.isFinite(m.platformTimeMs) &&
    m.platformTimeMs >= sinceMs) ?? null;
}
