import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, errorMessage } from "../lib/api.js";
import { ChatView } from "./ChatView.js";
import { restoreMessage, type SavedMessage } from "../hooks/useAgentChat.js";

interface Thread {
  id: string;
  title: string;
}

interface Conversation extends Thread {
  messages: SavedMessage[];
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(path, init);
  if (!response.ok) throw new Error(await errorMessage(response, "Could not load saved conversations."));
  return response.json() as Promise<T>;
}

const threadInUrl = () => new URLSearchParams(window.location.search).get("thread");

export function ThreadedChat() {
  const [selected, setSelected] = useState(threadInUrl);
  // Mirrors `selected` for the popstate listener, which is registered once.
  const selectedRef = useRef(selected);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [view, setView] = useState<Conversation | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<{ id: string; message: string } | null>(null);
  const [creating, setCreating] = useState(false);

  // A conversation fetched for an earlier selection must not mount the chat:
  // useAgentChat reads its messages only once, so returning to a thread via
  // Back/Forward would otherwise show it without the turns saved since.
  function choose(id: string | null) {
    if (id === selectedRef.current) return;
    selectedRef.current = id;
    setView(null);
    setSelected(id);
  }

  const refreshList = useCallback((signal?: AbortSignal) => {
    void request<{ threads: Thread[] }>("/api/threads", { signal }).then((result) => {
      setThreads(result.threads);
      setListError(null);
    }).catch((error: Error) => {
      if (!signal?.aborted) setListError(error.message);
    });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    refreshList(controller.signal);
    const fromHistory = () => choose(threadInUrl());
    window.addEventListener("popstate", fromHistory);
    return () => {
      controller.abort();
      window.removeEventListener("popstate", fromHistory);
    };
  }, [refreshList]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    void request<Conversation>(`/api/threads/${encodeURIComponent(selected)}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setDetailError(null);
        setView(result);
      })
      .catch((error: Error) => { if (!controller.signal.aborted) setDetailError({ id: selected, message: error.message }); });
    return () => controller.abort();
  }, [selected]);

  function select(id: string) {
    if (id === selected) return;
    const url = new URL(window.location.href);
    url.searchParams.set("thread", id);
    window.history.pushState(null, "", url);
    choose(id);
  }

  async function start() {
    setCreating(true);
    try {
      const thread = await request<Thread>("/api/threads", { method: "POST" });
      select(thread.id);
      refreshList();
    } catch (error) {
      setListError(error instanceof Error ? error.message : "Could not start a conversation.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="threads-layout">
      <aside className="thread-sidebar" aria-label="Saved conversations">
        <button type="button" className="suggestion-chip" onClick={() => void start()} disabled={creating}>New conversation</button>
        {listError && <p role="status">{listError}</p>}
        <ul className="thread-list">
          {threads.map((thread) => (
            <li key={thread.id}>
              <button type="button" aria-current={selected === thread.id ? "true" : undefined}
                aria-label={`Open saved conversation ${thread.title}`} onClick={() => select(thread.id)}>{thread.title}</button>
            </li>
          ))}
        </ul>
      </aside>
      {selected && view?.id === selected
        ? <ChatView key={selected} threadId={selected} onCompleted={refreshList}
            initialMessages={view.messages.map(restoreMessage)} />
        : <p className="empty-state" role="status">{detailError?.id === selected && detailError ? detailError.message : selected ? "Loading conversation." : "Start a conversation to ask about your clients."}</p>}
    </div>
  );
}
