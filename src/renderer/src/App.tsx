import { Show, createSignal, onSettled, type Component } from "solid-js";
import { COMMANDS } from "../../shared/ipc";
import type { Bootstrap } from "../../shared/schemas";
import brandLogo from "./assets/logo.png";
import { AppShell } from "./shell/AppShell";
import { traceRendererBoot } from "./boot-trace";
import { describeError, invoke } from "./api/desktop";
import { Toaster } from "./components/ui/Toaster";
import { Icon } from "./components/ui/Icon";

const FatalScreen: Component<{ error: unknown; onRetry: () => void }> = (props) => (
  <div class="fatal-screen">
    <div class="fatal-card">
      <div class="fatal-brand">
        <img class="boot-mark" src={brandLogo} alt="" width="36" height="36" draggable={false} />
        <span>
          <strong>MAAX</strong>
          <small>Runtime failure</small>
        </span>
      </div>
      <h1>The workbench could not start.</h1>
      <p class="fatal-message">{describeError(props.error)}</p>
      <button class="btn btn--primary btn--md" type="button" onClick={props.onRetry}>
        <Icon name="refresh-cw" />
        Retry runtime
      </button>
    </div>
  </div>
);

const Workbench: Component = () => {
  // A signal pair rather than an async memo: the boot call must stay silent
  // while it is in flight (the window is still covered by the app background)
  // and must offer the retry button on failure.
  const [initial, setInitial] = createSignal<Bootstrap>();
  const [error, setError] = createSignal<unknown>();
  let cancelled = false;

  const load = (): void => {
    setError(undefined);
    setInitial(undefined);
    traceRendererBoot("bootstrap-request");
    void invoke(COMMANDS.bootstrap, undefined)
      .then((value) => {
        traceRendererBoot("bootstrap-resolved");
        if (!cancelled) setInitial(value);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        console.error("MAAX renderer bootstrap failed:", cause);
        setError(cause);
      });
  };

  onSettled(() => {
    load();
    return () => {
      cancelled = true;
    };
  });

  // The window is hidden until the renderer loads and the shell paints shortly
  // after; a separate boot screen would only flash. The app background covers the
  // gap, and bootstrap failures still land on FatalScreen.
  return (
    <Show
      when={initial()}
      fallback={<Show when={error()}>{(cause) => <FatalScreen error={cause()} onRetry={load} />}</Show>}
    >
      {(value) => <AppShell initial={value()} />}
    </Show>
  );
};

const App: Component = () => (
  <>
    <Toaster />
    <Workbench />
  </>
);

export default App;
