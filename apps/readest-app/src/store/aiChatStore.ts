import { create } from 'zustand';
import { AIConversation, AIMessage } from '@/services/ai/types';
import { aiStore } from '@/services/ai/storage/aiStore';

interface AIChatState {
  activeConversationId: string | null;
  conversations: AIConversation[];
  messages: AIMessage[];
  isLoadingHistory: boolean;
  currentBookHash: string | null;

  loadConversations: (bookHash: string) => Promise<void>;
  setActiveConversation: (id: string | null) => Promise<void>;
  createConversation: (bookHash: string, title: string) => Promise<string>;
  addMessage: (message: Omit<AIMessage, 'id' | 'createdAt'>) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  renameConversation: (id: string, title: string) => Promise<void>;
  clearActiveConversation: () => void;
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

// The same book can be opened again after sign-out or a local history clear.
// Its hash cannot tell an earlier request from one in the new session.
let chatSession = 0;

export function resetAIChatStore() {
  chatSession++;
  useAIChatStore.setState(useAIChatStore.getInitialState(), true);
}

export const useAIChatStore = create<AIChatState>((set, get) => ({
  activeConversationId: null,
  conversations: [],
  messages: [],
  isLoadingHistory: false,
  currentBookHash: null,

  loadConversations: async (bookHash: string) => {
    if (get().currentBookHash === bookHash && get().conversations.length > 0) {
      return;
    }
    const session = chatSession;
    set({ isLoadingHistory: true });
    try {
      const conversations = await aiStore.getConversations(bookHash);
      if (session !== chatSession) return;
      set({
        conversations,
        currentBookHash: bookHash,
        isLoadingHistory: false,
      });
    } catch {
      if (session !== chatSession) return;
      set({ isLoadingHistory: false });
    }
  },

  setActiveConversation: async (id: string | null) => {
    if (id === null) {
      set({ activeConversationId: null, messages: [] });
      return;
    }
    const session = chatSession;
    set({ isLoadingHistory: true });
    try {
      const messages = await aiStore.getMessages(id);
      if (session !== chatSession) return;
      set({
        activeConversationId: id,
        messages,
        isLoadingHistory: false,
      });
    } catch {
      if (session !== chatSession) return;
      set({ activeConversationId: id, messages: [], isLoadingHistory: false });
    }
  },

  createConversation: async (bookHash: string, title: string) => {
    const session = chatSession;
    const id = generateId();
    const now = Date.now();
    const conversation: AIConversation = {
      id,
      bookHash,
      title: title.slice(0, 50) || 'New conversation',
      createdAt: now,
      updatedAt: now,
    };
    await aiStore.saveConversation(conversation);
    if (session !== chatSession) return id;
    const conversations = await aiStore.getConversations(bookHash);
    if (session !== chatSession) return id;
    set({
      conversations,
      activeConversationId: id,
      messages: [],
      currentBookHash: bookHash,
    });
    return id;
  },

  addMessage: async (message: Omit<AIMessage, 'id' | 'createdAt'>) => {
    const session = chatSession;
    const id = generateId();
    const fullMessage: AIMessage = {
      ...message,
      id,
      createdAt: Date.now(),
    };
    await aiStore.saveMessage(fullMessage);
    if (session !== chatSession) return;

    // update conversation updatedAt
    const { activeConversationId, currentBookHash } = get();
    if (activeConversationId && currentBookHash) {
      const conversations = get().conversations;
      const conv = conversations.find((c) => c.id === activeConversationId);
      if (conv) {
        conv.updatedAt = Date.now();
        await aiStore.saveConversation(conv);
        if (session !== chatSession) return;
      }
    }

    set((state) => ({
      messages: [...state.messages, fullMessage],
    }));
  },

  deleteConversation: async (id: string) => {
    const session = chatSession;
    const { currentBookHash, activeConversationId } = get();
    await aiStore.deleteConversation(id);

    if (session === chatSession && currentBookHash) {
      const conversations = await aiStore.getConversations(currentBookHash);
      if (session !== chatSession) return;
      set({
        conversations,
        ...(activeConversationId === id ? { activeConversationId: null, messages: [] } : {}),
      });
    }
  },

  renameConversation: async (id: string, title: string) => {
    const session = chatSession;
    const { currentBookHash } = get();
    await aiStore.updateConversationTitle(id, title);

    if (session === chatSession && currentBookHash) {
      const conversations = await aiStore.getConversations(currentBookHash);
      if (session !== chatSession) return;
      set({ conversations });
    }
  },

  clearActiveConversation: () => {
    set({ activeConversationId: null, messages: [] });
  },
}));
