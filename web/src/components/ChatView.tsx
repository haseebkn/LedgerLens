import { useEffect, useMemo, useRef, useState } from "react";
import { chatStream, MAX_MESSAGE_CHARS, useAgentChat, type ChatMessage } from "../hooks/useAgentChat.js";
import { MessageBubble } from "./MessageBubble.js";
import { SourceDrawerProvider } from "./SourceDrawer.js";

const SUGGESTIONS = [
  "How much did I spend on Food and Drink?",
  "What's my current cash balance?",
  "Did I go rock climbing recently?",
  "Should I buy more AAPL?",
];
const ADVISOR_SUGGESTIONS = [
  "Which clients hold MSFT?",
  "Prepare a portfolio review for Priya Nair.",
  "What did Priya discuss in her recent meetings?",
];

export function ChatView({ threadId, initialMessages, onCompleted }: {
  threadId?: string;
  initialMessages?: ChatMessage[];
  onCompleted?: () => void;
} = {}) {
  const stream = useMemo(() => chatStream(threadId), [threadId]);
  const { messages, isStreaming, send, stop, updateProposal } = useAgentChat(stream, initialMessages, onCompleted);
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const follow = useRef(true);
  const last = messages.at(-1);
  const question = messages.at(-2)?.content;

  useEffect(() => {
    if (follow.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [messages]);

  const submit = (text: string, retry = false) => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming) return;
    setInput("");
    inputRef.current?.focus();
    void send(trimmed, retry);
  };

  const followUps = last?.status === "done"
    ? last.proposals?.length
      ? ["What evidence supports this proposal?", "What would change if I approve it?"]
      : threadId
        ? ["Which records support this answer?", "What else should I review for this client?"]
        : ["Which records support this answer?", "Can you break that down by month?"]
    : [];

  return (
    <SourceDrawerProvider>
      <div className="chat-view">
        <div className="chat-scroll" ref={scrollRef} role="log" aria-label="Conversation" aria-live="polite"
          onScroll={(event) => {
            const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
            follow.current = scrollHeight - scrollTop - clientHeight < 64;
          }}
        >
          {messages.length === 0 && (
            <div className="chat-empty">
              <p>{threadId ? "Ask about client activity, holdings, or portfolio reviews." : "Ask about your transactions, calendar events, or account balance."}</p>
              <div className="suggestion-row">
                {(threadId ? ADVISOR_SUGGESTIONS : SUGGESTIONS).map((suggestion) => (
                  <button type="button" key={suggestion} className="suggestion-chip" onClick={() => submit(suggestion)}>
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((message) => (
            <MessageBubble key={message.id} message={message} onProposalUpdated={updateProposal}
              onRetry={message === last && question && !isStreaming ? () => submit(question, true) : undefined} />
          ))}
          {followUps.length > 0 && (
            <div className="suggestion-row">
              {followUps.map((suggestion) => (
                <button type="button" key={suggestion} className="suggestion-chip" onClick={() => submit(suggestion)}>
                  {suggestion}
                </button>
              ))}
            </div>
          )}
        </div>

        <form className="chat-input-row" onSubmit={(event) => { event.preventDefault(); submit(input); }}>
          <input
            ref={inputRef}
            className="chat-input"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={threadId ? "Ask about your clients." : "Ask about your finances."}
            readOnly={isStreaming}
            aria-label="Message"
            maxLength={MAX_MESSAGE_CHARS}
          />
          {isStreaming ? (
            <button type="button" className="chat-send" onClick={() => { stop(); inputRef.current?.focus(); }}>Stop</button>
          ) : (
            <button type="submit" className="chat-send" disabled={!input.trim()}>Send</button>
          )}
        </form>
      </div>
    </SourceDrawerProvider>
  );
}
