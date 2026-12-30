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

export function ChatView({ threadId, initialMessages, onCompleted, portfolioQuestions }: {
  portfolioQuestions?: string[];
  threadId?: string;
  initialMessages?: ChatMessage[];
  onCompleted?: () => void;
} = {}) {
  const stream = useMemo(() => chatStream(threadId, !!portfolioQuestions), [threadId, portfolioQuestions]);
  const { messages, isStreaming, send, stop, updateProposal } = useAgentChat(stream, initialMessages, onCompleted);
  const [input, setInput] = useState("");
  const composer = useRef<HTMLInputElement>(null);
  const focusAfterStop = useRef(false);
  useEffect(() => {
    if (!isStreaming && focusAfterStop.current) {
      focusAfterStop.current = false;
      composer.current?.focus();
    }
  }, [isStreaming]);

  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const submit = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming) return;
    setInput("");
    void send(trimmed);
  };

  return (
    <SourceDrawerProvider>
    <div className="chat-view">
      <div className="chat-scroll" role="log" aria-label="Conversation" aria-live="polite" aria-busy={isStreaming}>
        {portfolioQuestions && <p className="muted">Synthetic advisor records · Predefined queries · No live AI</p>}
        {messages.length === 0 && !portfolioQuestions && (
          <div className="chat-empty">
            <p>{threadId ? "Ask about client activity, holdings, or portfolio reviews." : "Ask about your transactions, calendar events, or account balance."}</p>
            <div className="suggestion-row">
              {(threadId ? ADVISOR_SUGGESTIONS : SUGGESTIONS).map((s) => (
                <button key={s} className="suggestion-chip" onClick={() => submit(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) => (
          <MessageBubble key={m.id} message={m} onProposalUpdated={updateProposal} />
        ))}
        <div ref={bottomRef} />
      </div>

      {portfolioQuestions ? (
        <div className="chat-input-row suggestion-row">
          {portfolioQuestions.map(question => (
            <button key={question} className="suggestion-chip" disabled={isStreaming}
              onClick={() => submit(question)}>{question}</button>
          ))}
        </div>
      ) : <form
        className="chat-input-row"
        onSubmit={(e) => {
          e.preventDefault();
          submit(input);
        }}
      >
        <input
          ref={composer}
          className="chat-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={threadId ? "Ask about your clients…" : "Ask about your finances…"}
          disabled={isStreaming}
          aria-label="Message"
          maxLength={MAX_MESSAGE_CHARS}
        />
        {isStreaming ? (
          <button type="button" className="chat-send" onClick={() => { focusAfterStop.current = true; stop(); }}>Stop</button>
        ) : (
          <button type="submit" className="chat-send" disabled={!input.trim()}>Send</button>
        )}
      </form>}
    </div>
    </SourceDrawerProvider>
  );
}
