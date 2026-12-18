/** A cancelled WebView navigation must not dispose the still-visible application. */
export function onPageExit(dispose: () => void, target: Window = window) {
  const leave = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    target.removeEventListener('pagehide', leave);
    dispose();
  };
  target.addEventListener('pagehide', leave);
  return () => target.removeEventListener('pagehide', leave);
}
