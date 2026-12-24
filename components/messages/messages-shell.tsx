'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { Conversation, Message } from '@/lib/types';
import MessagesInbox from './messages-inbox';
import ChatWindow from './chat-window';
import { useRealtimeChat, MessageUpdatePayload } from './use-realtime-chat';

interface MessagesShellProps {
  initialConversations: Conversation[];
  selectedConversationId?: string;
  initialMessages?: Message[];
  initialConversation?: Conversation;
  currentUserId: string;
  currentUserName: string;
}

export default function MessagesShell({
  initialConversations,
  selectedConversationId,
  initialMessages: initialMessagesProp = [],
  initialConversation,
  currentUserId,
  currentUserName,
}: MessagesShellProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [conversations, setConversations] = useState<Conversation[]>(() => {
    if (initialConversation && !initialConversations.some((c) => c.id === initialConversation.id)) {
      return [initialConversation, ...initialConversations];
    }
    return initialConversations;
  });
  const [activeConversationId, setActiveConversationId] = useState<string | undefined>(
    selectedConversationId
  );
  const [activeConversation, setActiveConversation] = useState<Conversation | undefined>(
    initialConversation || initialConversations.find((c) => c.id === selectedConversationId)
  );

  const [initialMessages, setInitialMessages] = useState<Message[]>(initialMessagesProp);
  const [isLoadingMessages, setIsLoadingMessages] = useState<boolean>(
    Boolean(selectedConversationId && initialMessagesProp.length === 0 && !initialConversation)
  );
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);

  const initialLoadHandledRef = useRef<boolean>(
    Boolean(initialConversation && initialConversation.id === selectedConversationId && initialMessagesProp.length > 0)
  );

  const activeConversationIdRef = useRef<string | undefined>(activeConversationId);
  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  // Reset optimistic activeConversationId when returning to /messages (e.g. via Next.js <Activity> restore or browser Back)
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    if (pathname === '/messages' && !selectedConversationId) {
      setActiveConversationId(undefined);
      setActiveConversation(undefined);
    }
  }

  // Sync active conversation during render when prop changes
  const [prevSelectedId, setPrevSelectedId] = useState(selectedConversationId);
  if (prevSelectedId !== selectedConversationId) {
    setPrevSelectedId(selectedConversationId);
    setActiveConversationId(selectedConversationId);
    if (selectedConversationId) {
      const found = conversations.find((c) => c.id === selectedConversationId);
      if (found) {
        setActiveConversation(found);
      }
      setIsLoadingMessages(initialMessagesProp.length === 0);
    } else {
      setActiveConversation(undefined);
      setInitialMessages([]);
      setIsLoadingMessages(false);
    }
  }

  // Find other conversations with the same participant (e.g. multiple jobs/contracts with Jimmy tenzin)
  const relatedConversations = React.useMemo(() => {
    if (!activeConversation?.otherParticipant?.userId) return [];
    const otherUserId = activeConversation.otherParticipant.userId;
    return conversations.filter(
      (c) => c.otherParticipant?.userId === otherUserId
    );
  }, [conversations, activeConversation]);

  // Memoized onMessageReceived callback for inbox synchronization
  const handleIncomingMessage = useCallback(
    (newMsg: Message) => {
      // If we are currently actively viewing this conversation, mark as read
      if (activeConversationId === newMsg.conversationId) {
        fetch(`/api/messages/${newMsg.conversationId}/read`, { method: 'POST' })
          .then(() => {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('workspace:unread-messages-refresh'));
            }
          })
          .catch(() => {});
      } else {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('workspace:unread-messages-refresh'));
        }
      }

      // Update conversations inbox preview and ordering
      setConversations((prev) => {
        const convIndex = prev.findIndex((c) => c.id === newMsg.conversationId);
        if (convIndex === -1) return prev;

        const target = prev[convIndex];
        const isCurrentActive = activeConversationId === newMsg.conversationId;
        const isFromMe = newMsg.senderId === currentUserId;

        const updated: Conversation = {
          ...target,
          lastMessageAt: newMsg.createdAt,
          lastMessage: newMsg,
          unreadCount: isCurrentActive || isFromMe ? 0 : target.unreadCount + 1,
        };

        const others = prev.filter((_, idx) => idx !== convIndex);
        return [updated, ...others];
      });
    },
    [activeConversationId, currentUserId]
  );

  // Sync inbox sidebar preview when a message is edited or deleted
  const handleMessageUpdated = useCallback((update: MessageUpdatePayload) => {
    const isDeleted = Boolean(update.deletedAt);
    setConversations((prev) =>
      prev.map((c) => {
        if (c.id === update.conversationId && c.lastMessage?.id === update.id) {
          return {
            ...c,
            lastMessage: {
              ...c.lastMessage,
              content: isDeleted ? 'This message was deleted' : update.content,
              editedAt: isDeleted ? c.lastMessage.editedAt : (update.editedAt ?? c.lastMessage.editedAt),
              deletedAt: update.deletedAt ?? null,
              attachmentPath: isDeleted ? null : c.lastMessage.attachmentPath,
            },
          };
        }
        return c;
      })
    );
  }, []);

  // Hook for Supabase Realtime channel (Postgres changes, typing, presence)
  const {
    messages,
    isTyping,
    typingUser,
    isUserOnline,
    otherParticipantLastRead,
    sendTypingStatus,
    broadcastMessage,
    broadcastMessageUpdate,
    addOptimisticMessage,
    replaceOptimisticMessage,
    removeOptimisticMessage,
    setMessages,
  } = useRealtimeChat({
    conversationId: activeConversationId || '',
    initialMessages,
    conversation: activeConversation,
    currentUserId,
    currentUserName,
    onMessageReceived: handleIncomingMessage,
    onMessageUpdated: handleMessageUpdated,
  });

  // Fetch messages and mark as read when active conversation changes
  useEffect(() => {
    if (!activeConversationId) return;

    let isCancelled = false;

    async function loadConversationData() {
      try {
        const isAlreadyLoaded = initialLoadHandledRef.current && activeConversationId === selectedConversationId;
        initialLoadHandledRef.current = false;

        const promises: Promise<Response>[] = [
          fetch(`/api/messages/${activeConversationId}/read`, { method: 'POST' }),
        ];
        if (!isAlreadyLoaded) {
          setIsLoadingMessages(true);
          setMessages([]);
          promises.unshift(fetch(`/api/messages/${activeConversationId}?limit=40`));
        }

        const responses = await Promise.all(promises);
        const messagesRes = !isAlreadyLoaded ? responses[0] : null;
        const readRes = !isAlreadyLoaded ? responses[1] : responses[0];

        if (messagesRes && messagesRes.ok && !isCancelled) {
          const data = await messagesRes.json();
          if (data.conversation) {
            setActiveConversation(data.conversation);
          }
          if (Array.isArray(data.messages)) {
            setInitialMessages(data.messages);
          }
          setHasMore(Boolean(data.hasMore));
          setNextCursor(data.nextCursor || null);
        }

        // Reset unread count locally for this conversation
        if (readRes && readRes.ok && !isCancelled) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === activeConversationId ? { ...c, unreadCount: 0 } : c
            )
          );
        }
      } catch (err) {
        console.warn('Error loading conversation messages:', err);
      } finally {
        if (!isCancelled) {
          setIsLoadingMessages(false);
        }
      }
    }

    loadConversationData();

    return () => {
      isCancelled = true;
    };
  }, [activeConversationId, selectedConversationId, setMessages]);

  // Background polling and focus sync for conversation sidebar list
  useEffect(() => {
    let isCancelled = false;

    const syncConversations = async () => {
      try {
        const res = await fetch('/api/messages', {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache' },
        });
        if (res.ok && !isCancelled) {
          const data = await res.json();
          if (Array.isArray(data.conversations)) {
            const currentActiveId = activeConversationIdRef.current;
            const sanitized = data.conversations.map((c: Conversation) =>
              c.id === currentActiveId ? { ...c, unreadCount: 0 } : c
            );
            setConversations((prev) => {
              if (prev.length === sanitized.length) {
                let hasChanges = false;
                for (let i = 0; i < prev.length; i++) {
                  const p = prev[i];
                  const d = sanitized[i];
                  if (
                    p.id !== d.id ||
                    p.unreadCount !== d.unreadCount ||
                    p.lastMessageAt !== d.lastMessageAt ||
                    p.lastMessage?.content !== d.lastMessage?.content ||
                    p.lastMessage?.editedAt !== d.lastMessage?.editedAt ||
                    p.lastMessage?.deletedAt !== d.lastMessage?.deletedAt
                  ) {
                    hasChanges = true;
                    break;
                  }
                }
                if (!hasChanges) return prev;
              }
              return sanitized;
            });
          }
        }
      } catch {
        // non-blocking
      }
    };

    const interval = setInterval(syncConversations, 4000);
    const onFocus = () => syncConversations();
    window.addEventListener('focus', onFocus);

    return () => {
      isCancelled = true;
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  // Handle selecting a conversation
  const handleSelectConversation = useCallback(
    (conversationId: string) => {
      if (conversationId === activeConversationId) return;
      setActiveConversationId(conversationId);
      setIsLoadingMessages(true);
      const found = conversations.find((c) => c.id === conversationId);
      if (found) {
        setActiveConversation(found);
      }
      router.push(`/messages/${conversationId}`);
    },
    [activeConversationId, conversations, router]
  );

  // Handle returning to inbox list on mobile
  const handleBackToInbox = useCallback(() => {
    setActiveConversationId(undefined);
    setActiveConversation(undefined);
    router.push('/messages');
  }, [router]);

  // Load earlier messages with cursor
  const handleLoadEarlier = useCallback(async () => {
    if (!activeConversationId || !nextCursor || isLoadingEarlier) return;

    setIsLoadingEarlier(true);
    try {
      const res = await fetch(
        `/api/messages/${activeConversationId}?limit=40&before=${encodeURIComponent(nextCursor)}`
      );
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.messages) && data.messages.length > 0) {
          setMessages((prev) => [...data.messages, ...prev]);
        }
        setHasMore(Boolean(data.hasMore));
        setNextCursor(data.nextCursor || null);
      }
    } catch (err) {
      console.warn('Error loading earlier messages:', err);
    } finally {
      setIsLoadingEarlier(false);
    }
  }, [activeConversationId, nextCursor, isLoadingEarlier, setMessages]);

  // Send message with optimistic update
  const handleSendMessage = useCallback(
    async (
      content: string,
      attachment?: { path: string; name: string; size: number; type: string }
    ) => {
      if (!activeConversationId) return;

      const messageType = attachment
        ? attachment.type.startsWith('image/')
          ? 'image'
          : 'file'
        : 'text';

      // 1. Optimistic Add
      const tempId = addOptimisticMessage({
        content,
        messageType,
        attachmentPath: attachment?.path || null,
        attachmentName: attachment?.name || null,
        attachmentSize: attachment?.size || null,
        attachmentType: attachment?.type || null,
      });

      try {
        const res = await fetch(`/api/messages/${activeConversationId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content,
            messageType,
            attachmentPath: attachment?.path,
            attachmentName: attachment?.name,
            attachmentSize: attachment?.size,
            attachmentType: attachment?.type,
          }),
        });

        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || 'Failed to send message');
        }

        // 2. Reconcile with server response
        replaceOptimisticMessage(tempId, data.message);

        // Broadcast confirmed message to other participants instantly over WebSocket
        if (data.message) {
          broadcastMessage(data.message);
        }

        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('workspace:unread-messages-refresh'));
        }

        // 3. Update conversation preview
        setConversations((prev) => {
          const convIndex = prev.findIndex((c) => c.id === activeConversationId);
          if (convIndex === -1) return prev;

          const target = prev[convIndex];
          const updated: Conversation = {
            ...target,
            lastMessageAt: data.message.createdAt,
            lastMessage: data.message,
            unreadCount: 0,
          };
          const others = prev.filter((_, idx) => idx !== convIndex);
          return [updated, ...others];
        });
      } catch (err: unknown) {
        removeOptimisticMessage(tempId);
        throw err;
      }
    },
    [activeConversationId, addOptimisticMessage, replaceOptimisticMessage, removeOptimisticMessage, broadcastMessage]
  );

  // Edit message
  const handleEditMessage = useCallback(
    async (messageId: string, newContent: string) => {
      if (!activeConversationId) return;

      const res = await fetch(`/api/messages/${activeConversationId}/${messageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: newContent }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to edit message');
      }

      const updatedContent: string = data.content ?? newContent;
      const editedAt: string = data.editedAt ?? new Date().toISOString();
      const updatedAt: string = data.updatedAt ?? new Date().toISOString();

      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId ? { ...m, content: updatedContent, editedAt, updatedAt } : m
        )
      );

      const updatePayload: MessageUpdatePayload = {
        id: messageId,
        conversationId: activeConversationId,
        content: updatedContent,
        editedAt,
        updatedAt,
      };
      broadcastMessageUpdate(updatePayload);
      handleMessageUpdated(updatePayload);
    },
    [activeConversationId, setMessages, broadcastMessageUpdate, handleMessageUpdated]
  );

  // Delete message
  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      if (!activeConversationId) return;

      const res = await fetch(`/api/messages/${activeConversationId}/${messageId}`, {
        method: 'DELETE',
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to delete message');
      }

      const deletedAt: string = data.deletedAt ?? new Date().toISOString();
      const updatedAt: string = data.updatedAt ?? deletedAt;

      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                content: 'This message was deleted',
                deletedAt,
                updatedAt,
                attachmentPath: null,
                attachmentName: null,
                attachmentSize: null,
                attachmentType: null,
                attachmentUrl: null,
              }
            : m
        )
      );

      const updatePayload: MessageUpdatePayload = {
        id: messageId,
        conversationId: activeConversationId,
        content: 'This message was deleted',
        deletedAt,
        updatedAt,
      };
      broadcastMessageUpdate(updatePayload);
      handleMessageUpdated(updatePayload);
    },
    [activeConversationId, setMessages, broadcastMessageUpdate, handleMessageUpdated]
  );

  return (
    <div className="w-full h-[calc(100vh-65px)] bg-white flex overflow-hidden border-t border-[#e4ebe4]">
      {/* LEFT PANEL: Conversation Inbox
          On mobile (< md), hide inbox if activeConversationId is present.
          On desktop (>= md), inbox is always visible with fixed 360px-380px width. */}
      <div
        className={`w-full md:w-[340px] lg:w-[360px] shrink-0 h-full ${
          activeConversationId ? 'hidden md:block' : 'block'
        }`}
      >
        <MessagesInbox
          conversations={conversations}
          activeConversationId={activeConversationId}
          onSelectConversation={handleSelectConversation}
          isUserOnline={isUserOnline}
        />
      </div>

      {/* RIGHT PANEL: Chat Window
          On mobile (< md), show chat window only if activeConversationId is selected.
          On desktop (>= md), always show chat window (or empty state if none selected). */}
      <div
        className={`flex-1 h-full flex flex-col ${
          !activeConversationId ? 'hidden md:flex' : 'flex'
        }`}
      >
        <ChatWindow
          conversation={activeConversation}
          messages={messages}
          currentUserId={currentUserId}
          isTyping={isTyping}
          typingUser={typingUser}
          isOnline={isUserOnline(activeConversation?.otherParticipant?.userId)}
          otherParticipantLastRead={otherParticipantLastRead}
          onSendMessage={handleSendMessage}
          onEditMessage={handleEditMessage}
          onDeleteMessage={handleDeleteMessage}
          onTyping={sendTypingStatus}
          onBackToInbox={handleBackToInbox}
          hasMore={hasMore}
          onLoadEarlier={handleLoadEarlier}
          isLoadingEarlier={isLoadingEarlier}
          isLoadingMessages={isLoadingMessages}
          relatedConversations={relatedConversations}
          onSelectConversation={handleSelectConversation}
        />
      </div>
    </div>
  );
}
