// The auth-scoped session singleton. Features read the controller through
// getChat() -- never a local mirror -- so handleAuthFailure() can never leave
// one wired to a dead socket.
import type { ChatController } from "./chat/chat.ts";

let token: string | null = null;
let chat: ChatController | null = null;

export function getToken(): string | null {
  return token;
}

export function setToken(next: string | null): void {
  token = next;
}

export function getChat(): ChatController | null {
  return chat;
}

export function setChat(next: ChatController | null): void {
  chat = next;
}
