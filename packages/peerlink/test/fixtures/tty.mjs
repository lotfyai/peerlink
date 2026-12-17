// Preload for a CLI process: it behaves as in a terminal (screens, spinners) while its output goes to a pipe.
for (const s of [process.stdin, process.stdout]) Object.defineProperty(s, "isTTY", { value: true, configurable: true });
