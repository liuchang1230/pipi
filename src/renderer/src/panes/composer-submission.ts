/** Owns built-in command single-flight and revision-aware draft commits. */
export function createComposerSubmission() {
  let revision = 0;
  let busy = false;
  let disposed = false;
  return {
    edited() { revision += 1; },
    get busy() { return busy; },
    dispose() { disposed = true; revision += 1; },
    activate() { disposed = false; },
    async run(execute: (commit: () => void) => Promise<boolean>, clear: () => void): Promise<boolean> {
      // Treat a repeated invocation as handled, never fall through to sendPrompt.
      if (busy || disposed) return true;
      const captured = revision;
      busy = true;
      try {
        return await execute(() => {
          if (!disposed && revision === captured) {
            revision += 1; // A commit is one-shot, even if execute calls it twice.
            clear();
          }
        });
      } finally {
        busy = false;
      }
    },
  };
}
