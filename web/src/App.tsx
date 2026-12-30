import { useEffect, useState, useSyncExternalStore } from "react";
import { ChatView } from "./components/ChatView.js";
import { ThreadedChat } from "./components/ThreadedChat.js";
import { ProposalDecisionsProvider } from "./components/ProposalDecisions.js";
import { MetricsView } from "./components/MetricsView.js";
import { ProposalsAuditView } from "./components/ProposalsAuditView.js";
import { EvalsView } from "./components/EvalsView.js";
import { SignIn } from "./components/SignIn.js";
import { fetchAuthConfig, getSession, onSessionChange, setSession, type AuthConfig } from "./lib/api.js";
import "./App.css";

type Tab = "chat" | "metrics" | "proposals" | "evals";

const TABS: { id: Tab; label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "metrics", label: "Metrics" },
  { id: "proposals", label: "Proposals" },
  { id: "evals", label: "Evals" },
];

function useSignedIn(): boolean {
  return useSyncExternalStore(onSessionChange, () => getSession() !== null, () => false);
}

export default function App() {
  // undefined while loading; null when the settings could not be loaded.
  const [config, setConfig] = useState<AuthConfig | null | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const signedIn = useSignedIn();

  useEffect(() => {
    let live = true;
    void fetchAuthConfig().then((c) => live && setConfig(c));
    return () => { live = false; };
  }, [attempt]);

  if (config === undefined) return <p className="empty-state" role="status">Loading…</p>;
  if (config === null) return (
    // Which chat to show depends on the server's mode, so wait for it rather
    // than guess: personal chat on an advisor server sends history it refuses.
    <div className="empty-state">
      <p role="alert">LedgerLens could not reach the server to load its settings.</p>
      <button type="button" className="link-button" onClick={() => { setConfig(undefined); setAttempt((n) => n + 1); }}>
        Retry
      </button>
    </div>
  );
  if (config.authRequired && !signedIn) return <SignIn demoAvailable={config.demoAvailable} portfolio={!!config.portfolioQuestions} />;
  if (config.portfolioQuestions) return (
    <ProposalDecisionsProvider>
      <div className="app-shell">
        <header className="app-header">
          <div className="app-title">Ledger<span className="app-title-accent">Lens</span></div>
          <span>Guided demo</span>
          {config.authRequired && <button type="button" className="link-button" onClick={() => setSession(null)}>Sign out</button>}
        </header>
        <main className="app-main">
          <div className="app-panel"><ChatView portfolioQuestions={config.portfolioQuestions} /></div>
        </main>
      </div>
    </ProposalDecisionsProvider>
  );
  return (
    <ProposalDecisionsProvider>
      <Workspace canSignOut={config.authRequired} advisorMode={config.advisorMode ?? false} />
    </ProposalDecisionsProvider>
  );
}

function Workspace({ canSignOut, advisorMode }: { canSignOut: boolean; advisorMode: boolean }) {
  const [tab, setTab] = useState<Tab>("chat");

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-title">
          Ledger<span className="app-title-accent">Lens</span>
        </div>
        <nav className="app-tabs" role="tablist" aria-label="Workspace views">
          {TABS.map((t, index) => (
            <button
              key={t.id}
              role="tab"
              id={`tab-${t.id}`}
              aria-controls={`panel-${t.id}`}
              aria-selected={tab === t.id}
              tabIndex={tab === t.id ? 0 : -1}
              className={`app-tab ${tab === t.id ? "app-tab--active" : ""}`}
              onClick={() => setTab(t.id)}
              onKeyDown={(event) => {
                let next = index;
                if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
                else if (event.key === "ArrowLeft") next = (index + TABS.length - 1) % TABS.length;
                else if (event.key === "Home") next = 0;
                else if (event.key === "End") next = TABS.length - 1;
                else return;
                event.preventDefault();
                const nextTab = TABS[next]!;
                setTab(nextTab.id);
                document.getElementById(`tab-${nextTab.id}`)?.focus();
              }}
            >
              {t.label}
            </button>
          ))}
        </nav>
        {canSignOut && (
          <button type="button" className="link-button" onClick={() => setSession(null)}>
            Sign out
          </button>
        )}
      </header>

      <main className="app-main">
        <div className="app-panel" id="panel-chat" role="tabpanel" aria-labelledby="tab-chat" hidden={tab !== "chat"}>
          {advisorMode ? <ThreadedChat /> : <ChatView />}
        </div>
        <div className="app-panel" id="panel-metrics" role="tabpanel" aria-labelledby="tab-metrics" hidden={tab !== "metrics"}>
          {tab === "metrics" && <MetricsView advisorMode={advisorMode} />}
        </div>
        <div className="app-panel" id="panel-proposals" role="tabpanel" aria-labelledby="tab-proposals" hidden={tab !== "proposals"}>
          {tab === "proposals" && <ProposalsAuditView />}
        </div>
        <div className="app-panel" id="panel-evals" role="tabpanel" aria-labelledby="tab-evals" hidden={tab !== "evals"}>
          {tab === "evals" && <EvalsView />}
        </div>
      </main>
    </div>
  );
}
